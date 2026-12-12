import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import type {
  AudioFormat,
  PublishMode,
  TracklistDetails,
  TracklistScrollCursor,
  TracklistSummary,
} from './shared/types.ts';
import {
  COVERS_DIR,
  deleteCoverByPublicUrl,
  DOWNLOAD_DIR,
  loadArtworkBuffer,
  normalizeArtworkToJpegBuffer,
  resolveSafeCoverPath,
  saveCustomArtworkFromInput,
} from './server/audioPipeline.ts';
import {
  clearFinishedJobs,
  enqueuePublishJob,
  removeFinishedJobsByTracklistId,
  removeJob,
  restorePendingJobsFromDb,
  runAutoPollOnce,
  syncTrackedStateFromRecord,
} from './server/jobRunner.ts';
import {
  connectAndSyncCloudDb,
  disconnectCloudDb,
  flushCloudWrites,
  getCloudDbStatus,
  isCloudDbConfigured,
  syncFromCloudDb,
} from './server/cloudDb.ts';
import { getDbAutoPollState, saveDbAutoPollState } from './server/db.ts';
import {
  clearScraperRateLimit,
  discoverMoreTracklists,
  fetchLatestTracklists,
  fetchTracklistDetails,
  GENRE_OPTIONS,
  getListingScrollCursor,
  importTracklistDetailsFromHtml,
  loadMoreTracklistsFromSite,
  RateLimitError,
  splitPerformerAndTitle,
  validateProxyUrl,
} from './server/scraper.ts';
import {
  clearHistory,
  clearMtprotoConfig,
  clearYouTubeCookies,
  deletePublishedRecord,
  getHistory,
  getMtprotoConfigStatus,
  getMtprotoCredentials,
  getPublishedRecord,
  getScraperProxyStatus,
  getSettings,
  getTelegramConfigStatus,
  getTelegramCredentials,
  getYouTubeCookiesStatus,
  isTracklistPublished,
  jobFilesMap,
  jobsMap,
  loadState,
  replaceJobsMapFromDb,
  setMtprotoConfig,
  setRuntimeScraperProxyUrl,
  setRuntimeTelegramCredentials,
  setYouTubeCookies,
  updatePublishedRecord,
  updateSettings,
} from './server/store.ts';
import { disconnectMtprotoClient, testMtprotoConnection } from './server/mtproto.ts';
import {
  buildTelegramPostTexts,
  compactTracksText,
  deletePublishedTelegramPost,
  parseEditedTracksText,
  startTelegramBotPolling,
  testTelegramConnection,
  updatePublishedTelegramPost,
} from './server/telegramBot.ts';

const PORT = 3000;

loadState();

const savedPollState = getDbAutoPollState();
let pollTimer: NodeJS.Timeout | null = null;
let lastPollAt: string | null = savedPollState.lastPollAt;
let lastPollResult: { scanned: number; enqueued: number } | null = savedPollState.lastPollResult;

function rescheduleAutoPoll(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  const settings = getSettings();
  if (!settings.autoPollEnabled) return;

  const intervalMs = Math.max(5, settings.autoPollIntervalMinutes) * 60 * 1000;
  pollTimer = setInterval(async () => {
    lastPollAt = new Date().toISOString();
    lastPollResult = await runAutoPollOnce();
    saveDbAutoPollState({ lastPollAt, lastPollResult });
  }, intervalMs);
}

rescheduleAutoPoll();

async function verifyTelegramOnBoot(): Promise<void> {
  const { token, channelId } = getTelegramCredentials();
  if (!token) return;
  try {
    if (channelId) {
      const verified = await testTelegramConnection(token, channelId);
      setRuntimeTelegramCredentials({
        channelId: verified.resolvedChannelId,
        botUsername: verified.botUsername,
        channelTitle: verified.channelTitle,
        linkedChatId: verified.linkedChatId,
        connectionError: undefined,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setRuntimeTelegramCredentials({
      connectionError: msg,
    });
  }
}

async function startServer() {
  if (isCloudDbConfigured()) {
    await syncFromCloudDb({ force: true, onJobsSynced: replaceJobsMapFromDb });
    const freshPollState = getDbAutoPollState();
    lastPollAt = freshPollState.lastPollAt;
    lastPollResult = freshPollState.lastPollResult;
    rescheduleAutoPoll();
  }
  restorePendingJobsFromDb();

  void verifyTelegramOnBoot();
  startTelegramBotPolling({
    getCredentials: getTelegramCredentials,
    onTracklistUrl: (url) =>
      enqueuePublishJob({
        tracklistUrl: url,
        sendToTelegram: true,
      }),
    getLatestList: () => fetchLatestTracklists(),
    shouldPoll: () => !isCloudDbConfigured(),
  });

  const app = express();
  app.use('/api/tracklists/import-html', express.json({ limit: '4mb' }));
  app.use('/api/jobs', express.json({ limit: '6mb' }));
  app.use('/api/history', express.json({ limit: '6mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/covers/:filename', (req, res) => {
    try {
      const resolved = resolveSafeCoverPath(String(req.params.filename || ''));
      if (!resolved.startsWith(COVERS_DIR + path.sep) || !fs.existsSync(resolved)) {
        res.status(404).json({ error: 'Обложка не найдена' });
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=604800');
      res.sendFile(resolved);
    } catch {
      res.status(404).json({ error: 'Обложка не найдена' });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/genres', (_req, res) => {
    res.json({ genres: GENRE_OPTIONS });
  });

  app.get('/api/tracklists', async (req, res) => {
    try {
      await syncFromCloudDb({ onJobsSynced: replaceJobsMapFromDb });
      const genre = typeof req.query.genre === 'string' ? req.query.genre : '';
      const onlyAudio = req.query.onlyAudio === 'true';

      let items = await fetchLatestTracklists({ genreSlug: genre });
      if (onlyAudio) {
        items = items.filter((i) => i.hasDownloadableSource || i.audioStatus === 'unknown');
      }

      const enriched = items.map((item) => ({
        ...item,
        published: isTracklistPublished(item.id),
      }));

      const cursor = getListingScrollCursor(genre) || null;
      res.json({
        items: enriched,
        cursor,
        hasMore: cursor ? cursor.hasMore : true,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка загрузки ленты 1001tracklists';
      const status = err instanceof RateLimitError ? 429 : 502;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/tracklists/load-more', async (req, res) => {
    try {
      const genre = typeof req.body?.genre === 'string' ? req.body.genre : '';
      const onlyAudio = Boolean(req.body?.onlyAudio);
      const cursor = (req.body?.cursor || null) as TracklistScrollCursor | null;

      const result = await loadMoreTracklistsFromSite({
        genreSlug: genre,
        onlyAudio,
        cursor,
      });

      const enriched = result.newItems.map((item) => ({
        ...item,
        published: isTracklistPublished(item.id),
      }));

      res.json({
        newItems: enriched,
        cursor: result.cursor,
        hasMore: result.hasMore,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось подгрузить следующие релизы';
      const status = err instanceof RateLimitError ? 429 : 502;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/tracklists/discover', async (req, res) => {
    try {
      const genre = typeof req.body?.genre === 'string' ? req.body.genre : '';
      const onlyAudio = Boolean(req.body?.onlyAudio);
      const result = await discoverMoreTracklists(genre || undefined);
      let items = result.items;
      if (onlyAudio) {
        items = items.filter((i) => i.hasDownloadableSource || i.audioStatus === 'unknown');
      }
      const enriched = items.map((item) => ({
        ...item,
        published: isTracklistPublished(item.id),
      }));
      res.json({
        items: enriched,
        addedCount: result.addedCount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось догрузить дополнительные релизы';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/tracklists/inspect', async (req, res) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url : '';
      const summary = req.body?.summary as TracklistSummary | undefined;
      const forceRefresh = Boolean(req.body?.forceRefresh);
      if (!url.trim()) {
        res.status(400).json({ error: 'Укажите ссылку на треклист 1001tracklists.com' });
        return;
      }
      try {
        const details = await fetchTracklistDetails(url, { forceRefresh });
        res.json({
          details,
          published: isTracklistPublished(details.id),
        });
      } catch (err) {
        if (err instanceof RateLimitError && summary && typeof summary.title === 'string') {
          const { performer, setTitle } = splitPerformerAndTitle(summary.title);
          const partial: TracklistDetails = {
            id: summary.id || 'partial',
            url: summary.url || url,
            title: summary.title,
            performer,
            setTitle,
            date: summary.date || '',
            duration: summary.duration || '',
            genres: summary.genres || '',
            artworkUrl: summary.artworkUrl || '',
            tracks: [],
            mediaSources: [],
            partialReason: err.message,
          };
          res.json({
            details: partial,
            published: isTracklistPublished(partial.id),
          });
          return;
        }
        throw err;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось разобрать треклист';
      const status = err instanceof RateLimitError ? 429 : 400;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/tracklists/import-html', (req, res) => {
    try {
      const html = typeof req.body?.html === 'string' ? req.body.html : '';
      const url = typeof req.body?.url === 'string' ? req.body.url : '';
      if (!html.trim() || html.length < 500) {
        res.status(400).json({ error: 'Вставьте полный исходный HTML-код страницы треклиста (Ctrl+U → Ctrl+A → Ctrl+C).' });
        return;
      }
      const details = importTracklistDetailsFromHtml(html, url);
      res.json({
        details,
        published: isTracklistPublished(details.id),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось разобрать HTML';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/jobs', async (_req, res) => {
    await syncFromCloudDb({ onJobsSynced: replaceJobsMapFromDb });
    const jobs = Array.from(jobsMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    res.json({ jobs });
  });

  app.post('/api/jobs', async (req, res) => {
    try {
      const tracklistUrl = typeof req.body?.tracklistUrl === 'string' ? req.body.tracklistUrl : '';
      const sendToTelegram = Boolean(req.body?.sendToTelegram ?? true);
      const format: AudioFormat = req.body?.format === 'm4a' ? 'm4a' : 'mp3';
      const publishMode: PublishMode =
        req.body?.publishMode === 'audio_with_tracklist' || req.body?.publishMode === 'audio_only'
          ? req.body.publishMode
          : 'photo_then_audio';

      if (!tracklistUrl.trim()) {
        res.status(400).json({ error: 'Не указана ссылка на треклист' });
        return;
      }

      if (sendToTelegram) {
        const { token, channelId } = getTelegramCredentials();
        if (!token || !channelId) {
          res.status(400).json({
            error: 'Сначала настройте Telegram Bot Token и Channel ID во вкладке «Настройки бота».',
          });
          return;
        }
      }

      const rawTracklistId = typeof req.body?.tracklistId === 'string' ? req.body.tracklistId : undefined;
      const rawCustomArtwork = typeof req.body?.customArtworkUrl === 'string' ? req.body.customArtworkUrl.trim() : '';
      let savedCustomArtworkUrl: string | undefined;
      if (rawCustomArtwork) {
        const saved = await saveCustomArtworkFromInput(rawCustomArtwork, rawTracklistId || 'cover');
        savedCustomArtworkUrl = saved.publicUrl || undefined;
      }

      const job = enqueuePublishJob({
        tracklistId: rawTracklistId,
        tracklistUrl,
        title: typeof req.body?.title === 'string' ? req.body.title : undefined,
        performer: typeof req.body?.performer === 'string' ? req.body.performer : undefined,
        artworkUrl: typeof req.body?.artworkUrl === 'string' ? req.body.artworkUrl : undefined,
        format,
        publishMode,
        sendToTelegram,
        customAudioUrl: typeof req.body?.customAudioUrl === 'string' ? req.body.customAudioUrl : undefined,
        customArtworkUrl: savedCustomArtworkUrl,
      });

      res.status(201).json({ job });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка постановки в очередь';
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/jobs/:jobId', async (req, res) => {
    const jobId = String(req.params.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    removeJob(jobId);
    await flushCloudWrites();
    const jobs = Array.from(jobsMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    res.json({ jobs });
  });

  app.delete('/api/jobs', async (_req, res) => {
    clearFinishedJobs();
    await flushCloudWrites();
    const jobs = Array.from(jobsMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    res.json({ jobs });
  });

  app.get('/api/files/:jobId/:partIndex', (req, res) => {
    const jobId = String(req.params.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const partIndex = Math.max(0, Number.parseInt(String(req.params.partIndex || '0'), 10) || 0);
    const files = jobFilesMap.get(jobId);
    if (!files || !files[partIndex]) {
      res.status(404).json({ error: 'Файл не найден или был очищен' });
      return;
    }

    const resolved = path.resolve(files[partIndex]);
    if (!resolved.startsWith(DOWNLOAD_DIR + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Файл недоступен' });
      return;
    }

    const job = jobsMap.get(jobId);
    const ext = path.extname(resolved) || '.mp3';
    const safeTitle = (job?.title || jobId).replace(/[^a-zA-Z0-9а-яА-ЯёЁ _()-]/g, '').trim() || jobId;
    const downloadName = files.length > 1 ? `${safeTitle} (Part ${partIndex + 1})${ext}` : `${safeTitle}${ext}`;

    res.download(resolved, downloadName);
  });

  app.get('/api/jobs/:jobId/files', (req, res) => {
    const jobId = String(req.params.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const files = jobFilesMap.get(jobId) || [];
    const parts = files
      .map((f, idx) => ({
        index: idx,
        sizeBytes: fs.existsSync(f) ? fs.statSync(f).size : 0,
        url: `/api/files/${encodeURIComponent(jobId)}/${idx}`,
      }))
      .filter((p) => p.sizeBytes > 0);
    res.json({ parts });
  });

  app.get('/api/history', async (_req, res) => {
    await syncFromCloudDb({ onJobsSynced: replaceJobsMapFromDb });
    res.json({ history: getHistory() });
  });

  app.delete('/api/history/:tracklistId', async (req, res) => {
    try {
      const rawId = decodeURIComponent(String(req.params.tracklistId || '')).trim();
      const id = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
      const deleteFromTelegram = req.query.telegram === 'true';
      const record = getPublishedRecord(rawId) || getPublishedRecord(id);
      let deletedTelegramCount = 0;
      let telegramWarning: string | undefined;

      if (deleteFromTelegram && record) {
        const { token, channelId } = getTelegramCredentials();
        const targetChannel = record.telegramChannelId || channelId;
        if (!token || !targetChannel) {
          telegramWarning = 'Запись удалена из истории, но сообщения в Telegram не удалены: не заданы токен бота или ID канала в настройках.';
        } else {
          const tgRes = await deletePublishedTelegramPost({
            token,
            channelId: targetChannel,
            record,
          });
          deletedTelegramCount = tgRes.deletedCount;
          if (tgRes.attemptedCount > 0 && tgRes.deletedCount === 0) {
            telegramWarning = 'Запись удалена из истории (сообщения в Telegram уже удалены или старше 48 часов).';
          }
        }
      }

      deletePublishedRecord(rawId);
      if (id && id !== rawId) {
        deletePublishedRecord(id);
      }
      if (record) {
        removeFinishedJobsByTracklistId(record.tracklistId);
        deleteCoverByPublicUrl(record.artworkUrl);
        if (record.id && fs.existsSync(DOWNLOAD_DIR)) {
          try {
            for (const fname of fs.readdirSync(DOWNLOAD_DIR)) {
              if (fname.startsWith(record.id)) {
                fs.unlinkSync(path.join(DOWNLOAD_DIR, fname));
              }
            }
          } catch {
            // ignore file cleanup errors
          }
        }
      } else {
        removeFinishedJobsByTracklistId(id || rawId);
      }

      await flushCloudWrites();
      const jobs = Array.from(jobsMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

      res.json({
        history: getHistory(),
        jobs,
        deletedTelegramCount,
        telegramWarning,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка удаления из истории';
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/history', async (_req, res) => {
    clearHistory();
    clearFinishedJobs();
    await flushCloudWrites();
    const jobs = Array.from(jobsMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    res.json({ history: getHistory(), jobs });
  });

  app.post('/api/history/:tracklistId/update-telegram', async (req, res) => {
    try {
      const tracklistId = String(req.params.tracklistId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const record = getPublishedRecord(tracklistId);
      if (!record) {
        res.status(404).json({ error: 'Запись о публикации не найдена в истории.' });
        return;
      }

      const { token, channelId } = getTelegramCredentials();
      if (!token || !channelId) {
        res.status(400).json({
          error: 'Telegram Bot Token или Channel ID не настроены во вкладке «Настройки бота».',
        });
        return;
      }

      const body = req.body || {};
      const currentSettings = getSettings();

      const tracksText = typeof body.tracksText === 'string' ? body.tracksText.slice(0, 32000) : '';
      const rawTracks = Array.isArray(body.tracks)
        ? (body.tracks as unknown[]).filter(
            (t): t is { position?: unknown; cueSeconds?: unknown; cueFormatted?: unknown; title?: unknown } =>
              Boolean(t && typeof t === 'object'),
          )
        : null;
      const parsedTracks = rawTracks
        ? rawTracks
            .map((t, idx) => ({
              position: typeof t.position === 'string' ? t.position : String(idx + 1).padStart(2, '0'),
              cueSeconds: typeof t.cueSeconds === 'number' && Number.isFinite(t.cueSeconds) ? t.cueSeconds : null,
              cueFormatted: typeof t.cueFormatted === 'string' ? t.cueFormatted : '',
              title: typeof t.title === 'string' ? t.title.trim() : '',
            }))
            .filter((t) => Boolean(t.title))
        : tracksText.trim()
          ? parseEditedTracksText(tracksText)
          : record.tracks || [];

      const genres = typeof body.genres === 'string' ? body.genres.slice(0, 300) : record.genres;
      const date = typeof body.date === 'string' ? body.date.slice(0, 64) : record.date || '';
      const customFooter =
        typeof body.customFooter === 'string' ? body.customFooter.slice(0, 200) : currentSettings.customFooter;
      const includeGenresHashtags =
        typeof body.includeGenresHashtags === 'boolean'
          ? body.includeGenresHashtags
          : currentSettings.includeGenresHashtags;
      const includeSourceLink =
        typeof body.includeSourceLink === 'boolean'
          ? body.includeSourceLink
          : currentSettings.includeSourceLink;
      const updateHeader = typeof body.updateHeader === 'boolean' ? body.updateHeader : true;
      const overrideTargetInput =
        typeof body.overrideTargetInput === 'string' ? body.overrideTargetInput.slice(0, 300) : undefined;
      const overrideTargetKind =
        body.overrideTargetKind === 'audio_caption' ||
        body.overrideTargetKind === 'photo_caption' ||
        body.overrideTargetKind === 'tracklist_message'
          ? body.overrideTargetKind
          : undefined;

      const rawCustomArtwork = typeof body.customArtworkUrl === 'string' ? body.customArtworkUrl.trim() : '';
      let nextArtworkUrl = record.artworkUrl;
      let newCoverJpegBuffer: Buffer | undefined;

      if (rawCustomArtwork && rawCustomArtwork !== record.artworkUrl) {
        const savedCover = await saveCustomArtworkFromInput(rawCustomArtwork, tracklistId);
        nextArtworkUrl = savedCover.publicUrl || record.artworkUrl;
        if (savedCover.jpegBuffer) {
          newCoverJpegBuffer = await normalizeArtworkToJpegBuffer(savedCover.jpegBuffer, 1000);
        } else if (savedCover.publicUrl) {
          const downloadedBuf = await loadArtworkBuffer(savedCover.publicUrl);
          newCoverJpegBuffer = await normalizeArtworkToJpegBuffer(downloadedBuf, 1000);
        }
      }

      const { headerHtml, tracklistHtml, fullCaptionHtml } = buildTelegramPostTexts(
        {
          url: record.tracklistUrl,
          date,
          genres,
          tracks: parsedTracks,
        },
        {
          includeGenresHashtags,
          includeSourceLink,
          customFooter,
        },
      );

      const targetPlacement =
        body.targetPlacement === 'audio_caption' || body.targetPlacement === 'messages'
          ? body.targetPlacement
          : undefined;
      const deleteOldComments =
        typeof body.deleteOldComments === 'boolean' ? body.deleteOldComments : true;

      const tgUpdate = await updatePublishedTelegramPost({
        token,
        channelId: record.telegramChannelId || channelId,
        record,
        headerHtml,
        tracklistHtml,
        fullCaptionHtml,
        updateHeader,
        newCoverJpegBuffer,
        targetPlacement,
        deleteOldCommentsWhenMoved: deleteOldComments,
        overrideTargetInput,
        overrideTargetKind,
      });

      if (nextArtworkUrl !== record.artworkUrl && record.artworkUrl.startsWith('/api/covers/')) {
        deleteCoverByPublicUrl(record.artworkUrl);
      }

      const updatedRecord = updatePublishedRecord(tracklistId, {
        genres,
        date,
        artworkUrl: nextArtworkUrl,
        trackCount: parsedTracks.length,
        tracks: parsedTracks,
        telegramChannelId: tgUpdate.channelId,
        telegramPhotoMessageId: tgUpdate.photoMessageId,
        telegramAudioMessageId: tgUpdate.audioMessageId,
        telegramTracklistTarget: tgUpdate.tracklistTarget,
      });
      if (updatedRecord) {
        syncTrackedStateFromRecord(updatedRecord);
      }
      await flushCloudWrites();

      res.json({
        record: updatedRecord,
        history: getHistory(),
        deletedCommentCount: tgUpdate.deletedCommentCount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось обновить пост в Telegram';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/history/:tracklistId/extract-to-caption', async (req, res) => {
    try {
      const tracklistId = String(req.params.tracklistId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const record = getPublishedRecord(tracklistId);
      if (!record) {
        res.status(404).json({ error: 'Запись не найдена в истории' });
        return;
      }
      const { token, channelId } = getTelegramCredentials();
      if (!token || !channelId) {
        res.status(400).json({ error: 'Telegram-бот не настроен во вкладке «Настройки бота».' });
        return;
      }

      // Check if fresh timecodes are available on 1001Tracklists
      let tracksToUse = record.tracks || [];
      const hadTimecodesBefore = tracksToUse.some(
        (t) => (t.cueSeconds !== null && t.cueSeconds > 0) || (Boolean(t.cueFormatted) && t.cueFormatted !== '00:00' && t.cueFormatted !== '0:00'),
      );
      if (!hadTimecodesBefore) {
        try {
          const fresh = await fetchTracklistDetails(record.tracklistUrl, { forceRefresh: true });
          if (fresh.tracks.length > 0) {
            const hasNew = fresh.tracks.some(
              (t) => (t.cueSeconds !== null && t.cueSeconds > 0) || (Boolean(t.cueFormatted) && t.cueFormatted !== '00:00' && t.cueFormatted !== '0:00'),
            );
            if (hasNew) {
              tracksToUse = fresh.tracks;
            }
          }
        } catch {
          // ignore refresh error, use current tracks
        }
      }

      const settings = getSettings();
      let { tracklistHtml } = buildTelegramPostTexts(
        {
          url: record.tracklistUrl,
          date: record.date || '',
          genres: record.genres || '',
          tracks: tracksToUse,
        },
        settings,
      );

      if (!tracklistHtml) {
        res.status(400).json({ error: 'У этого сета пока нет треклиста для переноса.' });
        return;
      }

      if (tracklistHtml.length > 1024) {
        const compacted = compactTracksText(tracklistHtml, 1010);
        if (compacted.compactedText.length <= 1024) {
          tracklistHtml = compacted.compactedText;
        } else {
          res.status(400).json({
            error: `Длина треклиста (${tracklistHtml.length} симв.) превышает лимит подписи в Telegram (1024 символа). Сократите лишний текст кнопкой «Сократить автоматически» в окне редактирования или переключите размещение в комментарии.`,
          });
          return;
        }
      }

      const tgUpdate = await updatePublishedTelegramPost({
        token,
        channelId: record.telegramChannelId || channelId,
        record,
        headerHtml: '',
        tracklistHtml,
        fullCaptionHtml: tracklistHtml,
        updateHeader: false,
        targetPlacement: 'audio_caption',
        deleteOldCommentsWhenMoved: true,
      });

      const updatedRecord = updatePublishedRecord(tracklistId, {
        trackCount: tracksToUse.length,
        tracks: tracksToUse,
        telegramChannelId: tgUpdate.channelId,
        telegramPhotoMessageId: tgUpdate.photoMessageId,
        telegramAudioMessageId: tgUpdate.audioMessageId,
        telegramTracklistTarget: tgUpdate.tracklistTarget,
      });
      if (updatedRecord) {
        syncTrackedStateFromRecord(updatedRecord);
      }
      await flushCloudWrites();

      res.json({
        record: updatedRecord,
        history: getHistory(),
        deletedCommentCount: tgUpdate.deletedCommentCount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось перенести треклист в аннотацию';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/settings', async (_req, res) => {
    await syncFromCloudDb({ onJobsSynced: replaceJobsMapFromDb });
    const dbPollState = getDbAutoPollState();
    lastPollAt = dbPollState.lastPollAt || lastPollAt;
    lastPollResult = dbPollState.lastPollResult || lastPollResult;
    res.json({
      settings: getSettings(),
      autoPollStatus: {
        lastPollAt,
        lastPollResult,
      },
    });
  });

  app.put('/api/settings', async (req, res) => {
    const body = req.body || {};
    const updated = updateSettings({
      audioFormat: body.audioFormat === 'm4a' ? 'm4a' : body.audioFormat === 'mp3' ? 'mp3' : undefined,
      publishMode:
        body.publishMode === 'photo_then_audio' ||
        body.publishMode === 'audio_with_tracklist' ||
        body.publishMode === 'audio_only'
          ? body.publishMode
          : undefined,
      splitLongSets: typeof body.splitLongSets === 'boolean' ? body.splitLongSets : undefined,
      autoPollEnabled: typeof body.autoPollEnabled === 'boolean' ? body.autoPollEnabled : undefined,
      autoPollIntervalMinutes:
        typeof body.autoPollIntervalMinutes === 'number' ? body.autoPollIntervalMinutes : undefined,
      autoPublishGenres: Array.isArray(body.autoPublishGenres)
        ? body.autoPublishGenres.filter((g: unknown): g is string => typeof g === 'string')
        : undefined,
      includeGenresHashtags:
        typeof body.includeGenresHashtags === 'boolean' ? body.includeGenresHashtags : undefined,
      includeSourceLink:
        typeof body.includeSourceLink === 'boolean' ? body.includeSourceLink : undefined,
      customFooter: typeof body.customFooter === 'string' ? body.customFooter.slice(0, 200) : undefined,
    });
    rescheduleAutoPoll();
    await flushCloudWrites();
    res.json({ settings: updated });
  });

  app.get('/api/cloudflare/config', (_req, res) => {
    res.json({ cloud: getCloudDbStatus() });
  });

  app.post('/api/cloudflare/config', async (req, res) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
      const cloud = await connectAndSyncCloudDb(url, secret, replaceJobsMapFromDb);
      const pollState = getDbAutoPollState();
      lastPollAt = pollState.lastPollAt;
      lastPollResult = pollState.lastPollResult;
      rescheduleAutoPoll();
      const jobs = Array.from(jobsMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      res.json({
        cloud,
        history: getHistory(),
        settings: getSettings(),
        jobs,
        autoPollStatus: { lastPollAt, lastPollResult },
        youtubeCookies: getYouTubeCookiesStatus(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось подключить Cloudflare D1';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/cloudflare/sync', async (_req, res) => {
    try {
      const ok = await syncFromCloudDb({ force: true, onJobsSynced: replaceJobsMapFromDb });
      if (!ok) {
        const status = getCloudDbStatus();
        throw new Error(status.lastError || 'Не удалось синхронизироваться с Cloudflare D1');
      }
      const pollState = getDbAutoPollState();
      lastPollAt = pollState.lastPollAt;
      lastPollResult = pollState.lastPollResult;
      const jobs = Array.from(jobsMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      res.json({
        cloud: getCloudDbStatus(),
        history: getHistory(),
        settings: getSettings(),
        jobs,
        autoPollStatus: { lastPollAt, lastPollResult },
        youtubeCookies: getYouTubeCookiesStatus(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка синхронизации';
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/cloudflare/config', (_req, res) => {
    res.json({ cloud: disconnectCloudDb() });
  });

  app.get('/api/telegram/config', (_req, res) => {
    res.json({ config: getTelegramConfigStatus() });
  });

  app.post('/api/telegram/config', async (req, res) => {
    try {
      const rawToken = typeof req.body?.botToken === 'string' ? req.body.botToken.trim() : '';
      const rawChannel = typeof req.body?.channelId === 'string' ? req.body.channelId.trim() : '';
      const current = getTelegramCredentials();

      const tokenToVerify = rawToken || current.token;
      const channelToVerify = rawChannel || current.channelId;

      if (!tokenToVerify || !channelToVerify) {
        res.status(400).json({ error: 'Укажите Bot Token от @BotFather и Channel ID (@channel или -100...)' });
        return;
      }

      const verified = await testTelegramConnection(tokenToVerify, channelToVerify);
      setRuntimeTelegramCredentials({
        token: rawToken || undefined,
        channelId: verified.resolvedChannelId,
        botUsername: verified.botUsername,
        channelTitle: verified.channelTitle,
        linkedChatId: verified.linkedChatId,
        connectionError: undefined,
      });

      res.json({
        config: getTelegramConfigStatus(),
        verified,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось подключиться к Telegram Bot API';
      setRuntimeTelegramCredentials({ connectionError: message });
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/telegram/mtproto', (_req, res) => {
    res.json({ mtproto: getMtprotoConfigStatus() });
  });

  app.post('/api/telegram/mtproto', async (req, res) => {
    try {
      const currentMt = getMtprotoCredentials();
      const rawApiId = req.body?.apiId;
      const rawApiHash = typeof req.body?.apiHash === 'string' ? req.body.apiHash.trim() : '';

      const parsedApiId =
        typeof rawApiId === 'number'
          ? rawApiId
          : typeof rawApiId === 'string' && rawApiId.trim()
            ? Number.parseInt(rawApiId.trim(), 10)
            : currentMt.apiId;

      const apiId = Number.isInteger(parsedApiId) && parsedApiId > 0 ? parsedApiId : 0;
      const apiHash = rawApiHash || currentMt.apiHash;

      if (!apiId || !apiHash) {
        res.status(400).json({
          error: 'Укажите API ID (целое число) и API Hash с сайта my.telegram.org.',
        });
        return;
      }
      if (!/^[a-fA-F0-9]{16,64}$/.test(apiHash)) {
        res.status(400).json({
          error: 'Некорректный формат API Hash (обычно 32 шестнадцатеричных символа с my.telegram.org).',
        });
        return;
      }

      const { token, channelId } = getTelegramCredentials();
      if (!token) {
        res.status(400).json({
          error: 'Сначала сохраните Bot Token от @BotFather в блоке «Подключение Telegram-бота».',
        });
        return;
      }

      const credentialsChanged =
        apiId !== currentMt.apiId || (rawApiHash && rawApiHash !== currentMt.apiHash);
      const verified = await testMtprotoConnection({
        apiId,
        apiHash,
        botToken: token,
        sessionString: credentialsChanged ? '' : currentMt.sessionString,
        channelId,
      });

      setMtprotoConfig({
        apiId,
        apiHash,
        sessionString: verified.sessionString,
        botUsername: verified.botUsername,
        connectionError: undefined,
      });

      res.json({
        mtproto: getMtprotoConfigStatus(),
        verified: {
          botUsername: verified.botUsername,
          hasSession: Boolean(verified.sessionString),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось авторизовать MTProto клиент';
      const currentMt = getMtprotoCredentials();
      if (currentMt.apiId && currentMt.apiHash) {
        setMtprotoConfig({
          apiId: currentMt.apiId,
          apiHash: currentMt.apiHash,
          sessionString: currentMt.sessionString,
          botUsername: currentMt.botUsername,
          connectionError: message,
        });
      }
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/telegram/mtproto', async (_req, res) => {
    clearMtprotoConfig();
    await disconnectMtprotoClient();
    res.json({ mtproto: getMtprotoConfigStatus() });
  });

  app.get('/api/scraper/proxy', (_req, res) => {
    res.json({ proxy: getScraperProxyStatus() });
  });

  app.post('/api/scraper/proxy', async (req, res) => {
    try {
      const rawProxy = typeof req.body?.proxyUrl === 'string' ? req.body.proxyUrl.trim() : '';
      if (!rawProxy) {
        setRuntimeScraperProxyUrl('');
        clearScraperRateLimit();
        res.json({ proxy: getScraperProxyStatus(), testedCount: 0 });
        return;
      }
      const validated = validateProxyUrl(rawProxy);
      setRuntimeScraperProxyUrl(validated);
      clearScraperRateLimit();

      const items = await fetchLatestTracklists({ genreSlug: 'trance' });
      res.json({
        proxy: getScraperProxyStatus(),
        testedCount: items.length,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось подключиться через прокси';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/youtube/cookies', async (_req, res) => {
    await syncFromCloudDb({ onJobsSynced: replaceJobsMapFromDb });
    res.json({ cookies: getYouTubeCookiesStatus() });
  });

  app.post('/api/youtube/cookies', async (req, res) => {
    try {
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const cookies = setYouTubeCookies(content);
      await flushCloudWrites();
      res.json({ cookies });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось сохранить cookies.txt';
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/youtube/cookies', async (_req, res) => {
    const cookies = clearYouTubeCookies();
    await flushCloudWrites();
    res.json({ cookies });
  });

  app.post('/api/autopoll/run', async (_req, res) => {
    try {
      lastPollAt = new Date().toISOString();
      lastPollResult = await runAutoPollOnce();
      saveDbAutoPollState({ lastPollAt, lastPollResult });
      await flushCloudWrites();
      res.json({
        lastPollAt,
        lastPollResult,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка автопроверки';
      res.status(500).json({ error: message });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API маршрут не найден' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SetCast server running on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
