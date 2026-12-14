import type {
  AppSettings,
  AudioFormat,
  CloudDbStatus,
  GenreOption,
  GitHubConfigStatus,
  GitHubWorkflowRun,
  MixcloudCookiesStatus,
  PublishedRecord,
  PublishJob,
  PublishMode,
  ScraperProxyStatus,
  TelegramConfigStatus,
  TrackItem,
  TracklistDetails,
  TracklistScrollCursor,
  TracklistSummary,
  YouTubeCookiesStatus,
} from '../shared/types.ts';

const CF_STORAGE_KEY = 'setcast-cf-config-v1';
const GH_STORAGE_KEY = 'setcast-gh-config-v1';

interface StoredCloudConfig {
  url: string;
  secret: string;
  lastSyncAt?: string;
  lastError?: string;
  d1Ready?: boolean;
}

interface StoredGitHubConfig {
  repo: string;
  branch: string;
  workflowFile: string;
  pat: string;
}

interface BootstrapPayload {
  settings: Partial<AppSettings> | null;
  autoPollState: {
    lastPollAt: string | null;
    lastPollResult: { scanned: number; enqueued: number } | null;
  } | null;
  youtubeCookies: {
    content?: string;
    lineCount?: number;
    updatedAt?: string;
  } | null;
  mixcloudCookies?: {
    content?: string;
    lineCount?: number;
    updatedAt?: string;
  } | null;
  telegramMeta?: {
    channelId?: string;
    botUsername?: string;
    channelTitle?: string;
    linkedChatId?: string;
  } | null;
  history: PublishedRecord[];
  jobs: PublishJob[];
}

const DEFAULT_SETTINGS: AppSettings = {
  audioFormat: 'mp3',
  publishMode: 'photo_then_audio',
  splitLongSets: false,
  autoPollEnabled: true,
  autoPollIntervalMinutes: 30,
  autoPublishGenres: [],
  includeGenresHashtags: true,
  includeSourceLink: true,
  customFooter: '',
  executionBackend: 'github',
};

let bootstrapCache: { fetchedAt: number; promise: Promise<BootstrapPayload> } | null = null;

function readStoredCloudConfig(): StoredCloudConfig | null {
  try {
    const raw = window.localStorage.getItem(CF_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredCloudConfig>;
    if (!parsed.url) return null;
    return {
      url: String(parsed.url).replace(/\/+$/, ''),
      secret: String(parsed.secret || ''),
      lastSyncAt: parsed.lastSyncAt,
      lastError: parsed.lastError,
      d1Ready: parsed.d1Ready,
    };
  } catch {
    return null;
  }
}

function writeStoredCloudConfig(cfg: StoredCloudConfig | null): void {
  try {
    if (!cfg) {
      window.localStorage.removeItem(CF_STORAGE_KEY);
    } else {
      window.localStorage.setItem(CF_STORAGE_KEY, JSON.stringify(cfg));
    }
  } catch {
    // ignore storage errors
  }
  bootstrapCache = null;
}

function readStoredGitHubConfig(): StoredGitHubConfig {
  try {
    const raw = window.localStorage.getItem(GH_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredGitHubConfig>;
      return {
        repo: String(parsed.repo || 'onsmot/setcast').trim(),
        branch: String(parsed.branch || 'main').trim(),
        workflowFile: String(parsed.workflowFile || 'setcast-worker.yml').trim(),
        pat: String(parsed.pat || '').trim(),
      };
    }
  } catch {
    // ignore
  }
  return {
    repo: 'onsmot/setcast',
    branch: 'main',
    workflowFile: 'setcast-worker.yml',
    pat: '',
  };
}

function writeStoredGitHubConfig(cfg: StoredGitHubConfig): void {
  try {
    window.localStorage.setItem(GH_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••';
  return `${secret.slice(0, 3)}••••••${secret.slice(-3)}`;
}

function normalizeCloudUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('Некорректный URL Cloudflare Worker (пример: https://setcast.onsmot.workers.dev).');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('URL Cloudflare Worker должен начинаться с https://.');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export interface ValidatedClientConfig {
  url: string;
  secret: string;
  gh: StoredGitHubConfig;
}

export function validateClientConfig(requirements?: {
  cloud?: boolean;
  github?: boolean;
  urlOverride?: string;
  secretOverride?: string;
}): ValidatedClientConfig {
  const requireCloud = requirements?.cloud !== false;
  const requireGithub = requirements?.github === true;

  const stored = readStoredCloudConfig();
  const rawUrl = (requirements?.urlOverride ?? stored?.url ?? '').trim();
  const secret = (requirements?.secretOverride ?? stored?.secret ?? '').trim();
  const url = rawUrl ? normalizeCloudUrl(rawUrl) : '';

  if (requireCloud) {
    if (!url) {
      throw new Error(
        'Не указан URL Cloudflare Worker. Откройте «Настройки бота» и подключите Worker + D1.',
      );
    }
    if (!secret) {
      throw new Error(
        'Не задан STATE_SECRET для Cloudflare Worker. Укажите ключ доступа во вкладке «Настройки бота».',
      );
    }
  }

  const gh = readStoredGitHubConfig();
  if (requireGithub) {
    const repo = normalizeGitHubRepoClient(gh.repo);
    if (!repo || !repo.includes('/')) {
      throw new Error(
        'Некорректный формат GitHub репозитория. Укажите owner/repo (например onsmot/setcast).',
      );
    }
    if (!gh.pat && (!url || !secret)) {
      throw new Error(
        'Нет способа запуска GitHub Actions: укажите GitHub PAT или подключите Cloudflare Worker с секретом GH_PAT.',
      );
    }
  }

  return { url, secret, gh };
}

function formatLocalProxyError(status: number, rawError?: string): string {
  if (status === 429) {
    return (
      rawError ||
      '1001Tracklists временно ограничил запросы (HTTP 429). Подождите 10–15 секунд или подключите прокси в «Настройках бота».'
    );
  }
  if (status === 503 || status === 502) {
    return (
      rawError ||
      `1001Tracklists вернул HTTP ${status} (защита/временная недоступность). Повторите попытку или проверьте прокси.`
    );
  }
  if (status >= 500) {
    return rawError || `Ошибка локального прокси 1001TL (HTTP ${status}).`;
  }
  return rawError || `Ошибка запроса (HTTP ${status}).`;
}

function formatCloudflareError(status: number, rawError?: string): string {
  if (status === 400 && rawError === 'Invalid settings key') {
    return 'В Cloudflare Worker всё ещё задеплоена старая версия кода (не знает ключ mixcloud_cookies). Скопируйте обновлённый файл cloudflare/worker.ts в Cloudflare Dashboard и нажмите Deploy.';
  }
  if (status === 401 || status === 403) {
    return rawError || 'Неверный STATE_SECRET для Cloudflare Worker (HTTP 401/403).';
  }
  if (status === 404) {
    return (
      rawError ||
      'Эндпоинт не найден в Cloudflare Worker (HTTP 404). Обновите код cloudflare/worker.ts и нажмите Deploy.'
    );
  }
  if (status === 409) {
    return rawError || 'Операция заблокирована параллельным процессом в D1 (HTTP 409).';
  }
  if (status >= 500) {
    return rawError || `Ошибка Cloudflare Worker / D1 (HTTP ${status}).`;
  }
  return rawError || `Cloudflare Worker HTTP ${status}`;
}

async function requestLocalJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers || {}),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Локальный прокси 1001TL недоступен: ${msg}`);
  }
  const text = await res.text();
  let data: (T & { error?: string }) | null = null;
  try {
    data = JSON.parse(text) as T & { error?: string };
  } catch {
    throw new Error(
      res.ok
        ? 'Сервер временно вернул некорректный ответ. Нажмите «Повторить загрузку».'
        : formatLocalProxyError(res.status),
    );
  }
  if (!res.ok) {
    throw new Error(formatLocalProxyError(res.status, data?.error));
  }
  return data;
}

async function workerFetch<T>(
  pathSuffix: string,
  init?: RequestInit & { urlOverride?: string; secretOverride?: string },
): Promise<T> {
  const { url: baseUrl, secret } = validateClientConfig({
    cloud: true,
    urlOverride: init?.urlOverride,
    secretOverride: init?.secretOverride,
  });

  let res: Response;
  try {
    res = await fetch(`${baseUrl}${pathSuffix}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Нет связи с Cloudflare Worker (${baseUrl}): ${msg}. Проверьте URL и CORS в cloudflare/worker.ts.`,
    );
  }

  const text = await res.text();
  let data: (T & { error?: string }) | null = null;
  try {
    data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
  } catch {
    throw new Error(`Cloudflare Worker вернул некорректный ответ (HTTP ${res.status}).`);
  }

  if (!res.ok) {
    throw new Error(formatCloudflareError(res.status, data?.error));
  }
  return data;
}

async function fetchBootstrapDirect(force = false): Promise<BootstrapPayload> {
  const stored = readStoredCloudConfig();
  if (!stored?.url || !stored?.secret) {
    return {
      settings: DEFAULT_SETTINGS,
      autoPollState: { lastPollAt: null, lastPollResult: null },
      youtubeCookies: null,
      mixcloudCookies: null,
      telegramMeta: null,
      history: [],
      jobs: [],
    };
  }

  if (!force && bootstrapCache && Date.now() - bootstrapCache.fetchedAt < 2500) {
    return bootstrapCache.promise;
  }

  const promise = workerFetch<BootstrapPayload>('/db/bootstrap', { method: 'GET' })
    .then((data) => {
      const cfg = readStoredCloudConfig();
      if (cfg) {
        try {
          window.localStorage.setItem(
            CF_STORAGE_KEY,
            JSON.stringify({
              ...cfg,
              d1Ready: true,
              lastSyncAt: new Date().toISOString(),
              lastError: undefined,
            }),
          );
        } catch {
          // ignore
        }
      }
      return data;
    })
    .catch((err) => {
      bootstrapCache = null;
      const msg = err instanceof Error ? err.message : String(err);
      const cfg = readStoredCloudConfig();
      if (cfg) {
        try {
          window.localStorage.setItem(
            CF_STORAGE_KEY,
            JSON.stringify({ ...cfg, lastError: msg }),
          );
        } catch {
          // ignore
        }
      }
      throw err;
    });

  bootstrapCache = { fetchedAt: Date.now(), promise };
  return promise;
}

function invalidateBootstrapCache(): void {
  bootstrapCache = null;
}

// ---------- 1001Tracklists Read-Only CORS Proxy Endpoints ----------

export function fetchGenres() {
  return requestLocalJson<{ genres: GenreOption[] }>('/api/genres');
}

export function fetchTracklists(params: { genre: string; onlyAudio: boolean }) {
  const qs = new URLSearchParams({
    genre: params.genre,
    onlyAudio: String(params.onlyAudio),
  });
  return requestLocalJson<{
    items: TracklistSummary[];
    cursor?: TracklistScrollCursor | null;
    hasMore?: boolean;
  }>(`/api/tracklists?${qs.toString()}`);
}

export function loadMoreTracklistsApi(params: {
  genre: string;
  onlyAudio: boolean;
  cursor: TracklistScrollCursor | null;
}) {
  return requestLocalJson<{
    newItems: TracklistSummary[];
    cursor: TracklistScrollCursor;
    hasMore: boolean;
  }>('/api/tracklists/load-more', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export function discoverMoreTracklistsApi(params: { genre: string; onlyAudio: boolean }) {
  return requestLocalJson<{ items: TracklistSummary[]; addedCount: number }>('/api/tracklists/discover', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export function inspectTracklist(url: string, summary?: TracklistSummary, forceRefresh = false) {
  return requestLocalJson<{ details: TracklistDetails }>('/api/tracklists/inspect', {
    method: 'POST',
    body: JSON.stringify({ url, summary, forceRefresh }),
  });
}

export function importTracklistHtml(html: string, url?: string) {
  return requestLocalJson<{ details: TracklistDetails }>('/api/tracklists/import-html', {
    method: 'POST',
    body: JSON.stringify({ html, url }),
  });
}

export function fetchScraperProxy() {
  return requestLocalJson<{ proxy: ScraperProxyStatus }>('/api/scraper/proxy');
}

export function saveScraperProxy(proxyUrl: string) {
  return requestLocalJson<{ proxy: ScraperProxyStatus; testedCount: number }>('/api/scraper/proxy', {
    method: 'POST',
    body: JSON.stringify({ proxyUrl }),
  });
}

// ---------- Direct Cloudflare D1 & GitHub Actions API Calls ----------

export async function fetchJobs(): Promise<{ jobs: PublishJob[] }> {
  const data = await fetchBootstrapDirect();
  return { jobs: Array.isArray(data.jobs) ? data.jobs : [] };
}

export async function fetchHistory(): Promise<{ history: PublishedRecord[] }> {
  const data = await fetchBootstrapDirect();
  return { history: Array.isArray(data.history) ? data.history : [] };
}

export async function fetchSettings(): Promise<{
  settings: AppSettings;
  autoPollStatus: {
    lastPollAt: string | null;
    lastPollResult: { scanned: number; enqueued: number } | null;
  };
}> {
  const data = await fetchBootstrapDirect();
  return {
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    autoPollStatus: {
      lastPollAt: data.autoPollState?.lastPollAt || null,
      lastPollResult: data.autoPollState?.lastPollResult || null,
    },
  };
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<{ settings: AppSettings }> {
  const current = (await fetchSettings()).settings;
  const updated: AppSettings = {
    ...current,
    ...patch,
    splitLongSets: false,
    autoPollIntervalMinutes: Math.max(
      5,
      Math.min(360, Number(patch.autoPollIntervalMinutes ?? current.autoPollIntervalMinutes) || 30),
    ),
  };
  await workerFetch('/db/settings', {
    method: 'PUT',
    body: JSON.stringify({ key: 'app_settings', value: updated }),
  });
  invalidateBootstrapCache();
  return { settings: updated };
}

export async function fetchYouTubeCookies(): Promise<{ cookies: YouTubeCookiesStatus }> {
  const data = await fetchBootstrapDirect();
  const c = data.youtubeCookies;
  return {
    cookies: {
      configured: Boolean(c?.content && (c.lineCount ?? 0) > 0),
      lineCount: c?.lineCount ?? 0,
      updatedAt: c?.updatedAt,
    },
  };
}

export async function saveYouTubeCookies(content: string): Promise<{ cookies: YouTubeCookiesStatus }> {
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    throw new Error('Вставьте содержимое cookies.txt или выберите файл.');
  }
  const cookieLines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      if (l.startsWith('#HttpOnly_')) {
        return l.split('\t').length >= 6;
      }
      if (l.startsWith('#')) return false;
      return l.split('\t').length >= 6;
    });

  if (cookieLines.length === 0) {
    throw new Error(
      'Не найден формат Netscape cookies.txt (строки с табуляцией). Используйте расширение «Get cookies.txt LOCALLY».',
    );
  }

  const parsedRows = cookieLines.map((line) => {
    const clean = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
    const cols = clean.split('\t');
    return {
      domain: (cols[0] || '').toLowerCase(),
      name: (cols[5] || '').trim(),
    };
  });

  const hasYouTubeDomain = parsedRows.some(
    (r) => r.domain.includes('youtube.com') || r.domain.includes('google.com'),
  );
  if (!hasYouTubeDomain) {
    throw new Error(
      'В файле cookies.txt нет ни одной cookie для youtube.com или google.com. Откройте youtube.com и экспортируйте cookies с него.',
    );
  }

  const AUTH_COOKIE_NAMES = new Set([
    'LOGIN_INFO',
    'SAPISID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID',
    'SID',
    'HSID',
    'SSID',
    '__Secure-1PSID',
    '__Secure-3PSID',
  ]);
  const hasAuthCookie = parsedRows.some((r) => AUTH_COOKIE_NAMES.has(r.name));
  if (!hasAuthCookie) {
    throw new Error(
      'В cookies.txt нет авторизованной сессии YouTube (отсутствуют LOGIN_INFO, SAPISID, SID, __Secure-1PSID). Вы не вошли в аккаунт YouTube при экспорте или расширение не сохранило HttpOnly cookies. Откройте YouTube в окне Инкогнито, войдите в аккаунт, перейдите на https://www.youtube.com/robots.txt, экспортируйте cookies.txt и сразу закройте окно Инкогнито.',
    );
  }

  const finalText = normalized.startsWith('#')
    ? `${normalized}\n`
    : `# Netscape HTTP Cookie File\n${normalized}\n`;
  const payload = {
    content: finalText,
    lineCount: cookieLines.length,
    updatedAt: new Date().toISOString(),
  };

  await workerFetch('/db/settings', {
    method: 'PUT',
    body: JSON.stringify({ key: 'youtube_cookies', value: payload }),
  });
  invalidateBootstrapCache();
  return {
    cookies: {
      configured: true,
      lineCount: payload.lineCount,
      updatedAt: payload.updatedAt,
    },
  };
}

export async function deleteYouTubeCookies(): Promise<{ cookies: YouTubeCookiesStatus }> {
  await workerFetch('/db/settings', {
    method: 'PUT',
    body: JSON.stringify({ key: 'youtube_cookies', value: null }),
  });
  invalidateBootstrapCache();
  return { cookies: { configured: false, lineCount: 0 } };
}

export async function fetchMixcloudCookies(): Promise<{ cookies: MixcloudCookiesStatus }> {
  const data = await fetchBootstrapDirect();
  const c = data.mixcloudCookies;
  return {
    cookies: {
      configured: Boolean(c?.content && (c.lineCount ?? 0) > 0),
      lineCount: c?.lineCount ?? 0,
      updatedAt: c?.updatedAt,
    },
  };
}

export async function saveMixcloudCookies(content: string): Promise<{ cookies: MixcloudCookiesStatus }> {
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    throw new Error('Вставьте содержимое cookies.txt для Mixcloud или выберите файл.');
  }
  const cookieLines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      if (l.startsWith('#HttpOnly_')) {
        return l.split('\t').length >= 6;
      }
      if (l.startsWith('#')) return false;
      return l.split('\t').length >= 6;
    });

  if (cookieLines.length === 0) {
    throw new Error(
      'Не найден формат Netscape cookies.txt (строки с табуляцией). Используйте расширение «Get cookies.txt LOCALLY».',
    );
  }

  const parsedRows = cookieLines.map((line) => {
    const clean = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
    const cols = clean.split('\t');
    return {
      domain: (cols[0] || '').toLowerCase(),
      name: (cols[5] || '').trim(),
    };
  });

  const hasMixcloudDomain = parsedRows.some((r) => r.domain.includes('mixcloud.com'));
  if (!hasMixcloudDomain) {
    throw new Error(
      'В файле cookies.txt нет ни одной cookie для mixcloud.com. Откройте mixcloud.com, войдите в аккаунт и экспортируйте cookies с него.',
    );
  }

  const finalText = normalized.startsWith('#')
    ? `${normalized}\n`
    : `# Netscape HTTP Cookie File\n${normalized}\n`;
  const payload = {
    content: finalText,
    lineCount: cookieLines.length,
    updatedAt: new Date().toISOString(),
  };

  await workerFetch('/db/settings', {
    method: 'PUT',
    body: JSON.stringify({ key: 'mixcloud_cookies', value: payload }),
  });
  invalidateBootstrapCache();
  return {
    cookies: {
      configured: true,
      lineCount: payload.lineCount,
      updatedAt: payload.updatedAt,
    },
  };
}

export async function deleteMixcloudCookies(): Promise<{ cookies: MixcloudCookiesStatus }> {
  await workerFetch('/db/settings', {
    method: 'PUT',
    body: JSON.stringify({ key: 'mixcloud_cookies', value: null }),
  });
  invalidateBootstrapCache();
  return { cookies: { configured: false, lineCount: 0 } };
}

export async function deleteJob(jobId: string): Promise<{ jobs: PublishJob[] }> {
  await workerFetch(`/db/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
  invalidateBootstrapCache();
  return fetchJobs();
}

export async function clearFinishedJobsApi(): Promise<{ jobs: PublishJob[] }> {
  await workerFetch('/db/jobs', { method: 'DELETE' });
  invalidateBootstrapCache();
  return fetchJobs();
}

export async function deleteHistoryRecord(
  tracklistId: string,
  deleteFromTelegram = false,
): Promise<{
  history: PublishedRecord[];
  jobs?: PublishJob[];
  deletedTelegramCount?: number;
  telegramWarning?: string;
}> {
  const res = await workerFetch<{
    ok: boolean;
    deletedTelegramCount?: number;
    telegramWarning?: string;
  }>('/telegram/delete-post', {
    method: 'POST',
    body: JSON.stringify({ tracklistId, deleteFromTelegram }),
  });
  invalidateBootstrapCache();
  const boot = await fetchBootstrapDirect(true);
  return {
    history: boot.history || [],
    jobs: boot.jobs || [],
    deletedTelegramCount: res.deletedTelegramCount,
    telegramWarning: res.telegramWarning,
  };
}

export async function clearHistoryApi(): Promise<{ history: PublishedRecord[]; jobs?: PublishJob[] }> {
  await Promise.all([
    workerFetch('/db/history', { method: 'DELETE' }),
    workerFetch('/db/jobs', { method: 'DELETE' }),
  ]);
  invalidateBootstrapCache();
  const boot = await fetchBootstrapDirect(true);
  return {
    history: boot.history || [],
    jobs: boot.jobs || [],
  };
}

function normalizeGitHubRepoClient(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

async function dispatchGitHubDirect(params: {
  mode: 'poll' | 'single';
  tracklistUrl?: string;
  format?: AudioFormat;
  publishMode?: PublishMode;
  customAudioUrl?: string;
  job?: PublishJob;
}): Promise<{ target: 'github' | 'cloudflare' }> {
  const { url: cfUrl, secret: cfSecret, gh } = validateClientConfig({
    cloud: false,
    github: true,
  });

  if (gh.pat && gh.repo.includes('/')) {
    const repo = normalizeGitHubRepoClient(gh.repo);
    const workflow = encodeURIComponent(gh.workflowFile || 'setcast-worker.yml');
    const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`;
    const inputs: Record<string, string> = {
      mode: params.mode,
    };
    if (params.tracklistUrl) inputs.tracklist_url = params.tracklistUrl;
    if (params.format) inputs.format = params.format;
    if (params.publishMode) inputs.publish_mode = params.publishMode;
    if (params.customAudioUrl) inputs.custom_audio_url = params.customAudioUrl;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gh.pat}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({
          ref: gh.branch || 'main',
          inputs,
        }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Ошибка сети при обращении к GitHub API: ${msg}`);
    }

    if (!res.ok && res.status !== 204) {
      const detail = await res.text().catch(() => '');
      throw new Error(`GitHub Actions API (HTTP ${res.status}): ${detail.slice(0, 240)}`);
    }

    if (params.job && cfUrl && cfSecret) {
      await workerFetch(`/db/jobs/${encodeURIComponent(params.job.id)}`, {
        method: 'PUT',
        body: JSON.stringify({ job: params.job }),
      }).catch(() => {});
      invalidateBootstrapCache();
    }

    return { target: 'github' };
  }

  await workerFetch('/actions/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      mode: params.mode,
      tracklist_url: params.tracklistUrl,
      format: params.format,
      publish_mode: params.publishMode,
      custom_audio_url: params.customAudioUrl,
      job: params.job,
    }),
  });
  invalidateBootstrapCache();
  return { target: 'cloudflare' };
}

function extractTracklistIdFromUrl(url: string): string {
  const m = url.match(/\/tracklist\/([a-z0-9]+)/i);
  return m?.[1] || `tl-${Date.now()}`;
}

export async function createJob(payload: {
  tracklistId?: string;
  tracklistUrl: string;
  title?: string;
  performer?: string;
  artworkUrl?: string;
  format: AudioFormat;
  publishMode: PublishMode;
  sendToTelegram: boolean;
  customAudioUrl?: string;
  customArtworkUrl?: string;
}): Promise<{ job: PublishJob; dispatchedVia: 'github' | 'cloudflare' | 'aistudio' }> {
  const currentSettings = (await fetchSettings()).settings;

  if (currentSettings.executionBackend === 'aistudio') {
    const localRes = await requestLocalJson<{ ok: boolean; job: PublishJob; executedVia: 'aistudio' }>(
      '/api/jobs',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    invalidateBootstrapCache();
    return { job: localRes.job, dispatchedVia: 'aistudio' };
  }

  const now = new Date().toISOString();
  const tracklistId = payload.tracklistId || extractTracklistIdFromUrl(payload.tracklistUrl);
  const job: PublishJob = {
    id: `gh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    tracklistId,
    tracklistUrl: payload.tracklistUrl,
    title: payload.title || payload.tracklistUrl,
    performer: payload.performer || '',
    artworkUrl: payload.artworkUrl || '',
    format: payload.format,
    publishMode: payload.publishMode,
    sendToTelegram: true,
    status: 'queued',
    progressText: 'Отправлено напрямую в GitHub Actions...',
    customAudioUrl: payload.customAudioUrl,
    customArtworkUrl: payload.customArtworkUrl,
    trackCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  const res = await dispatchGitHubDirect({
    mode: 'single',
    tracklistUrl: payload.tracklistUrl,
    format: payload.format,
    publishMode: payload.publishMode,
    customAudioUrl: payload.customAudioUrl,
    job,
  });

  return { job, dispatchedVia: res.target };
}

export async function triggerAutoPollNow(): Promise<{
  lastPollAt: string;
  lastPollResult: { scanned: number; enqueued: number };
  dispatchedVia: 'github' | 'cloudflare' | 'aistudio';
}> {
  const currentSettings = (await fetchSettings()).settings;

  if (currentSettings.executionBackend === 'aistudio') {
    const localRes = await requestLocalJson<{
      ok: boolean;
      scanned: number;
      enqueued: number;
      lastPollAt?: string;
      executedVia: 'aistudio';
    }>('/api/poll/run', { method: 'POST' });
    invalidateBootstrapCache();
    return {
      lastPollAt: localRes.lastPollAt || new Date().toISOString(),
      lastPollResult: { scanned: localRes.scanned, enqueued: localRes.enqueued },
      dispatchedVia: 'aistudio',
    };
  }

  const res = await dispatchGitHubDirect({ mode: 'poll' });
  return {
    lastPollAt: new Date().toISOString(),
    lastPollResult: { scanned: 0, enqueued: 0 },
    dispatchedVia: res.target,
  };
}

export async function fetchGitHubWorkflowRuns(): Promise<{
  runs: GitHubWorkflowRun[];
  repo: string;
  source: 'github' | 'cloudflare' | 'none';
}> {
  const gh = readStoredGitHubConfig();
  const cf = readStoredCloudConfig();

  if (gh.pat && gh.repo.includes('/')) {
    const repo = normalizeGitHubRepoClient(gh.repo);
    const workflow = encodeURIComponent(gh.workflowFile || 'setcast-worker.yml');
    const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=10`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${gh.pat}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      workflow_runs?: Array<{
        id: number;
        name?: string;
        status: string;
        conclusion: string | null;
        event: string;
        html_url: string;
        created_at: string;
        updated_at: string;
        display_title?: string;
      }>;
    };
    return {
      repo,
      source: 'github',
      runs: (json.workflow_runs || []).map((r) => ({
        id: r.id,
        name: r.display_title || r.name || gh.workflowFile,
        status: r.status,
        conclusion: r.conclusion,
        event: r.event,
        htmlUrl: r.html_url,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  }

  if (cf?.url && cf?.secret) {
    const res = await workerFetch<{
      repo: string;
      runs: GitHubWorkflowRun[];
    }>('/actions/runs', { method: 'GET' });
    return {
      repo: res.repo || gh.repo,
      source: 'cloudflare',
      runs: res.runs || [],
    };
  }

  return {
    repo: gh.repo,
    source: 'none',
    runs: [],
  };
}

function parseTracksTextClient(tracksText: string): TrackItem[] {
  const lines = tracksText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  return lines.map((line, idx) => {
    const cueMatch = line.match(/^[\[(]?(\d{1,3}:\d{2}(?::\d{2})?)[\])]?\s+(.+)$/);
    if (cueMatch) {
      const parts = cueMatch[1].split(':').map(Number);
      const cueSeconds =
        parts.length === 3
          ? parts[0] * 3600 + parts[1] * 60 + parts[2]
          : parts[0] * 60 + parts[1];
      return {
        position: String(idx + 1).padStart(2, '0'),
        cueSeconds: Number.isFinite(cueSeconds) ? cueSeconds : null,
        cueFormatted: cueMatch[1],
        title: cueMatch[2].trim(),
      };
    }
    const numMatch = line.match(/^(\d{1,3})[.)]\s+(.+)$/);
    if (numMatch) {
      return {
        position: numMatch[1],
        cueSeconds: null,
        cueFormatted: '',
        title: numMatch[2].trim(),
      };
    }
    return {
      position: String(idx + 1).padStart(2, '0'),
      cueSeconds: null,
      cueFormatted: '',
      title: line,
    };
  });
}

export async function updatePublishedTelegramPost(
  tracklistId: string,
  payload: {
    tracksText?: string;
    genres?: string;
    date?: string;
    customFooter?: string;
    includeGenresHashtags?: boolean;
    includeSourceLink?: boolean;
    updateHeader?: boolean;
    customArtworkUrl?: string;
    targetPlacement?: 'audio_caption' | 'messages';
    deleteOldComments?: boolean;
    overrideTargetInput?: string;
    overrideTargetKind?: 'tracklist_message' | 'audio_caption' | 'photo_caption';
  },
): Promise<{ record: PublishedRecord; history: PublishedRecord[]; deletedCommentCount?: number }> {
  const tracks =
    typeof payload.tracksText === 'string' && payload.tracksText.trim()
      ? parseTracksTextClient(payload.tracksText)
      : undefined;

  const res = await workerFetch<{
    record: PublishedRecord;
    deletedCommentCount?: number;
  }>('/telegram/update-post', {
    method: 'POST',
    body: JSON.stringify({
      tracklistId,
      tracks,
      genres: payload.genres,
      date: payload.date,
      customFooter: payload.customFooter,
      includeGenresHashtags: payload.includeGenresHashtags,
      includeSourceLink: payload.includeSourceLink,
      updateHeader: payload.updateHeader,
      customArtworkUrl: payload.customArtworkUrl,
      targetPlacement: payload.targetPlacement,
      deleteOldComments: payload.deleteOldComments,
      overrideTargetInput: payload.overrideTargetInput,
      overrideTargetKind: payload.overrideTargetKind,
    }),
  });

  invalidateBootstrapCache();
  const { history } = await fetchHistory();
  return {
    record: res.record,
    history,
    deletedCommentCount: res.deletedCommentCount,
  };
}

export async function extractTracklistToAudioCaption(tracklistId: string): Promise<{
  record: PublishedRecord;
  history: PublishedRecord[];
  deletedCommentCount?: number;
}> {
  const boot = await fetchBootstrapDirect();
  const record = (boot.history || []).find((h) => h.tracklistId === tracklistId);
  if (!record) {
    throw new Error('Запись не найдена в Cloudflare D1.');
  }

  let tracks = record.tracks || [];
  const hadTimecodes = tracks.some(
    (t) =>
      (t.cueSeconds !== null && t.cueSeconds > 0) ||
      (Boolean(t.cueFormatted) && t.cueFormatted !== '00:00' && t.cueFormatted !== '0:00'),
  );
  if (!hadTimecodes) {
    try {
      const fresh = await inspectTracklist(record.tracklistUrl, undefined, true);
      if (fresh.details.tracks.length > 0) {
        tracks = fresh.details.tracks;
      }
    } catch {
      // ignore refresh failure
    }
  }

  const appSettings = { ...DEFAULT_SETTINGS, ...(boot.settings || {}) };
  const res = await workerFetch<{
    record: PublishedRecord;
    deletedCommentCount?: number;
  }>('/telegram/update-post', {
    method: 'POST',
    body: JSON.stringify({
      tracklistId,
      tracks,
      genres: record.genres,
      date: record.date,
      customFooter: appSettings.customFooter,
      includeGenresHashtags: appSettings.includeGenresHashtags,
      includeSourceLink: appSettings.includeSourceLink,
      updateHeader: false,
      targetPlacement: 'audio_caption',
      deleteOldComments: true,
    }),
  });

  invalidateBootstrapCache();
  const { history } = await fetchHistory();
  return {
    record: res.record,
    history,
    deletedCommentCount: res.deletedCommentCount,
  };
}

// ---------- Direct Telegram Config on Cloudflare Worker ----------

export async function fetchTelegramConfig(): Promise<{ config: TelegramConfigStatus }> {
  const stored = readStoredCloudConfig();
  if (!stored?.url || !stored?.secret) {
    return {
      config: {
        configured: false,
        fromEnv: false,
        maskedToken: '',
        channelId: '',
      },
    };
  }
  return workerFetch<{ config: TelegramConfigStatus }>('/telegram/status', { method: 'GET' });
}

export async function saveAndVerifyTelegramConfig(payload: {
  channelId: string;
}): Promise<{
  config: TelegramConfigStatus;
  verified: { botUsername: string; channelTitle: string };
}> {
  return workerFetch('/telegram/verify', {
    method: 'POST',
    body: JSON.stringify({ channelId: payload.channelId }),
  });
}

// ---------- Direct Cloudflare Connection & GitHub Browser Config ----------

export interface CloudSyncResponse {
  cloud: CloudDbStatus;
  history: PublishedRecord[];
  settings: AppSettings;
  jobs: PublishJob[];
  autoPollStatus: {
    lastPollAt: string | null;
    lastPollResult: { scanned: number; enqueued: number } | null;
  };
  youtubeCookies?: YouTubeCookiesStatus;
  mixcloudCookies?: MixcloudCookiesStatus;
  telegramConfig?: TelegramConfigStatus;
  githubConfig?: GitHubConfigStatus;
}

export async function fetchCloudDbConfig(): Promise<{ cloud: CloudDbStatus }> {
  const stored = readStoredCloudConfig();
  if (!stored) {
    return {
      cloud: {
        configured: false,
        fromEnv: false,
        url: '',
        maskedSecret: '',
      },
    };
  }
  return {
    cloud: {
      configured: Boolean(stored.url && stored.secret),
      fromEnv: false,
      url: stored.url,
      maskedSecret: maskSecret(stored.secret),
      connected: Boolean(stored.url && stored.secret && !stored.lastError && stored.lastSyncAt),
      d1Ready: stored.d1Ready,
      lastSyncAt: stored.lastSyncAt,
      lastError: stored.lastError,
    },
  };
}

export async function connectCloudDb(payload: {
  url: string;
  secret?: string;
}): Promise<CloudSyncResponse> {
  const existing = readStoredCloudConfig();
  const cleanUrl = normalizeCloudUrl(payload.url || existing?.url || '');
  const cleanSecret = payload.secret?.trim() || existing?.secret || '';
  if (!cleanSecret) {
    throw new Error('Укажите STATE_SECRET вашего Cloudflare Worker.');
  }

  let healthRes: Response;
  try {
    healthRes = await fetch(`${cleanUrl}/health`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Не удалось достучаться до ${cleanUrl}/health: ${msg}`);
  }
  if (!healthRes.ok) {
    throw new Error(`Cloudflare Worker недоступен (HTTP ${healthRes.status}).`);
  }
  const health = (await healthRes.json().catch(() => ({}))) as {
    d1?: boolean;
    githubRepo?: string;
    githubBranch?: string;
    githubWorkflow?: string;
  };
  if (typeof health.d1 !== 'boolean') {
    throw new Error(
      'На Worker всё ещё старая версия кода без CORS и D1 API. Скопируйте обновлённый cloudflare/worker.ts и нажмите Deploy в Cloudflare.',
    );
  }
  if (health.d1 === false) {
    throw new Error(
      'К Worker не привязана база D1 (binding "DB"). Проверьте Settings → Bindings в Cloudflare.',
    );
  }

  // Test authenticated /db/bootstrap directly
  const boot = await workerFetch<BootstrapPayload>('/db/bootstrap', {
    method: 'GET',
    urlOverride: cleanUrl,
    secretOverride: cleanSecret,
  });

  const nowIso = new Date().toISOString();
  writeStoredCloudConfig({
    url: cleanUrl,
    secret: cleanSecret,
    d1Ready: true,
    lastSyncAt: nowIso,
    lastError: undefined,
  });

  void requestLocalJson('/api/config/cloud', {
    method: 'POST',
    body: JSON.stringify({ url: cleanUrl, secret: cleanSecret }),
  }).catch(() => {});

  if (health.githubRepo && health.githubRepo.includes('/')) {
    const gh = readStoredGitHubConfig();
    if (!gh.pat && gh.repo === 'onsmot/setcast') {
      writeStoredGitHubConfig({
        ...gh,
        repo: health.githubRepo,
        branch: health.githubBranch || gh.branch,
        workflowFile: health.githubWorkflow || gh.workflowFile,
      });
    }
  }

  const tgRes = await fetchTelegramConfig().catch(() => null);

  return {
    cloud: (await fetchCloudDbConfig()).cloud,
    history: boot.history || [],
    settings: { ...DEFAULT_SETTINGS, ...(boot.settings || {}) },
    jobs: boot.jobs || [],
    autoPollStatus: {
      lastPollAt: boot.autoPollState?.lastPollAt || null,
      lastPollResult: boot.autoPollState?.lastPollResult || null,
    },
    youtubeCookies: {
      configured: Boolean(boot.youtubeCookies?.content && (boot.youtubeCookies.lineCount ?? 0) > 0),
      lineCount: boot.youtubeCookies?.lineCount ?? 0,
      updatedAt: boot.youtubeCookies?.updatedAt,
    },
    mixcloudCookies: {
      configured: Boolean(boot.mixcloudCookies?.content && (boot.mixcloudCookies.lineCount ?? 0) > 0),
      lineCount: boot.mixcloudCookies?.lineCount ?? 0,
      updatedAt: boot.mixcloudCookies?.updatedAt,
    },
    telegramConfig: tgRes?.config,
    githubConfig: getGitHubConfigStatus(),
  };
}

export async function syncCloudDbNow(): Promise<CloudSyncResponse> {
  invalidateBootstrapCache();
  const stored = readStoredCloudConfig();
  if (stored?.url && stored?.secret) {
    void requestLocalJson('/api/config/cloud', {
      method: 'POST',
      body: JSON.stringify({ url: stored.url, secret: stored.secret }),
    }).catch(() => {});
  }
  const boot = await fetchBootstrapDirect(true);
  const tgRes = await fetchTelegramConfig().catch(() => null);
  return {
    cloud: (await fetchCloudDbConfig()).cloud,
    history: boot.history || [],
    settings: { ...DEFAULT_SETTINGS, ...(boot.settings || {}) },
    jobs: boot.jobs || [],
    autoPollStatus: {
      lastPollAt: boot.autoPollState?.lastPollAt || null,
      lastPollResult: boot.autoPollState?.lastPollResult || null,
    },
    youtubeCookies: {
      configured: Boolean(boot.youtubeCookies?.content && (boot.youtubeCookies.lineCount ?? 0) > 0),
      lineCount: boot.youtubeCookies?.lineCount ?? 0,
      updatedAt: boot.youtubeCookies?.updatedAt,
    },
    mixcloudCookies: {
      configured: Boolean(boot.mixcloudCookies?.content && (boot.mixcloudCookies.lineCount ?? 0) > 0),
      lineCount: boot.mixcloudCookies?.lineCount ?? 0,
      updatedAt: boot.mixcloudCookies?.updatedAt,
    },
    telegramConfig: tgRes?.config,
    githubConfig: getGitHubConfigStatus(),
  };
}

export async function disconnectCloudDbApi(): Promise<{ cloud: CloudDbStatus }> {
  writeStoredCloudConfig(null);
  return fetchCloudDbConfig();
}

export function getGitHubConfigStatus(): GitHubConfigStatus {
  const gh = readStoredGitHubConfig();
  const cf = readStoredCloudConfig();
  return {
    repo: gh.repo,
    branch: gh.branch,
    workflowFile: gh.workflowFile,
    hasPat: Boolean(gh.pat),
    maskedPat: maskSecret(gh.pat),
    viaWorkerConfigured: Boolean(cf?.url && cf?.secret),
  };
}

export async function saveGitHubConfig(payload: {
  repo: string;
  branch?: string;
  workflowFile?: string;
  pat?: string;
  clearPat?: boolean;
}): Promise<{ github: GitHubConfigStatus }> {
  const current = readStoredGitHubConfig();
  const repo = normalizeGitHubRepoClient(payload.repo || current.repo);
  if (!repo || !repo.includes('/')) {
    throw new Error('Укажите репозиторий в формате owner/repo, например onsmot/setcast.');
  }
  const next: StoredGitHubConfig = {
    repo,
    branch: (payload.branch || current.branch || 'main').trim(),
    workflowFile: (payload.workflowFile || current.workflowFile || 'setcast-worker.yml').trim(),
    pat: payload.clearPat ? '' : payload.pat !== undefined && payload.pat.trim() ? payload.pat.trim() : current.pat,
  };

  if (next.pat) {
    const res = await fetch(`https://api.github.com/repos/${repo}`, {
      headers: {
        Authorization: `Bearer ${next.pat}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      throw new Error(`Не удалось проверить доступ к GitHub репозиторию ${repo} (HTTP ${res.status}).`);
    }
  }

  writeStoredGitHubConfig(next);
  return { github: getGitHubConfigStatus() };
}

export interface ContourCheckResult {
  ok: boolean;
  configured: boolean;
  latencyMs: number | null;
  detail: string;
}

export interface ThreeContoursHealth {
  checkedAt: string;
  proxy: ContourCheckResult;
  cloudflare: ContourCheckResult & { d1?: boolean };
  telegram: ContourCheckResult;
}

export async function checkThreeContoursHealth(): Promise<ThreeContoursHealth> {
  const checkedAt = new Date().toISOString();
  const stored = readStoredCloudConfig();

  const probeProxy = async (): Promise<ContourCheckResult> => {
    const t0 = performance.now();
    try {
      const res = await fetch('/api/health', { signal: AbortSignal.timeout(6000) });
      const latencyMs = Math.round(performance.now() - t0);
      if (!res.ok) {
        return {
          ok: false,
          configured: true,
          latencyMs,
          detail: `Прокси вернул HTTP ${res.status}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        proxy?: string | null;
      };
      return {
        ok: Boolean(data.ok),
        configured: true,
        latencyMs,
        detail: data.proxy ? `Активен (${data.proxy})` : 'Активен (прямое подключение)',
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        latencyMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Нет ответа от /api/health',
      };
    }
  };

  const probeCloudflare = async (): Promise<ContourCheckResult & { d1?: boolean }> => {
    if (!stored?.url) {
      return {
        ok: false,
        configured: false,
        d1: false,
        latencyMs: null,
        detail: 'URL Cloudflare Worker не указан',
      };
    }
    const t0 = performance.now();
    try {
      const res = await fetch(`${stored.url}/health`, { signal: AbortSignal.timeout(7000) });
      const latencyMs = Math.round(performance.now() - t0);
      if (!res.ok) {
        return {
          ok: false,
          configured: true,
          d1: false,
          latencyMs,
          detail: `Worker HTTP ${res.status}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; d1?: boolean };
      const hasD1 = data.d1 === true;
      return {
        ok: Boolean(data.ok && hasD1),
        configured: true,
        d1: hasD1,
        latencyMs,
        detail: hasD1 ? 'Worker и база D1 активны' : 'База D1 (DB) не привязана к Worker',
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        d1: false,
        latencyMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Worker недоступен',
      };
    }
  };

  const probeTelegram = async (): Promise<ContourCheckResult> => {
    if (!stored?.url || !stored?.secret) {
      return {
        ok: false,
        configured: false,
        latencyMs: null,
        detail: 'Сначала подключите Worker и STATE_SECRET',
      };
    }
    const t0 = performance.now();
    try {
      const res = await fetch(`${stored.url}/telegram/status`, {
        headers: { Authorization: `Bearer ${stored.secret}` },
        signal: AbortSignal.timeout(7000),
      });
      const latencyMs = Math.round(performance.now() - t0);
      if (!res.ok) {
        return {
          ok: false,
          configured: true,
          latencyMs,
          detail: formatCloudflareError(res.status),
        };
      }
      const data = (await res.json().catch(() => ({}))) as { config?: TelegramConfigStatus };
      const cfg = data.config;
      if (!cfg?.configured || !cfg.channelId) {
        return {
          ok: false,
          configured: false,
          latencyMs,
          detail: 'Бот или Telegram-канал не настроены',
        };
      }
      const botLabel = cfg.botUsername ? `@${cfg.botUsername}` : 'Бот подключён';
      const commentsLabel = cfg.linkedChatId ? 'чат обсуждений найден' : 'без чата комментариев';
      return {
        ok: true,
        configured: true,
        latencyMs,
        detail: `${botLabel} · канал ${cfg.channelId} (${commentsLabel})`,
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        latencyMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Ошибка проверки Telegram',
      };
    }
  };

  const [proxy, cloudflare, telegram] = await Promise.all([
    probeProxy(),
    probeCloudflare(),
    probeTelegram(),
  ]);

  return { checkedAt, proxy, cloudflare, telegram };
}

export interface AiStudioBackendStatus {
  ok: boolean;
  mode: string;
  telegramConfigured: boolean;
  telegram: TelegramConfigStatus;
  cloudConfigured: boolean;
  cloud: CloudDbStatus;
}

export async function fetchAiStudioBackendStatus(): Promise<AiStudioBackendStatus> {
  return requestLocalJson<AiStudioBackendStatus>('/api/backend/status');
}

export async function saveAiStudioTelegram(params: {
  token?: string;
  channelId?: string;
}): Promise<{ ok: boolean; telegram: TelegramConfigStatus }> {
  return requestLocalJson<{ ok: boolean; telegram: TelegramConfigStatus }>('/api/backend/telegram', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

