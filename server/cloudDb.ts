import type { CloudDbStatus, PublishedRecord, PublishJob } from '../shared/types.ts';
import {
  applyCloudBootstrapToLocalDb,
  getDbCloudConfig,
  loadDbJobs,
  loadLocalSnapshotForCloudSync,
  registerCloudMutationHooks,
  saveDbCloudConfig,
  type TrackedRelease,
} from './db.ts';

const MIN_PULL_GAP_MS = 6_000;

let writeQueue: Promise<void> = Promise.resolve();
let activePullPromise: Promise<boolean> | null = null;
let lastPullSuccessAt = 0;
let runtimeLastError: string | undefined;
let runtimeLastSyncAt: string | undefined;
let runtimeD1Ready: boolean | undefined;

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '0.0.0.0') {
    return true;
  }
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^169\.254\./.test(lower)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(lower)) {
    return true;
  }
  return false;
}

export function validateCloudWorkerUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Некорректный URL Cloudflare Worker (пример: https://setcast.onsmot.workers.dev).');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('URL Cloudflare Worker должен начинаться с https://.');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('Запрещён локальный или внутренний IP-адрес.');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export function getActiveCloudCredentials(): {
  url: string;
  secret: string;
  fromEnv: boolean;
} {
  const envUrl = process.env.CF_STATE_URL?.trim() || '';
  const envSecret = process.env.CF_STATE_SECRET?.trim() || '';
  const dbCfg = getDbCloudConfig();

  if (dbCfg?.url && dbCfg?.secret) {
    return {
      url: dbCfg.url.replace(/\/+$/, ''),
      secret: dbCfg.secret,
      fromEnv: false,
    };
  }

  if (envUrl && envSecret) {
    return {
      url: envUrl.replace(/\/+$/, ''),
      secret: envSecret,
      fromEnv: true,
    };
  }

  return {
    url: dbCfg?.url || envUrl,
    secret: '',
    fromEnv: Boolean(envUrl),
  };
}

export function isCloudDbConfigured(): boolean {
  const creds = getActiveCloudCredentials();
  return Boolean(creds.url && creds.secret);
}

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••';
  return `${secret.slice(0, 3)}••••••${secret.slice(-3)}`;
}

export function formatNetworkError(err: unknown, targetUrl?: string): string {
  if (!err) return targetUrl ? `[${targetUrl}] unknown error` : 'unknown error';
  const parts: string[] = [];
  if (targetUrl) {
    parts.push(`target: ${targetUrl}`);
  }
  if (err instanceof Error) {
    parts.push(`error: ${err.name}: ${err.message}`);
    const cause: any = (err as any).cause;
    if (cause) {
      if (cause instanceof Error) {
        parts.push(`cause: ${cause.name}: ${cause.message}`);
        if ((cause as any).code) parts.push(`code: ${(cause as any).code}`);
        if ((cause as any).syscall) parts.push(`syscall: ${(cause as any).syscall}`);
        if ((cause as any).hostname) parts.push(`hostname: ${(cause as any).hostname}`);
      } else if (typeof cause === 'object' && cause !== null) {
        if ((cause as any).code) parts.push(`code: ${(cause as any).code}`);
        if ((cause as any).message) parts.push(`cause: ${(cause as any).message}`);
        else parts.push(`cause: ${JSON.stringify(cause)}`);
        if ((cause as any).syscall) parts.push(`syscall: ${(cause as any).syscall}`);
        if ((cause as any).hostname) parts.push(`hostname: ${(cause as any).hostname}`);
      } else {
        parts.push(`cause: ${String(cause)}`);
      }
    }
  } else {
    parts.push(`error: ${String(err)}`);
  }
  return parts.join(' | ');
}

export function getCloudDbStatus(): CloudDbStatus {
  const creds = getActiveCloudCredentials();
  const dbCfg = getDbCloudConfig();
  return {
    configured: Boolean(creds.url && creds.secret),
    fromEnv: creds.fromEnv,
    url: creds.url,
    maskedSecret: maskSecret(creds.secret),
    connected: Boolean(creds.url && creds.secret && !runtimeLastError && (runtimeLastSyncAt || dbCfg?.lastSyncAt)),
    d1Ready: runtimeD1Ready,
    lastSyncAt: runtimeLastSyncAt || dbCfg?.lastSyncAt,
    lastError: runtimeLastError ?? dbCfg?.lastError,
  };
}

async function cloudFetch(
  url: string,
  secret: string,
  pathSuffix: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<Response> {
  const base = url.replace(/\/+$/, '');
  const targetUrl = `${base}${pathSuffix}`;
  try {
    const res = await fetch(targetUrl, {
      ...init,
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
      signal: AbortSignal.timeout(init?.timeoutMs ?? 15_000),
    });
    return res;
  } catch (err: unknown) {
    const details = formatNetworkError(err, targetUrl);
    const enriched = new Error(`cloudFetch failed: ${details}`);
    (enriched as any).cause = err;
    if (err instanceof Error && err.stack) {
      enriched.stack = `${enriched.stack}\nCaused by: ${err.stack}`;
    }
    throw enriched;
  }
}

function enqueueCloudMutation(label: string, fn: (url: string, secret: string) => Promise<void>): void {
  const creds = getActiveCloudCredentials();
  if (!creds.url || !creds.secret) return;

  writeQueue = writeQueue
    .then(async () => {
      const latest = getActiveCloudCredentials();
      if (!latest.url || !latest.secret) return;
      await fn(latest.url, latest.secret);
      runtimeLastError = undefined;
      runtimeLastSyncAt = new Date().toISOString();
    })
    .catch((err) => {
      const details = formatNetworkError(err);
      runtimeLastError = `${label}: ${details}`;
      console.warn(`[cloudDb] ${label} mutation failed: ${details}`);
      if (err instanceof Error && err.stack) {
        console.warn(`[cloudDb] ${label} stack:\n${err.stack}`);
      }
    });
}

export async function flushCloudWrites(): Promise<void> {
  await writeQueue;
}

export function initCloudDbBridge(): void {
  registerCloudMutationHooks({
    onSaveSettings: (key, value) => {
      enqueueCloudMutation(`PUT /db/settings (${key})`, async (url, secret) => {
        const res = await cloudFetch(url, secret, '/db/settings', {
          method: 'PUT',
          body: JSON.stringify({ key, value }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onSaveHistory: (record: PublishedRecord) => {
      enqueueCloudMutation(`PUT /db/history/${record.tracklistId}`, async (url, secret) => {
        const res = await cloudFetch(
          url,
          secret,
          `/db/history/${encodeURIComponent(record.tracklistId)}`,
          {
            method: 'PUT',
            body: JSON.stringify({ record }),
          },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onDeleteHistory: (tracklistId: string) => {
      enqueueCloudMutation(`DELETE /db/history/${tracklistId}`, async (url, secret) => {
        const res = await cloudFetch(
          url,
          secret,
          `/db/history/${encodeURIComponent(tracklistId)}`,
          { method: 'DELETE' },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onClearHistory: () => {
      enqueueCloudMutation('DELETE /db/history', async (url, secret) => {
        const res = await cloudFetch(url, secret, '/db/history', { method: 'DELETE' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onSaveJob: (job: PublishJob) => {
      enqueueCloudMutation(`PUT /db/jobs/${job.id}`, async (url, secret) => {
        const res = await cloudFetch(url, secret, `/db/jobs/${encodeURIComponent(job.id)}`, {
          method: 'PUT',
          body: JSON.stringify({ job }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onDeleteJob: (jobId: string) => {
      enqueueCloudMutation(`DELETE /db/jobs/${jobId}`, async (url, secret) => {
        const res = await cloudFetch(url, secret, `/db/jobs/${encodeURIComponent(jobId)}`, {
          method: 'DELETE',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onClearFinishedJobs: (tracklistId?: string) => {
      const qs = tracklistId ? `?tracklistId=${encodeURIComponent(tracklistId)}` : '';
      enqueueCloudMutation(`DELETE /db/jobs${qs}`, async (url, secret) => {
        const res = await cloudFetch(url, secret, `/db/jobs${qs}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onMarkSeen: (params) => {
      enqueueCloudMutation(`POST /db/seen (${params.tracklistId})`, async (url, secret) => {
        const res = await cloudFetch(url, secret, '/db/seen', {
          method: 'POST',
          body: JSON.stringify(params),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onSaveTracked: (release: TrackedRelease) => {
      enqueueCloudMutation(`PUT /db/tracked/${release.tracklistId}`, async (url, secret) => {
        const res = await cloudFetch(
          url,
          secret,
          `/db/tracked/${encodeURIComponent(release.tracklistId)}`,
          {
            method: 'PUT',
            body: JSON.stringify({ release }),
          },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
    onRemoveTracked: (tracklistId: string) => {
      enqueueCloudMutation(`DELETE /db/tracked/${tracklistId}`, async (url, secret) => {
        const res = await cloudFetch(
          url,
          secret,
          `/db/tracked/${encodeURIComponent(tracklistId)}`,
          { method: 'DELETE' },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      });
    },
  });
}

export async function syncFromCloudDb(options?: {
  force?: boolean;
  onJobsSynced?: (jobs: PublishJob[]) => void;
}): Promise<boolean> {
  const creds = getActiveCloudCredentials();
  if (!creds.url || !creds.secret) return false;

  if (!options?.force && Date.now() - lastPullSuccessAt < MIN_PULL_GAP_MS) {
    return true;
  }

  if (activePullPromise) {
    return activePullPromise;
  }

  activePullPromise = (async () => {
    try {
      await flushCloudWrites();
      const res = await cloudFetch(creds.url, creds.secret, '/db/bootstrap', {
        method: 'GET',
        timeoutMs: 15_000,
      });

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }

      const data = (await res.json()) as Parameters<typeof applyCloudBootstrapToLocalDb>[0];
      applyCloudBootstrapToLocalDb(data);
      options?.onJobsSynced?.(loadDbJobs(60));

      const nowIso = new Date().toISOString();
      lastPullSuccessAt = Date.now();
      runtimeLastSyncAt = nowIso;
      runtimeLastError = undefined;
      runtimeD1Ready = true;

      const dbCfg = getDbCloudConfig();
      if (dbCfg) {
        saveDbCloudConfig({
          ...dbCfg,
          lastSyncAt: nowIso,
          lastError: undefined,
        });
      }
      return true;
    } catch (err) {
      const targetUrl = `${creds.url}/db/bootstrap`;
      const details = formatNetworkError(err, targetUrl);
      runtimeLastError = details;
      console.warn(`[cloudDb] Pull failed: ${details}`);
      if (err instanceof Error && err.stack) {
        console.warn(`[cloudDb] Pull stack:\n${err.stack}`);
      }
      return false;
    } finally {
      activePullPromise = null;
    }
  })();

  return activePullPromise;
}

export async function connectAndSyncCloudDb(
  rawUrl: string,
  rawSecret: string,
  onJobsSynced?: (jobs: PublishJob[]) => void,
): Promise<CloudDbStatus> {
  const current = getActiveCloudCredentials();
  const cleanUrl = validateCloudWorkerUrl(rawUrl || current.url);
  const cleanSecret = rawSecret.trim() || current.secret;

  if (!cleanSecret) {
    throw new Error('Укажите STATE_SECRET от вашего Cloudflare Worker.');
  }

  // 1. Check /health and verify D1 binding exists
  const healthUrl = `${cleanUrl}/health`;
  let healthRes: Response;
  try {
    healthRes = await fetch(healthUrl, {
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const details = formatNetworkError(err, healthUrl);
    console.error(`[cloudDb] Health check failed: ${details}`);
    if (err instanceof Error && err.stack) {
      console.error(`[cloudDb] Health check stack:\n${err.stack}`);
    }
    throw new Error(`Cloudflare Worker недоступен (${healthUrl}): ${details}`);
  }
  if (!healthRes.ok) {
    throw new Error(`Cloudflare Worker недоступен (HTTP ${healthRes.status}).`);
  }
  const healthData = (await healthRes.json().catch(() => ({}))) as {
    ok?: boolean;
    d1?: boolean;
  };
  if (typeof healthData.d1 !== 'boolean') {
    runtimeD1Ready = false;
    throw new Error(
      'На этом URL всё ещё запущена старая версия Cloudflare Worker (без D1 и маршрутов /db/*). Обновите cloudflare/worker.ts в GitHub (onsmot/setcast) и передеплойте Worker в Cloudflare.',
    );
  }
  if (healthData.d1 === false) {
    runtimeD1Ready = false;
    throw new Error(
      'Worker обновлён, но к нему не подключена база D1 (binding "DB"). Создайте D1 в Cloudflare → Storage & Databases → D1 и привяжите её в Worker → Settings → Bindings с именем DB.',
    );
  }

  // 2. Verify authorization via /db/bootstrap
  const bootRes = await cloudFetch(cleanUrl, cleanSecret, '/db/bootstrap', {
    method: 'GET',
    timeoutMs: 15_000,
  });
  if (bootRes.status === 401) {
    throw new Error('Неверный STATE_SECRET (HTTP 401). Проверьте секрет в Cloudflare Worker.');
  }
  if (bootRes.status === 404) {
    throw new Error(
      'Маршрут /db/bootstrap не найден (HTTP 404): в Cloudflare всё ещё задеплоена старая версия Worker без D1.',
    );
  }
  if (!bootRes.ok) {
    const errJson = (await bootRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || `Ошибка D1 API: HTTP ${bootRes.status}`);
  }

  // 3. Seed D1 with any local-only records (INSERT OR IGNORE — never overwrites existing D1 rows)
  const snapshot = loadLocalSnapshotForCloudSync();
  const seedRes = await cloudFetch(cleanUrl, cleanSecret, '/db/sync', {
    method: 'POST',
    body: JSON.stringify(snapshot),
    timeoutMs: 20_000,
  });
  if (!seedRes.ok) {
    const errJson = (await seedRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || `Ошибка начальной синхронизации: HTTP ${seedRes.status}`);
  }

  const nowIso = new Date().toISOString();
  runtimeD1Ready = true;
  runtimeLastError = undefined;
  runtimeLastSyncAt = nowIso;
  saveDbCloudConfig({
    url: cleanUrl,
    secret: cleanSecret,
    lastSyncAt: nowIso,
  });

  // 4. Pull canonical merged state back from D1 into local SQLite + memory
  await syncFromCloudDb({ force: true, onJobsSynced });
  return getCloudDbStatus();
}

export function disconnectCloudDb(): CloudDbStatus {
  saveDbCloudConfig(null);
  runtimeLastError = undefined;
  runtimeLastSyncAt = undefined;
  runtimeD1Ready = undefined;
  lastPullSuccessAt = 0;
  return getCloudDbStatus();
}

export async function ensureCloudTelegramWebhook(botToken: string): Promise<void> {
  const creds = getActiveCloudCredentials();
  if (!creds.url || !creds.secret || !botToken.trim()) return;

  const expectedUrl = `${creds.url.replace(/\/+$/, '')}/webhook`;
  const getWebhookInfoUrl = `https://api.telegram.org/bot${botToken.trim()}/getWebhookInfo`;
  try {
    const infoRes = await fetch(getWebhookInfoUrl, {
      signal: AbortSignal.timeout(8_000),
    });
    if (infoRes.ok) {
      const infoJson = (await infoRes.json()) as {
        ok?: boolean;
        result?: { url?: string; last_error_message?: string };
      };
      if (infoJson.ok && infoJson.result?.url === expectedUrl && !infoJson.result?.last_error_message) {
        return;
      }
      if (infoJson.result?.last_error_message) {
        console.warn(
          `[cloudDb] Telegram webhook reported error (${infoJson.result.last_error_message}), re-registering /setup-webhook...`,
        );
      }
    }

    await cloudFetch(creds.url, creds.secret, '/setup-webhook', {
      method: 'POST',
      timeoutMs: 10_000,
    });
  } catch (err) {
    console.warn(`[cloudDb] Webhook setup probe error: ${formatNetworkError(err, getWebhookInfoUrl)}`);
  }
}

export async function resolveCloudForward(
  channelId: string,
  channelMsgId: number,
): Promise<{ discussionChatId: number; discussionMessageId: number } | null> {
  const creds = getActiveCloudCredentials();
  if (!creds.url || !creds.secret) return null;

  const deadline = Date.now() + 25_000;
  const forwardUrl = `${creds.url}/forward?channelId=${encodeURIComponent(channelId)}&messageId=${encodeURIComponent(String(channelMsgId))}`;
  while (Date.now() < deadline) {
    try {
      const res = await cloudFetch(
        creds.url,
        creds.secret,
        `/forward?channelId=${encodeURIComponent(channelId)}&messageId=${encodeURIComponent(String(channelMsgId))}`,
        { method: 'GET', timeoutMs: 5_000 },
      );
      if (res.ok) {
        const data = (await res.json()) as {
          found?: boolean;
          discussionChatId?: number;
          discussionMessageId?: number;
        };
        if (data.found && data.discussionChatId && data.discussionMessageId) {
          console.log(
            `[cloudDb] Resolved discussion forward for channel ${channelId} msg ${channelMsgId} -> chat ${data.discussionChatId} msg ${data.discussionMessageId}`,
          );
          return {
            discussionChatId: data.discussionChatId,
            discussionMessageId: data.discussionMessageId,
          };
        }
      }
    } catch (err) {
      console.warn(`[cloudDb] resolveCloudForward attempt error: ${formatNetworkError(err, forwardUrl)}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.warn(
    `[cloudDb] Timed out waiting for Telegram auto-forward (channel=${channelId}, msg=${channelMsgId}). Verify bot is admin in discussion group & webhook is active.`,
  );
  return null;
}

export async function acquireCloudPollLock(params?: {
  owner?: string;
  ttlMs?: number;
}): Promise<{
  acquired: boolean;
  lockId?: string;
  holder?: string;
  expiresAt?: string;
}> {
  const creds = getActiveCloudCredentials();
  if (!creds.url || !creds.secret) {
    return { acquired: true };
  }

  const lockUrl = `${creds.url}/db/lock/acquire`;
  try {
    const res = await cloudFetch(creds.url, creds.secret, '/db/lock/acquire', {
      method: 'POST',
      body: JSON.stringify({
        owner: params?.owner || `gh-worker-${process.env.GITHUB_RUN_ID || process.pid}`,
        ttlMs: params?.ttlMs ?? 20 * 60 * 1000,
      }),
      timeoutMs: 10_000,
    });
    if (res.status === 404) {
      // Older Worker without /db/lock/* routes — allow execution smoothly
      return { acquired: true };
    }
    if (!res.ok) {
      return { acquired: true };
    }
    const data = (await res.json()) as {
      acquired?: boolean;
      lockId?: string;
      holder?: string;
      expiresAt?: string;
    };
    return {
      acquired: data.acquired !== false,
      lockId: data.lockId,
      holder: data.holder,
      expiresAt: data.expiresAt,
    };
  } catch (err) {
    console.warn(`[cloudDb] acquireCloudPollLock network error: ${formatNetworkError(err, lockUrl)}`);
    return { acquired: true };
  }
}

export async function releaseCloudPollLock(lockId?: string): Promise<void> {
  if (!lockId) return;
  const creds = getActiveCloudCredentials();
  if (!creds.url || !creds.secret) return;

  const releaseUrl = `${creds.url}/db/lock/release`;
  try {
    await cloudFetch(creds.url, creds.secret, '/db/lock/release', {
      method: 'POST',
      body: JSON.stringify({ lockId }),
      timeoutMs: 8_000,
    });
  } catch (err) {
    console.warn(`[cloudDb] releaseCloudPollLock network error: ${formatNetworkError(err, releaseUrl)}`);
  }
}
