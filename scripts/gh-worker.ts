import 'dotenv/config';
import {
  acquireCloudPollLock,
  ensureCloudTelegramWebhook,
  flushCloudWrites,
  formatNetworkError,
  getCloudDbStatus,
  releaseCloudPollLock,
  syncFromCloudDb,
} from '../server/cloudDb.ts';
import { getDbAutoPollState, saveDbAutoPollState } from '../server/db.ts';
import {
  enqueuePublishJob,
  failOrphanedActiveJobsFromDb,
  removeJob,
  runAutoPollOnce,
  runTrackedReleasesCheckOnce,
  waitForActiveQueueIdle,
} from '../server/jobRunner.ts';
import { disconnectMtprotoClient } from '../server/mtproto.ts';
import { disableScraperProxyForProcess } from '../server/proxyState.ts';
import { isTailscaleCgNatHost } from '../server/scraper.ts';
import { jobsMap, loadState, replaceJobsMapFromDb, getScraperProxyStatus, maskProxyUrl, getScraperProxyUrl, setRuntimeScraperProxyUrl, getSettings } from '../server/store.ts';
import { telegramRequest } from '../server/telegramBot.ts';

function getEnv(name: string): string {
  return (process.env[name] || '').trim();
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function notifyTelegramChat(token: string, chatId: string, html: string): Promise<void> {
  if (!token || !chatId) return;
  try {
    await telegramRequest(token, 'sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  } catch (err) {
    console.warn(
      `[gh-worker] notifyTelegramChat failed:`,
      formatNetworkError(err, 'https://api.telegram.org/bot<token>/sendMessage'),
    );
  }
}

async function main(): Promise<void> {
  const token = getEnv('TELEGRAM_BOT_TOKEN');
  const channelId = getEnv('TELEGRAM_CHANNEL_ID');
  if (!token || !channelId) {
    throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID are required.');
  }

  const workerMode = getEnv('WORKER_MODE') === 'single' ? 'single' : 'poll';
  const tracklistUrl = getEnv('TRACKLIST_URL');
  const notifyChatId = getEnv('NOTIFY_CHAT_ID');

  loadState();

  const cfUrl = getEnv('CF_STATE_URL');
  const cfSecret = getEnv('CF_STATE_SECRET');
  if (cfUrl && cfSecret) {
    console.log(`[gh-worker] Синхронизация состояния с Cloudflare D1 (${cfUrl})...`);
    const ok = await syncFromCloudDb({ force: true, onJobsSynced: replaceJobsMapFromDb });
    if (!ok) {
      const status = getCloudDbStatus();
      throw new Error(
        `Cloudflare D1 sync failed for ${cfUrl}: ${status.lastError || 'check CF_STATE_URL, CF_STATE_SECRET, and Worker DB binding'}`,
      );
    }
    failOrphanedActiveJobsFromDb({ minAgeMs: 25 * 60 * 1000, ignoreCloudQueued: true });
    await ensureCloudTelegramWebhook(token);
  }

  const settings = getSettings();
  const envProxy = getEnv('TRACKLISTS_PROXY_URL');
  const settingsProxy = String((settings as any).scraperProxyUrl || '').trim();
  const isGhActions = getEnv('GITHUB_ACTIONS') === 'true';

  if (settingsProxy) {
    setRuntimeScraperProxyUrl(settingsProxy);
  }
  const activeProxyBeforeCheck = getScraperProxyUrl();
  if (isGhActions && activeProxyBeforeCheck && isTailscaleCgNatHost(activeProxyBeforeCheck)) {
    console.warn(
      `[gh-worker] Прокси (${maskProxyUrl(activeProxyBeforeCheck)}) использует Tailscale IP (100.64.0.0/10), недоступный с GitHub Actions runner — прокси отключён для этого запуска.`,
    );
    disableScraperProxyForProcess();
  } else if (isGhActions && envProxy && isTailscaleCgNatHost(envProxy) && !activeProxyBeforeCheck) {
    disableScraperProxyForProcess();
  }
  const proxyStatus = getScraperProxyStatus();
  console.log(`[gh-worker] Scraper proxy status: configured=${proxyStatus.configured}, fromEnv=${proxyStatus.fromEnv}, url=${maskProxyUrl(getScraperProxyUrl())}`);

  if (workerMode === 'poll' && getEnv('GITHUB_EVENT_NAME') === 'schedule') {
    if (!settings.autoPollEnabled) {
      console.log('[gh-worker] Автопубликация отключена в настройках (autoPollEnabled=false). Пропуск планового запуска.');
      return;
    }
    if (settings.executionBackend === 'aistudio') {
      console.log('[gh-worker] Выбран бэкенд AI Studio (executionBackend=aistudio). Пропуск планового запуска в GitHub Actions.');
      return;
    }
    const autoPollState = getDbAutoPollState();
    const intervalMs = Math.max(5, Number(settings.autoPollIntervalMinutes) || 30) * 60_000;
    const graceMs = Math.min(6 * 60_000, Math.floor(intervalMs * 0.25));
    if (autoPollState.lastPollAt) {
      const elapsedMs = Date.now() - Date.parse(autoPollState.lastPollAt);
      if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < intervalMs - graceMs) {
        console.log(
          `[gh-worker] Резервный cron GitHub Actions пропущен: последний автоопрос был ${Math.round(elapsedMs / 60000)} мин назад (< ${Math.round((intervalMs - graceMs) / 60000)} мин).`,
        );
        return;
      }
    }
  }

  let pollLockId: string | undefined;
  if (workerMode === 'poll' && cfUrl && cfSecret) {
    const lock = await acquireCloudPollLock({
      owner: `gh-run-${getEnv('GITHUB_RUN_ID') || Date.now()}`,
      ttlMs: 20 * 60 * 1000,
    });
    if (!lock.acquired) {
      console.log(
        `[gh-worker] Другой экземпляр poll уже активен (holder: ${lock.holder || 'unknown'}, expiresAt: ${lock.expiresAt || 'n/a'}). Завершение без ошибки.`,
      );
      return;
    }
    pollLockId = lock.lockId;
  }

  try {
    if (workerMode === 'single') {
      if (!tracklistUrl) {
        throw new Error('TRACKLIST_URL is required when WORKER_MODE=single.');
      }
      const idMatch = tracklistUrl.match(/\/tracklist\/([a-z0-9]+)/i);
      const targetId = idMatch?.[1] || '';
      for (const existing of Array.from(jobsMap.values())) {
        if (
          existing.id.startsWith('gh-') &&
          existing.status === 'queued' &&
          (existing.tracklistUrl === tracklistUrl || (targetId && existing.tracklistId === targetId))
        ) {
          removeJob(existing.id);
        }
      }
      const rawFormat = getEnv('AUDIO_FORMAT_OVERRIDE');
      const rawMode = getEnv('PUBLISH_MODE_OVERRIDE');
      const customAudioUrl = getEnv('CUSTOM_AUDIO_URL_OVERRIDE') || undefined;
      const job = enqueuePublishJob({
        tracklistUrl,
        sendToTelegram: true,
        ...(rawFormat === 'mp3' || rawFormat === 'm4a' ? { format: rawFormat } : {}),
        ...(rawMode === 'photo_then_audio' ||
        rawMode === 'audio_with_tracklist' ||
        rawMode === 'audio_only'
          ? { publishMode: rawMode }
          : {}),
        ...(customAudioUrl ? { customAudioUrl } : {}),
      });
      await waitForActiveQueueIdle();

      const finished = jobsMap.get(job.id);
      if (finished?.status === 'failed') {
        throw new Error(finished.error || 'Не удалось обработать и опубликовать треклист.');
      }

      const sizeMb = finished?.fileSizeBytes
        ? `${(finished.fileSizeBytes / (1024 * 1024)).toFixed(1)} МБ`
        : 'без аудио';
      const bitrate = finished?.bitrateKbps ? ` · ${finished.bitrateKbps} kbps` : '';
      await notifyTelegramChat(
        token,
        notifyChatId,
        `Опубликовано: <b>${escapeHtml(finished?.title || job.title)}</b> (${escapeHtml(sizeMb + bitrate)})`,
      );
      return;
    }

    const maxEnqueue = Math.max(1, Math.min(20, Number.parseInt(getEnv('MAX_PER_RUN'), 10) || 8));
    const jobIdsBeforePoll = new Set(jobsMap.keys());
    const pollStartedAt = new Date().toISOString();
    const pollResult = await runAutoPollOnce({
      skipTrackedCheck: true,
      maxEnqueue,
    });
    saveDbAutoPollState({
      lastPollAt: pollStartedAt,
      lastPollResult: pollResult,
    });

    const newBatchJobs = Array.from(jobsMap.values()).filter((j) => !jobIdsBeforePoll.has(j.id));
    console.log(
      `[gh-worker] Автоопрос завершён: просканировано ${pollResult.scanned}, новых в очереди ${pollResult.enqueued}.`,
    );
    if (newBatchJobs.length > 0) {
      console.log(
        `[gh-worker] Пачка к публикации (${newBatchJobs.length}): ${newBatchJobs.map((j) => `${j.tracklistId} (${j.title})`).join(' | ')}`,
      );
    }

    await waitForActiveQueueIdle();
    await runTrackedReleasesCheckOnce();

    const completedJobs = newBatchJobs.filter((j) => jobsMap.get(j.id)?.status === 'completed');
    const failedJobs = newBatchJobs.filter((j) => jobsMap.get(j.id)?.status === 'failed');
    if (newBatchJobs.length > 0) {
      console.log(
        `[gh-worker] Итог пачки: успешно ${completedJobs.length}, с ошибкой ${failedJobs.length}.`,
      );
      for (const fj of failedJobs) {
        const latest = jobsMap.get(fj.id);
        console.error(
          `[gh-worker] Ошибка задачи ${fj.tracklistId} (${fj.title}): ${latest?.error || 'unknown error'}`,
        );
      }
    }

    if (notifyChatId) {
      await notifyTelegramChat(
        token,
        notifyChatId,
        `Автопроверка завершена. Проверено сетов: <b>${pollResult.scanned}</b> · Новых в очереди: <b>${pollResult.enqueued}</b> · Опубликовано: <b>${completedJobs.length}</b> · Ошибок: <b>${failedJobs.length}</b>.`,
      );
    }

    if (newBatchJobs.length > 0 && completedJobs.length === 0 && failedJobs.length > 0) {
      const firstErr = jobsMap.get(failedJobs[0].id)?.error || 'Все задачи в пачке завершились с ошибкой.';
      throw new Error(`Ни один сет из пачки не опубликован (${failedJobs.length} ошибок). Первая ошибка: ${firstErr}`);
    }
  } catch (err) {
    const formatted = formatNetworkError(err);
    console.error(`[gh-worker] Ошибка выполнения в GitHub Actions:\n${formatted}`);
    if (err instanceof Error && err.stack) {
      console.error(`[gh-worker] Stack trace:\n${err.stack}`);
    }
    const message = err instanceof Error ? err.message : String(err);
    await notifyTelegramChat(
      token,
      notifyChatId,
      `Ошибка обработки в GitHub Actions: ${escapeHtml(message)}`,
    );
    throw err;
  } finally {
    await flushCloudWrites();
    await releaseCloudPollLock(pollLockId);
    await disconnectMtprotoClient();
    console.log('[gh-worker] Соединения закрыты, воркер завершён.');
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[gh-worker] Fatal error:', formatNetworkError(err));
    if (err instanceof Error && err.stack) {
      console.error(err.stack);
      if ((err as any).cause instanceof Error && (err as any).cause.stack) {
        console.error('Caused by:', (err as any).cause.stack);
      }
    }
    process.exit(1);
  });
