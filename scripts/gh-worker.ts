import 'dotenv/config';
import fs from 'node:fs';
import type { AudioFormat, PublishMode } from '../shared/types.ts';
import { downloadAndPrepareAudio, prepareArtworkFiles } from '../server/audioPipeline.ts';
import { disconnectMtprotoClient } from '../server/mtproto.ts';
import {
  assertSafeTracklistUrl,
  fetchLatestTracklists,
  fetchTracklistDetails,
} from '../server/scraper.ts';
import { publishToTelegram, telegramRequest } from '../server/telegramBot.ts';

function getEnv(name: string): string {
  return (process.env[name] || '').trim();
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function fetchPublishedIdsFromCloudflare(stateUrl: string, secret: string): Promise<Set<string>> {
  if (!stateUrl || !secret) return new Set();
  const res = await fetch(`${stateUrl.replace(/\/$/, '')}/state`, {
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare state GET failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { ids?: string[] };
  return new Set(Array.isArray(data.ids) ? data.ids : []);
}

async function savePublishedIdsToCloudflare(
  stateUrl: string,
  secret: string,
  addIds: string[],
): Promise<void> {
  if (!stateUrl || !secret || addIds.length === 0) return;
  const res = await fetch(`${stateUrl.replace(/\/$/, '')}/state`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ addIds }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare state POST failed: HTTP ${res.status}`);
  }
}

async function notifyTelegramChat(token: string, chatId: string, html: string): Promise<void> {
  if (!token || !chatId) return;
  await telegramRequest(token, 'sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  }).catch(() => {});
}

async function publishSingleTracklist(params: {
  url: string;
  token: string;
  channelId: string;
  format: AudioFormat;
  publishMode: PublishMode;
  mtproto?: { apiId: number; apiHash: string; sessionString?: string };
}): Promise<{ tracklistId: string; title: string; sizeMb: string; bitrateKbps: number }> {
  const safeUrl = assertSafeTracklistUrl(params.url).toString();
  const details = await fetchTracklistDetails(safeUrl, { forceRefresh: true });
  const jobId = `gha_${details.id}_${Date.now()}`;
  const downloadable = details.mediaSources.filter((s) => s.downloadable);

  let audioPaths: string[] = [];
  let coverHqPath: string | undefined;
  let thumbPath: string | undefined;
  let durationSeconds = 3600;
  let bitrateKbps = 0;
  let totalSizeBytes = 0;

  if (downloadable.length > 0) {
    const prep = await downloadAndPrepareAudio({
      jobId,
      mediaSources: details.mediaSources,
      format: params.format,
      title: details.setTitle,
      performer: details.performer,
      album: details.title,
      genre: details.genres,
      date: details.date,
      artworkUrl: details.artworkUrl,
      allowLargeMtproto: Boolean(params.mtproto?.apiId && params.mtproto?.apiHash),
      onStage: (stage, text) => {
        console.log(`[${details.id}] [${stage}] ${text}`);
      },
    });
    audioPaths = prep.audioPaths;
    coverHqPath = prep.coverHqPath;
    thumbPath = prep.thumbPath;
    durationSeconds = prep.durationSeconds;
    bitrateKbps = prep.bitrateKbps;
    totalSizeBytes = prep.totalSizeBytes;
  } else if (details.artworkUrl) {
    const art = await prepareArtworkFiles(details.artworkUrl, jobId);
    coverHqPath = art.coverHqPath;
    thumbPath = art.thumbPath;
  }

  try {
    await publishToTelegram({
      token: params.token,
      channelId: params.channelId,
      details,
      audioPaths,
      coverHqPath,
      thumbPath,
      durationSeconds,
      publishMode: params.publishMode,
      settings: {
        includeGenresHashtags: true,
        includeSourceLink: true,
        customFooter: '',
      },
      mtproto: params.mtproto,
      onProgress: (text) => {
        console.log(`[${details.id}] [upload] ${text}`);
      },
    });
  } finally {
    for (const p of [...audioPaths, coverHqPath, thumbPath]) {
      if (p && fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    tracklistId: details.id,
    title: details.title,
    sizeMb: (totalSizeBytes / (1024 * 1024)).toFixed(1),
    bitrateKbps,
  };
}

async function main(): Promise<void> {
  const token = getEnv('TELEGRAM_BOT_TOKEN');
  const channelId = getEnv('TELEGRAM_CHANNEL_ID');
  if (!token || !channelId) {
    throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID are required.');
  }

  const apiId = Number.parseInt(getEnv('TELEGRAM_API_ID'), 10) || 0;
  const apiHash = getEnv('TELEGRAM_API_HASH');
  const sessionString = getEnv('TELEGRAM_MTPROTO_SESSION');
  const mtproto =
    apiId > 0 && apiHash
      ? { apiId, apiHash, sessionString: sessionString || undefined }
      : undefined;

  const format: AudioFormat = getEnv('AUDIO_FORMAT') === 'm4a' ? 'm4a' : 'mp3';
  const rawMode = getEnv('PUBLISH_MODE');
  const publishMode: PublishMode =
    rawMode === 'audio_with_tracklist' || rawMode === 'audio_only'
      ? rawMode
      : 'photo_then_audio';

  const workerMode = getEnv('WORKER_MODE') === 'single' ? 'single' : 'poll';
  const tracklistUrl = getEnv('TRACKLIST_URL');
  const notifyChatId = getEnv('NOTIFY_CHAT_ID');
  const cfStateUrl = getEnv('CF_STATE_URL');
  const cfStateSecret = getEnv('CF_STATE_SECRET');

  try {
    if (workerMode === 'single') {
      if (!tracklistUrl) {
        throw new Error('TRACKLIST_URL is required when WORKER_MODE=single.');
      }
      const res = await publishSingleTracklist({
        url: tracklistUrl,
        token,
        channelId,
        format,
        publishMode,
        mtproto,
      });
      await savePublishedIdsToCloudflare(cfStateUrl, cfStateSecret, [res.tracklistId]);
      await notifyTelegramChat(
        token,
        notifyChatId,
        `Опубликовано: <b>${escapeHtml(res.title)}</b> (${escapeHtml(res.sizeMb)} МБ · ${res.bitrateKbps} kbps)`,
      );
      return;
    }

    const publishedIds = await fetchPublishedIdsFromCloudflare(cfStateUrl, cfStateSecret);
    const genresRaw = getEnv('AUTO_POLL_GENRES');
    const genres = genresRaw
      ? genresRaw
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean)
      : [''];
    const maxPerRun = Math.max(1, Math.min(10, Number.parseInt(getEnv('MAX_PER_RUN'), 10) || 3));

    const newlyPublishedIds: string[] = [];
    let processed = 0;

    for (const genreSlug of genres) {
      if (processed >= maxPerRun) break;
      const items = await fetchLatestTracklists({ genreSlug });
      for (const item of items) {
        if (processed >= maxPerRun) break;
        if (publishedIds.has(item.id)) continue;
        if (!item.hasDownloadableSource) continue;

        try {
          const res = await publishSingleTracklist({
            url: item.url,
            token,
            channelId,
            format,
            publishMode,
            mtproto,
          });
          publishedIds.add(res.tracklistId);
          newlyPublishedIds.push(res.tracklistId);
          processed++;
        } catch (err) {
          console.error(`[${item.id}] Publish error:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    await savePublishedIdsToCloudflare(cfStateUrl, cfStateSecret, newlyPublishedIds);
    if (notifyChatId) {
      await notifyTelegramChat(
        token,
        notifyChatId,
        `Автопроверка завершена. Опубликовано новых сетов: <b>${newlyPublishedIds.length}</b>.`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await notifyTelegramChat(token, notifyChatId, `Ошибка обработки в GitHub Actions: ${escapeHtml(message)}`);
    throw err;
  } finally {
    await disconnectMtprotoClient();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
