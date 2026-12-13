import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import type {
  TracklistDetails,
  TracklistScrollCursor,
  TracklistSummary,
} from './shared/types.ts';
import {
  clearProxyCache,
  getProxyCache,
  getScraperProxyStatus,
  setProxyCache,
  setRuntimeScraperProxyUrl,
} from './server/proxyState.ts';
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
  enqueuePublishJob,
  failOrphanedActiveJobsFromDb,
  runAutoPollOnce,
} from './server/jobRunner.ts';
import {
  getActiveCloudCredentials,
  getCloudDbStatus,
  initCloudDbBridge,
  syncFromCloudDb,
  validateCloudWorkerUrl,
} from './server/cloudDb.ts';
import { saveDbCloudConfig } from './server/db.ts';
import {
  getTelegramConfigStatus,
  getTelegramCredentials,
  loadState,
  replaceJobsMapFromDb,
  setRuntimeTelegramCredentials,
} from './server/store.ts';
import { telegramRequest } from './server/telegramBot.ts';

const PORT = 3000;

async function startServer() {
  loadState();
  initCloudDbBridge();
  failOrphanedActiveJobsFromDb();
  const initialCloud = getActiveCloudCredentials();
  if (initialCloud.url && initialCloud.secret) {
    void syncFromCloudDb({ force: true, onJobsSynced: replaceJobsMapFromDb });
  }

  const app = express();
  app.use('/api/tracklists/import-html', express.json({ limit: '4mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, mode: 'hybrid-proxy-executor' });
  });

  app.get('/api/genres', (_req, res) => {
    res.json({ genres: GENRE_OPTIONS });
  });

  async function withTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        err instanceof RateLimitError || msg.includes('429') || msg.includes('503');
      if (!isTransient) throw err;
      await new Promise((r) => setTimeout(r, 1500));
      return fn();
    }
  }

  // Stateless 1001Tracklists CORS/HTML reader endpoints (all state & actions live directly in Cloudflare & GitHub)
  app.get('/api/tracklists', async (req, res) => {
    try {
      const genre = typeof req.query.genre === 'string' ? req.query.genre : '';
      const onlyAudio = req.query.onlyAudio === 'true';
      const cacheKey = `feed:${genre}:${onlyAudio ? '1' : '0'}`;
      const cached = getProxyCache<{
        items: TracklistSummary[];
        cursor: TracklistScrollCursor | null;
        hasMore: boolean;
      }>(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      let items = await withTransientRetry(() => fetchLatestTracklists({ genreSlug: genre }));
      if (onlyAudio) {
        items = items.filter((i) => i.hasDownloadableSource || i.audioStatus === 'unknown');
      }

      const cursor = getListingScrollCursor(genre) || null;
      const payload = {
        items,
        cursor,
        hasMore: cursor ? cursor.hasMore : true,
      };
      setProxyCache(cacheKey, payload, 120_000);
      res.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка загрузки ленты 1001tracklists';
      const isRateLimit = err instanceof RateLimitError || message.includes('429');
      const status = isRateLimit ? 429 : message.includes('503') ? 503 : 502;
      res.status(status).json({ error: message, retryable: status === 429 || status === 503 });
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

      res.json({
        newItems: result.newItems,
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
      res.json({
        items,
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
      const inspectCacheKey = `inspect:${url.trim()}`;
      if (!forceRefresh) {
        const cached = getProxyCache<{ details: TracklistDetails }>(inspectCacheKey);
        if (cached) {
          res.json(cached);
          return;
        }
      }
      try {
        const details = await withTransientRetry(() =>
          fetchTracklistDetails(url, { forceRefresh }),
        );
        const payload = { details };
        setProxyCache(inspectCacheKey, payload, 180_000);
        res.json(payload);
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
          res.json({ details: partial });
          return;
        }
        throw err;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось разобрать треклист';
      const isRateLimit = err instanceof RateLimitError || message.includes('429');
      const status = isRateLimit ? 429 : message.includes('503') ? 503 : 400;
      res.status(status).json({ error: message, retryable: status === 429 || status === 503 });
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
      res.json({ details });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось разобрать HTML';
      res.status(400).json({ error: message });
    }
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
        clearProxyCache();
        res.json({ proxy: getScraperProxyStatus(), testedCount: 0 });
        return;
      }
      const validated = validateProxyUrl(rawProxy);
      setRuntimeScraperProxyUrl(validated);
      clearScraperRateLimit();
      clearProxyCache();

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

  // Cloud sync config for AI Studio backend
  app.post('/api/config/cloud', async (req, res) => {
    try {
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const rawSecret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
      if (rawUrl && rawSecret) {
        const cleanUrl = validateCloudWorkerUrl(rawUrl);
        saveDbCloudConfig({ url: cleanUrl, secret: rawSecret });
        await syncFromCloudDb({ force: true, onJobsSynced: replaceJobsMapFromDb });
      }
      res.json({ ok: true, cloud: getCloudDbStatus() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  // Status of AI Studio local execution contour
  app.get('/api/backend/status', (_req, res) => {
    const tg = getTelegramCredentials();
    const tgConfig = getTelegramConfigStatus();
    const cloud = getCloudDbStatus();
    res.json({
      ok: true,
      mode: 'aistudio',
      telegramConfigured: Boolean(tg.token && tg.channelId),
      telegram: tgConfig,
      cloudConfigured: Boolean(cloud.configured && cloud.connected),
      cloud,
    });
  });

  // Save Telegram bot credentials for local AI Studio execution
  app.post('/api/backend/telegram', async (req, res) => {
    try {
      const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      const channelId = typeof req.body?.channelId === 'string' ? req.body.channelId.trim() : '';
      if (token) {
        const me = await telegramRequest<{ username?: string }>(token, 'getMe', {});
        let channelTitle = '';
        if (channelId) {
          try {
            const chat = await telegramRequest<{ title?: string }>(token, 'getChat', {
              chat_id: channelId,
            });
            channelTitle = chat.title || '';
          } catch {
            // non-fatal
          }
        }
        setRuntimeTelegramCredentials({
          token,
          channelId: channelId || undefined,
          botUsername: me.username,
          channelTitle: channelTitle || undefined,
          connectionError: undefined,
        });
      } else if (channelId) {
        setRuntimeTelegramCredentials({ channelId });
      }
      res.json({ ok: true, telegram: getTelegramConfigStatus() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  // AI Studio local job runner
  app.post('/api/jobs', async (req, res) => {
    try {
      const tg = getTelegramCredentials();
      if (!tg.token || !tg.channelId) {
        res.status(400).json({
          error:
            'Для выполнения в AI Studio укажите токен Telegram-бота и ID канала в «Настройках бота» (секция AI Studio).',
        });
        return;
      }
      const cloud = getActiveCloudCredentials();
      if (cloud.url && cloud.secret) {
        await syncFromCloudDb({ force: false, onJobsSynced: replaceJobsMapFromDb }).catch(() => {});
      }
      const tracklistUrl =
        typeof req.body?.tracklistUrl === 'string' ? req.body.tracklistUrl.trim() : '';
      if (!tracklistUrl) {
        res.status(400).json({ error: 'Не указана ссылка на треклист.' });
        return;
      }
      const job = enqueuePublishJob({
        tracklistUrl,
        tracklistId: typeof req.body?.tracklistId === 'string' ? req.body.tracklistId : undefined,
        title: typeof req.body?.title === 'string' ? req.body.title : undefined,
        performer: typeof req.body?.performer === 'string' ? req.body.performer : undefined,
        artworkUrl: typeof req.body?.artworkUrl === 'string' ? req.body.artworkUrl : undefined,
        format: req.body?.format,
        publishMode: req.body?.publishMode,
        customAudioUrl:
          typeof req.body?.customAudioUrl === 'string' ? req.body.customAudioUrl : undefined,
        customArtworkUrl:
          typeof req.body?.customArtworkUrl === 'string' ? req.body.customArtworkUrl : undefined,
        sendToTelegram: true,
      });
      res.json({ ok: true, job, executedVia: 'aistudio' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  // AI Studio local poll runner
  app.post('/api/poll/run', async (_req, res) => {
    try {
      const tg = getTelegramCredentials();
      if (!tg.token || !tg.channelId) {
        res.status(400).json({
          error:
            'Для автопроверки через AI Studio укажите токен Telegram-бота и ID канала в «Настройках бота».',
        });
        return;
      }
      const cloud = getActiveCloudCredentials();
      if (cloud.url && cloud.secret) {
        await syncFromCloudDb({ force: false, onJobsSynced: replaceJobsMapFromDb }).catch(() => {});
      }
      const result = await runAutoPollOnce();
      res.json({
        ok: true,
        scanned: result.scanned,
        enqueued: result.enqueued,
        executedVia: 'aistudio',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Маршрут не найден.' });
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
    console.log(`SetCast web UI server running on http://0.0.0.0:${PORT} (stateless 1001TL reader; Cloudflare & GitHub called from client)`);
  });
}

void startServer();
