import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  AudioFormat,
  AudioPlatform,
  MediaSource,
  PublishedRecord,
  PublishJob,
  PublishMode,
  TracklistDetails,
} from '../shared/types.ts';
import { formatNetworkError, isCloudDbConfigured, resolveCloudForward } from './cloudDb.ts';
import {
  downloadAndPrepareAudio,
  prepareArtworkFiles,
  sanitizeJobFileId,
  validateExternalMediaUrl,
} from './audioPipeline.ts';
import {
  clearFinishedDbJobs,
  clearFinishedDbJobsByTracklistId,
  deleteDbJob,
  getDbTrackedReleases,
  isTracklistSeenOrHandled,
  markTracklistSeen,
  removeDbTrackedRelease,
  saveDbJob,
  saveDbTrackedRelease,
} from './db.ts';
import {
  assertSafeTracklistUrl,
  fetchLatestTracklists,
  fetchTracklistDetails,
  RateLimitError,
  splitPerformerAndTitle,
} from './scraper.ts';
import {
  addPublishedRecord,
  getMtprotoCredentials,
  getPublishedRecord,
  getSettings,
  getTelegramCredentials,
  isMtprotoConfigured,
  isTracklistPublished,
  jobFilesMap,
  jobsMap,
  updateMtprotoSession,
  updatePublishedRecord,
} from './store.ts';
import {
  attachAudioToPublishedPost,
  buildTelegramPostTexts,
  compactTracksText,
  hasTracklistTimecodes,
  publishToTelegram,
  updatePublishedTelegramPost,
} from './telegramBot.ts';

const activeQueue: string[] = [];
let workerRunning = false;
let trackedCheckRunning = false;

export async function waitForActiveQueueIdle(): Promise<void> {
  while (workerRunning || activeQueue.length > 0) {
    await new Promise((r) => setTimeout(r, 500));
  }
}

export function syncTrackedStateFromRecord(record: PublishedRecord): void {
  const hasAudio = Boolean(record.fileSizeBytes > 0 || record.telegramAudioMessageId);
  const hasTimecodes = hasTracklistTimecodes(record.tracks || []);
  if (hasAudio && hasTimecodes) {
    removeDbTrackedRelease(record.tracklistId);
    return;
  }
  saveDbTrackedRelease({
    tracklistId: record.tracklistId,
    url: record.tracklistUrl,
    title: record.title,
    performer: record.performer,
    artworkUrl: record.artworkUrl,
    hasAudio,
    hasTimecodes,
    telegramMessageId: record.telegramAudioMessageId || record.telegramMessageId,
    telegramAudioMessageId: record.telegramAudioMessageId,
    telegramTracklistTarget: record.telegramTracklistTarget,
    updatedAt: new Date().toISOString(),
  });
}

function saveAndSyncJob(job: PublishJob): void {
  jobsMap.set(job.id, job);
  try {
    saveDbJob(job);
  } catch {
    // ignore DB write error
  }
}

function updateJob(jobId: string, patch: Partial<PublishJob>): PublishJob | undefined {
  const existing = jobsMap.get(jobId);
  if (!existing) return undefined;
  const updated: PublishJob = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  saveAndSyncJob(updated);
  return updated;
}

export function failOrphanedActiveJobsFromDb(options?: {
  minAgeMs?: number;
  ignoreCloudQueued?: boolean;
}): number {
  const activeStatuses = new Set(['queued', 'scraping', 'downloading', 'transcoding', 'uploading']);
  const minAgeMs = options?.minAgeMs ?? 0;
  const now = Date.now();
  let count = 0;
  for (const job of jobsMap.values()) {
    if (!activeStatuses.has(job.status)) continue;
    if (options?.ignoreCloudQueued && job.status === 'queued' && job.id.startsWith('gh-')) {
      continue;
    }
    if (minAgeMs > 0) {
      const updatedMs = Date.parse(job.updatedAt || job.createdAt || '');
      if (Number.isFinite(updatedMs) && now - updatedMs < minAgeMs) {
        continue;
      }
    }
    updateJob(job.id, {
      status: 'failed',
      progressText: 'Прервано в прошлом запуске (будет обработано заново)',
      error: 'Interrupted previous worker run',
    });
    count++;
  }
  return count;
}

export function restorePendingJobsFromDb(): void {
  const activeStatuses = new Set(['queued', 'scraping', 'downloading', 'transcoding', 'uploading']);
  for (const job of jobsMap.values()) {
    if (activeStatuses.has(job.status)) {
      if (job.status !== 'queued') {
        updateJob(job.id, {
          status: 'queued',
          progressText: 'Восстановлено в очереди после перезапуска...',
        });
      }
      if (!activeQueue.includes(job.id)) {
        activeQueue.push(job.id);
      }
    }
  }
  if (activeQueue.length > 0) {
    void processNextJob();
  }
}

function buildCustomMediaSource(rawUrl: string): MediaSource {
  const safeUrl = validateExternalMediaUrl(rawUrl);
  const host = new URL(safeUrl).hostname.toLowerCase();
  let platform: AudioPlatform = 'direct';
  let label = 'Direct Audio';
  if (host.includes('soundcloud.com')) {
    platform = 'soundcloud';
    label = 'SoundCloud';
  } else if (host.includes('podcasts.apple.com')) {
    platform = 'apple';
    label = 'Apple Podcasts';
  } else if (host.includes('youtube.com') || host.includes('youtu.be')) {
    platform = 'youtube';
    label = 'YouTube';
  } else if (host.includes('hearthis.at')) {
    platform = 'hearthis';
    label = 'HearThis.at';
  } else if (host.includes('mixcloud.com')) {
    platform = 'mixcloud';
    label = 'Mixcloud';
  }
  return { platform, url: safeUrl, label, downloadable: true };
}

async function processNextJob(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;

  try {
    while (activeQueue.length > 0) {
      const jobId = activeQueue.shift()!;
      const job = jobsMap.get(jobId);
      if (!job) continue;

      console.log(`[jobRunner] Processing job ${jobId} (${job.tracklistId}): ${job.title}`);
      try {
        updateJob(jobId, { status: 'scraping', progressText: 'Загрузка страницы треклиста и извлечение таймкодов...' });
        let details: TracklistDetails;
        try {
          details = await fetchTracklistDetails(job.tracklistUrl);
        } catch (scrapeErr) {
          if (scrapeErr instanceof RateLimitError && job.customAudioUrl) {
            const fallbackTitle = job.title || 'DJ Set';
            const parsedTitle = splitPerformerAndTitle(fallbackTitle);
            details = {
              id: job.tracklistId,
              url: job.tracklistUrl,
              title: fallbackTitle,
              performer: job.performer || parsedTitle.performer,
              setTitle: parsedTitle.setTitle,
              date: '',
              duration: '',
              genres: '',
              artworkUrl: job.artworkUrl || '',
              tracks: [],
              mediaSources: [],
            };
          } else {
            throw scrapeErr;
          }
        }

        const mediaSources = job.customAudioUrl
          ? [buildCustomMediaSource(job.customAudioUrl), ...details.mediaSources]
          : details.mediaSources;

        const effectiveArtworkUrl = job.customArtworkUrl || details.artworkUrl || job.artworkUrl;

        updateJob(jobId, {
          tracklistId: details.id || job.tracklistId,
          title: details.title,
          performer: details.performer,
          artworkUrl: effectiveArtworkUrl,
          trackCount: details.tracks.length,
        });

        const settings = getSettings();
        let prep: {
          audioPaths: string[];
          totalSizeBytes: number;
          bitrateKbps: number;
          durationSeconds: number;
          sourcePlatform: AudioPlatform;
          coverHqPath?: string;
          thumbPath?: string;
        } = {
          audioPaths: [],
          totalSizeBytes: 0,
          bitrateKbps: 192,
          durationSeconds: 3600,
          sourcePlatform: 'direct',
        };

        const useMtprotoUpload = job.sendToTelegram ? isMtprotoConfigured() : true;
        const downloadable = mediaSources.filter((s) => s.downloadable);
        let audioDownloadWarning: string | undefined;
        if (downloadable.length > 0 || job.customAudioUrl) {
          try {
            prep = await downloadAndPrepareAudio({
              jobId,
              mediaSources,
              format: job.format,
              title: details.setTitle,
              performer: details.performer,
              album: details.title,
              genre: details.genres,
              date: details.date,
              artworkUrl: effectiveArtworkUrl,
              splitLongSets: settings.splitLongSets,
              allowLargeMtproto: useMtprotoUpload,
              onStage: (stage, text) => {
                updateJob(jobId, { status: stage, progressText: text });
              },
            });
            jobFilesMap.set(jobId, prep.audioPaths);
          } catch (audioErr) {
            if (!job.sendToTelegram) {
              throw audioErr;
            }
            // Publish post in its exact chronological slot without audio and track it for retry
            audioDownloadWarning = audioErr instanceof Error ? audioErr.message : String(audioErr);
            console.warn(`[jobRunner] Audio download failed for ${details.id}, publishing without audio to preserve order: ${audioDownloadWarning}`);
            prep.audioPaths = [];
            prep.totalSizeBytes = 0;
            if (effectiveArtworkUrl) {
              try {
                const art = await prepareArtworkFiles(effectiveArtworkUrl, sanitizeJobFileId(jobId));
                prep.coverHqPath = art.coverHqPath;
                prep.thumbPath = art.thumbPath;
              } catch {
                // ignore artwork fallback error
              }
            }
          }
        } else if (effectiveArtworkUrl) {
          const art = await prepareArtworkFiles(effectiveArtworkUrl, sanitizeJobFileId(jobId));
          prep.coverHqPath = art.coverHqPath;
          prep.thumbPath = art.thumbPath;
        }

        updateJob(jobId, {
          fileSizeBytes: prep.totalSizeBytes,
          bitrateKbps: prep.bitrateKbps,
          durationSeconds: prep.durationSeconds,
          sourcePlatform: prep.sourcePlatform,
          downloadReady: prep.audioPaths.length > 0,
        });

        let telegramMessageId: number | undefined;
        let telegramMessageUrl: string | undefined;

        if (job.sendToTelegram) {
          const { token, channelId } = getTelegramCredentials();
          if (!token || !channelId) {
            throw new Error('Telegram Bot Token или Channel ID не настроены.');
          }

          updateJob(jobId, {
            status: 'uploading',
            progressText: prep.audioPaths.length > 0
              ? `Отправка в Telegram (${(prep.totalSizeBytes / 1024 / 1024).toFixed(1)} МБ)...`
              : 'Публикация релиза в Telegram (без аудио)...',
          });

          const mtCreds = isMtprotoConfigured() ? getMtprotoCredentials() : null;
          const tgRes = await publishToTelegram({
            token,
            channelId,
            details,
            audioPaths: prep.audioPaths,
            coverHqPath: prep.coverHqPath,
            thumbPath: prep.thumbPath,
            durationSeconds: prep.durationSeconds,
            publishMode: job.publishMode,
            settings,
            mtproto: mtCreds
              ? {
                  apiId: mtCreds.apiId,
                  apiHash: mtCreds.apiHash,
                  sessionString: mtCreds.sessionString,
                  onSessionUpdated: updateMtprotoSession,
                }
              : undefined,
            resolveForward: isCloudDbConfigured() ? resolveCloudForward : undefined,
            onProgress: (text) => {
              updateJob(jobId, { status: 'uploading', progressText: text });
            },
          });

          telegramMessageId = tgRes.messageId;
          telegramMessageUrl = tgRes.messageUrl;

          addPublishedRecord({
            id: jobId,
            tracklistId: details.id,
            tracklistUrl: details.url,
            title: details.title,
            performer: details.performer,
            genres: details.genres,
            date: details.date,
            artworkUrl: effectiveArtworkUrl,
            format: job.format,
            bitrateKbps: prep.bitrateKbps,
            fileSizeBytes: prep.totalSizeBytes,
            durationSeconds: prep.durationSeconds,
            trackCount: details.tracks.length,
            sourcePlatform: prep.sourcePlatform,
            publishMode: job.publishMode,
            telegramChannelId: tgRes.channelId,
            telegramMessageId,
            telegramPhotoMessageId: tgRes.photoMessageId,
            telegramAudioMessageId: tgRes.audioMessageId,
            telegramTracklistTarget: tgRes.tracklistTarget,
            telegramMessageUrl,
            tracks: details.tracks,
            publishedAt: new Date().toISOString(),
          });

          markTracklistSeen({
            tracklistId: details.id,
            url: details.url,
            title: details.title,
            status: 'published',
          });

          const hasAudio = prep.audioPaths.length > 0;
          const hasTimecodes = hasTracklistTimecodes(details.tracks);
          if (!hasAudio || !hasTimecodes) {
            saveDbTrackedRelease({
              tracklistId: details.id,
              url: details.url,
              title: details.title,
              performer: details.performer,
              artworkUrl: effectiveArtworkUrl,
              hasAudio,
              hasTimecodes,
              telegramMessageId: tgRes.audioMessageId || tgRes.messageId,
              telegramAudioMessageId: tgRes.audioMessageId,
              telegramTracklistTarget: tgRes.tracklistTarget,
              updatedAt: new Date().toISOString(),
            });
          } else {
            removeDbTrackedRelease(details.id);
          }

          // Clean up temporary cover/thumb images after Telegram upload
          for (const tempImg of [prep.coverHqPath, prep.thumbPath]) {
            if (tempImg && fs.existsSync(tempImg)) {
              try {
                fs.unlinkSync(tempImg);
              } catch {
                // ignore
              }
            }
          }
        }

        updateJob(jobId, {
          status: 'completed',
          progressText: job.sendToTelegram
            ? audioDownloadWarning
              ? 'Опубликовано без аудио (поставлено в доотслеживание)'
              : 'Опубликовано в Telegram-канал'
            : 'Аудиофайл готов к скачиванию',
          telegramMessageId,
          telegramMessageUrl,
        });
        console.log(
          `[jobRunner] Completed job ${jobId} (${job.tracklistId}): ${job.title}${audioDownloadWarning ? ' [without audio]' : ''}`,
        );

        // Safe rate limiting delay between published jobs to prevent flooding 1001Tracklists or Telegram
        if (activeQueue.length > 0) {
          await new Promise((r) => setTimeout(r, 20_000));
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const msg =
          rawMsg === 'fetch failed' || (err instanceof Error && (err as any).cause)
            ? formatNetworkError(err)
            : rawMsg;
        console.error(`[jobRunner] Failed job ${jobId} (${job.tracklistId} "${job.title}"): ${msg}`);
        updateJob(jobId, {
          status: 'failed',
          progressText: 'Ошибка обработки',
          error: msg,
        });
        markTracklistSeen({
          tracklistId: job.tracklistId,
          url: job.tracklistUrl,
          title: job.title,
          status: 'failed',
          lastError: msg,
        });
        // Cancel remaining queued Telegram jobs in this batch so newer sets never jump ahead out of order
        if (job.sendToTelegram && activeQueue.length > 0) {
          let deferredCount = 0;
          while (activeQueue.length > 0) {
            const pendingId = activeQueue.shift()!;
            const pendingJob = jobsMap.get(pendingId);
            if (pendingJob && pendingJob.sendToTelegram) {
              deferredCount++;
              updateJob(pendingId, {
                status: 'failed',
                progressText: 'Отложено для сохранения строгого порядка публикаций',
                error: 'Deferred after earlier job error to preserve strict chronological order',
              });
            }
          }
          if (deferredCount > 0) {
            console.warn(
              `[jobRunner] Deferred ${deferredCount} remaining queued job(s) after error on ${job.tracklistId}.`,
            );
          }
        }
      }
    }
  } finally {
    workerRunning = false;
  }
}

export function enqueuePublishJob(params: {
  tracklistId?: string;
  tracklistUrl: string;
  title?: string;
  performer?: string;
  artworkUrl?: string;
  format?: AudioFormat;
  publishMode?: PublishMode;
  sendToTelegram?: boolean;
  customAudioUrl?: string;
  customArtworkUrl?: string;
  isExclusive?: boolean;
}): PublishJob {
  const safeUrl = assertSafeTracklistUrl(params.tracklistUrl).toString();
  const validatedCustomAudio = params.customAudioUrl?.trim()
    ? validateExternalMediaUrl(params.customAudioUrl.trim())
    : undefined;
  const customArtworkUrl = params.customArtworkUrl?.trim() || undefined;
  const settings = getSettings();

  const urlIdMatch = safeUrl.match(/\/tracklist\/([a-z0-9]+)\//i) || safeUrl.match(/^https?:\/\/1001\.tl\/([a-z0-9]+)/i);
  const canonicalTracklistId = params.tracklistId || urlIdMatch?.[1] || safeUrl.split('/')[4] || '';

  // Prevent queuing duplicate active job for the exact same tracklistId
  if (canonicalTracklistId) {
    const existingActive = Array.from(jobsMap.values()).find(
      (j) =>
        j.tracklistId === canonicalTracklistId &&
        j.status !== 'completed' &&
        j.status !== 'failed',
    );
    if (existingActive) {
      return existingActive;
    }
  }

  const jobId = `job_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const tracklistId = canonicalTracklistId || jobId;
  const job: PublishJob = {
    id: jobId,
    tracklistId,
    tracklistUrl: safeUrl,
    title: params.title || 'Загрузка метаданных треклиста...',
    performer: params.performer || '',
    artworkUrl: customArtworkUrl || params.artworkUrl || '',
    format: params.format || settings.audioFormat,
    publishMode: params.publishMode || settings.publishMode,
    sendToTelegram: params.sendToTelegram ?? true,
    customAudioUrl: validatedCustomAudio,
    customArtworkUrl,
    status: 'queued',
    progressText: 'В очереди на обработку...',
    trackCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  saveAndSyncJob(job);
  activeQueue.push(jobId);
  markTracklistSeen({
    tracklistId,
    url: safeUrl,
    title: job.title,
    isExclusive: params.isExclusive,
    status: 'queued',
  });

  // Trim old jobs above 50 in memory
  if (jobsMap.size > 50) {
    const keys = Array.from(jobsMap.keys());
    for (const oldKey of keys.slice(0, jobsMap.size - 50)) {
      const oldJob = jobsMap.get(oldKey);
      if (oldJob && (oldJob.status === 'completed' || oldJob.status === 'failed')) {
        jobsMap.delete(oldKey);
      }
    }
  }

  void processNextJob();
  return job;
}

export async function runTrackedReleasesCheckOnce(): Promise<void> {
  if (trackedCheckRunning) return;
  const { token, channelId } = getTelegramCredentials();
  if (!token || !channelId) return;

  trackedCheckRunning = true;
  try {
    const tracked = getDbTrackedReleases();
    if (tracked.length === 0) return;

    const settings = getSettings();
    const now = Date.now();
    let checkedThisCycle = 0;

    for (const rel of tracked) {
      if (checkedThisCycle >= 3) break;

      const createdMs = new Date(rel.createdAt || rel.updatedAt).getTime();
      if (Number.isFinite(createdMs) && now - createdMs > 7 * 24 * 60 * 60 * 1000) {
        removeDbTrackedRelease(rel.tracklistId);
        continue;
      }

      const updatedMs = new Date(rel.updatedAt).getTime();
      if (Number.isFinite(updatedMs) && now - updatedMs < 20 * 60 * 1000) {
        continue;
      }

      const record = getPublishedRecord(rel.tracklistId);
      if (!record) {
        removeDbTrackedRelease(rel.tracklistId);
        continue;
      }

      checkedThisCycle++;
      let details: TracklistDetails;
      try {
        details = await fetchTracklistDetails(rel.url, { forceRefresh: true });
      } catch (err) {
        if (err instanceof RateLimitError) {
          break;
        }
        continue;
      }

      let nextHasAudio = rel.hasAudio || Boolean(record.fileSizeBytes > 0 && record.telegramAudioMessageId);
      let nextHasTimecodes = rel.hasTimecodes || hasTracklistTimecodes(record.tracks || []);
      let nextRecord = record;

      // 1. Check if audio just appeared for a release published without audio
      const downloadable = details.mediaSources.filter((s) => s.downloadable);
      if (!nextHasAudio && downloadable.length > 0) {
        const tempJobId = `upd_${rel.tracklistId}_${Date.now()}`;
        try {
          const mtConfigured = isMtprotoConfigured();
          const mtCreds = mtConfigured ? getMtprotoCredentials() : null;
          const prep = await downloadAndPrepareAudio({
            jobId: tempJobId,
            mediaSources: details.mediaSources,
            format: record.format || settings.audioFormat,
            title: details.setTitle,
            performer: details.performer,
            album: details.title,
            genre: details.genres || record.genres,
            date: details.date || record.date || '',
            artworkUrl: record.artworkUrl || details.artworkUrl,
            splitLongSets: false,
            allowLargeMtproto: mtConfigured,
          });
          if (prep.audioPaths.length > 0) {
            const attached = await attachAudioToPublishedPost({
              token,
              channelId: record.telegramChannelId || channelId,
              record: nextRecord,
              details,
              audioPaths: prep.audioPaths,
              thumbPath: prep.thumbPath,
              durationSeconds: prep.durationSeconds,
              settings,
              mtproto: mtCreds
                ? {
                    apiId: mtCreds.apiId,
                    apiHash: mtCreds.apiHash,
                    sessionString: mtCreds.sessionString,
                    onSessionUpdated: updateMtprotoSession,
                  }
                : undefined,
            });

            nextRecord =
              updatePublishedRecord(rel.tracklistId, {
                bitrateKbps: prep.bitrateKbps,
                fileSizeBytes: prep.totalSizeBytes,
                durationSeconds: prep.durationSeconds,
                sourcePlatform: prep.sourcePlatform,
                tracks: details.tracks.length > 0 ? details.tracks : nextRecord.tracks,
                trackCount: details.tracks.length > 0 ? details.tracks.length : nextRecord.trackCount,
                telegramChannelId: attached.channelId,
                telegramAudioMessageId: attached.audioMessageId,
                telegramTracklistTarget: attached.tracklistTarget,
              }) || nextRecord;
            nextHasAudio = true;
            if (hasTracklistTimecodes(details.tracks)) {
              nextHasTimecodes = true;
            }
          }
          for (const f of [...prep.audioPaths, prep.coverHqPath, prep.thumbPath]) {
            if (f && fs.existsSync(f)) {
              try {
                fs.unlinkSync(f);
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // keep tracking for next cycle
        }
      }

      // 2. Check if timecodes just appeared (or tracklist gained new timecodes)
      if (!nextHasTimecodes && hasTracklistTimecodes(details.tracks)) {
        try {
          let { headerHtml, tracklistHtml, fullCaptionHtml } = buildTelegramPostTexts(
            {
              url: nextRecord.tracklistUrl,
              date: details.date || nextRecord.date || '',
              genres: details.genres || nextRecord.genres,
              tracks: details.tracks,
            },
            settings,
          );

          const hasAudioMsg = Boolean(nextRecord.telegramAudioMessageId);
          let targetPlacement: 'audio_caption' | 'messages' | undefined;
          if (hasAudioMsg && tracklistHtml) {
            if (tracklistHtml.length <= 1024) {
              targetPlacement = 'audio_caption';
            } else {
              const compacted = compactTracksText(tracklistHtml, 1010);
              if (compacted.compactedText.length <= 1024) {
                tracklistHtml = compacted.compactedText;
                targetPlacement = 'audio_caption';
              } else {
                targetPlacement = 'messages';
              }
            }
          }

          if (tracklistHtml && (nextRecord.telegramTracklistTarget || targetPlacement)) {
            const tgUpdate = await updatePublishedTelegramPost({
              token,
              channelId: nextRecord.telegramChannelId || channelId,
              record: nextRecord,
              headerHtml,
              tracklistHtml,
              fullCaptionHtml,
              updateHeader: false,
              targetPlacement,
              deleteOldCommentsWhenMoved: true,
            });
            nextRecord =
              updatePublishedRecord(rel.tracklistId, {
                trackCount: details.tracks.length,
                tracks: details.tracks,
                telegramChannelId: tgUpdate.channelId,
                telegramPhotoMessageId: tgUpdate.photoMessageId,
                telegramAudioMessageId: tgUpdate.audioMessageId,
                telegramTracklistTarget: tgUpdate.tracklistTarget,
              }) || nextRecord;
            nextHasTimecodes = true;
          }
        } catch {
          // ignore update failure for now
        }
      }

      if (nextHasAudio && nextHasTimecodes) {
        removeDbTrackedRelease(rel.tracklistId);
      } else {
        saveDbTrackedRelease({
          ...rel,
          hasAudio: nextHasAudio,
          hasTimecodes: nextHasTimecodes,
          telegramAudioMessageId: nextRecord.telegramAudioMessageId,
          telegramTracklistTarget: nextRecord.telegramTracklistTarget,
          updatedAt: new Date().toISOString(),
        });
      }

      if (checkedThisCycle < 3) {
        await new Promise((r) => setTimeout(r, 15_000));
      }
    }
  } finally {
    trackedCheckRunning = false;
  }
}

export async function runAutoPollOnce(options?: {
  awaitTrackedCheck?: boolean;
  skipTrackedCheck?: boolean;
  maxEnqueue?: number;
}): Promise<{ scanned: number; enqueued: number }> {
  const settings = getSettings();
  const { token, channelId } = getTelegramCredentials();
  if (!token || !channelId) {
    return { scanned: 0, enqueued: 0 };
  }

  const maxEnqueue = Math.max(1, Math.min(20, options?.maxEnqueue ?? 8));
  const genresToCheck = settings.autoPublishGenres.length > 0 ? settings.autoPublishGenres : [''];
  let totalScanned = 0;

  type CandidateItem = Awaited<ReturnType<typeof fetchLatestTracklists>>[number];
  const candidateMap = new Map<string, CandidateItem>();

  let lastPollError: unknown = null;
  for (const genreSlug of genresToCheck) {
    try {
      const list = await fetchLatestTracklists({
        genreSlug,
        skipPaginationEnrichment: true,
      });
      totalScanned += list.length;
      for (const item of list) {
        if (!candidateMap.has(item.id)) {
          candidateMap.set(item.id, item);
        }
      }
    } catch (err) {
      lastPollError = err;
      console.warn(
        `[jobRunner] autoPoll failed for genre "${genreSlug || 'all'}": ${formatNetworkError(err)}`,
      );
    }
  }

  if (totalScanned === 0 && lastPollError) {
    throw lastPollError instanceof Error
      ? lastPollError
      : new Error(formatNetworkError(lastPollError));
  }

  let orderedNewestFirst = Array.from(candidateMap.values());
  // If multiple genres were combined, align order with main 1001Tracklists Last Added feed
  if (genresToCheck.length > 1) {
    try {
      const mainLastAdded = await fetchLatestTracklists({
        genreSlug: '',
        skipPaginationEnrichment: true,
      });
      const rankById = new Map<string, number>();
      mainLastAdded.forEach((it, idx) => rankById.set(it.id, idx));
      orderedNewestFirst.sort((a, b) => {
        const ra = rankById.get(a.id);
        const rb = rankById.get(b.id);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return 0;
      });
    } catch {
      // keep collected order if main feed is temporarily unavailable
    }
  }

  const unseen = orderedNewestFirst.filter((item) => {
    if (isTracklistPublished(item.id) || isTracklistSeenOrHandled(item.id)) return false;
    const alreadyQueued = Array.from(jobsMap.values()).some(
      (j) => j.tracklistId === item.id && j.status !== 'failed',
    );
    return !alreadyQueued;
  });

  // Separate pinned exclusives (kicker) from chronological Last Added items,
  // take up to maxEnqueue from the TOP (newest) of the feed first,
  // then reverse normal items so OLDEST unposted set in this batch is published FIRST
  // and NEWEST top set on 1001Tracklists lands at the bottom of the Telegram channel.
  const pinnedNew = unseen.filter((item) => Boolean(item.kicker)).slice(0, maxEnqueue);
  const normalCapacity = Math.max(0, maxEnqueue - pinnedNew.length);
  const chronologicalOldestFirst = unseen
    .filter((item) => !item.kicker)
    .slice(0, normalCapacity)
    .reverse();
  const batchToEnqueue = [...pinnedNew, ...chronologicalOldestFirst];
  console.log(
    `[jobRunner] autoPoll summary: genres=${genresToCheck.map((g) => g || 'all').join(',')}, scanned=${totalScanned}, candidates=${orderedNewestFirst.length}, unseen=${unseen.length}, enqueuing=${batchToEnqueue.length}`,
  );

  let totalEnqueued = 0;
  for (const item of batchToEnqueue) {
    enqueuePublishJob({
      tracklistId: item.id,
      tracklistUrl: item.url,
      title: item.title,
      artworkUrl: item.artworkUrl,
      format: settings.audioFormat,
      publishMode: settings.publishMode,
      sendToTelegram: true,
      isExclusive: Boolean(item.kicker),
    });
    totalEnqueued++;
  }

  // Background check for previously published releases missing audio or timecodes
  if (!options?.skipTrackedCheck) {
    if (options?.awaitTrackedCheck) {
      await runTrackedReleasesCheckOnce();
    } else {
      void runTrackedReleasesCheckOnce();
    }
  }

  return { scanned: totalScanned, enqueued: totalEnqueued };
}

function cleanupJobFiles(jobId: string): void {
  const files = jobFilesMap.get(jobId);
  if (files) {
    for (const filePath of files) {
      if (filePath && fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore
        }
      }
    }
    jobFilesMap.delete(jobId);
  }
}

export function removeJob(jobId: string): void {
  const idx = activeQueue.indexOf(jobId);
  if (idx >= 0) {
    activeQueue.splice(idx, 1);
  }
  jobsMap.delete(jobId);
  deleteDbJob(jobId);
  cleanupJobFiles(jobId);
}

export function clearFinishedJobs(): void {
  for (const [id, job] of jobsMap.entries()) {
    if (job.status === 'completed' || job.status === 'failed') {
      jobsMap.delete(id);
      cleanupJobFiles(id);
    }
  }
  clearFinishedDbJobs();
}

export function removeFinishedJobsByTracklistId(tracklistId: string): void {
  if (!tracklistId) return;
  for (const [id, job] of jobsMap.entries()) {
    if (
      (job.status === 'completed' || job.status === 'failed') &&
      (job.tracklistId === tracklistId || job.id === tracklistId)
    ) {
      jobsMap.delete(id);
      cleanupJobFiles(id);
    }
  }
  clearFinishedDbJobsByTracklistId(tracklistId);
}
