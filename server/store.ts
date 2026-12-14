import fs from 'node:fs';
import path from 'node:path';
import type {
  AppSettings,
  MixcloudCookiesStatus,
  MtprotoConfigStatus,
  PublishedRecord,
  PublishJob,
  ScraperProxyStatus,
  TelegramConfigStatus,
  YouTubeCookiesStatus,
} from '../shared/types.ts';
import { initCloudDbBridge } from './cloudDb.ts';
import { setRuntimeScraperProxyUrl } from './proxyState.ts';
import {
  clearDbHistory,
  deleteDbHistoryRecord,
  getDbBotCredentials,
  getDbHistoryRecord,
  getDbMixcloudCookies,
  getDbMtprotoConfig,
  getDbSettings,
  getDbYouTubeCookies,
  hasDbHistoryRecord,
  loadDbHistory,
  loadDbJobs,
  removeDbTrackedRelease,
  saveDbBotCredentials,
  saveDbHistoryRecord,
  saveDbMixcloudCookies,
  saveDbMtprotoConfig,
  saveDbSettings,
  saveDbYouTubeCookies,
} from './db.ts';

const YOUTUBE_COOKIES_PATH = path.resolve(process.cwd(), 'data', 'youtube-cookies.txt');
const MIXCLOUD_COOKIES_PATH = path.resolve(process.cwd(), 'data', 'mixcloud-cookies.txt');

export { getScraperProxyStatus, getScraperProxyUrl, maskProxyUrl, setRuntimeScraperProxyUrl } from './proxyState.ts';

export const jobsMap = new Map<string, PublishJob>();
export const jobFilesMap = new Map<string, string[]>();

const ACTIVE_JOB_STATUSES = new Set(['queued', 'scraping', 'downloading', 'transcoding', 'uploading']);

export function replaceJobsMapFromDb(dbJobs: PublishJob[]): void {
  const localActive = new Map<string, PublishJob>();
  for (const [id, job] of jobsMap.entries()) {
    if (ACTIVE_JOB_STATUSES.has(job.status)) {
      localActive.set(id, job);
    }
  }
  jobsMap.clear();
  for (const job of [...dbJobs].reverse()) {
    if (localActive.has(job.id) && ACTIVE_JOB_STATUSES.has(job.status)) {
      jobsMap.set(job.id, localActive.get(job.id)!);
    } else {
      jobsMap.set(job.id, job);
    }
  }
  for (const [id, job] of localActive.entries()) {
    if (!jobsMap.has(id)) {
      jobsMap.set(id, job);
    }
  }
}

export function loadState(): void {
  initCloudDbBridge();
  const savedJobs = loadDbJobs(50);
  // Load in chronological order (oldest first) so Map insertion order matches
  for (const job of [...savedJobs].reverse()) {
    jobsMap.set(job.id, job);
  }
  // Sync YouTube & Mixcloud cookies files from SQLite on boot
  const storedCookies = getDbYouTubeCookies();
  if (storedCookies?.content) {
    try {
      fs.mkdirSync(path.dirname(YOUTUBE_COOKIES_PATH), { recursive: true });
      fs.writeFileSync(YOUTUBE_COOKIES_PATH, storedCookies.content, { mode: 0o600, encoding: 'utf8' });
    } catch {
      // ignore disk sync error
    }
  }
  const storedMixcloudCookies = getDbMixcloudCookies();
  if (storedMixcloudCookies?.content) {
    try {
      fs.mkdirSync(path.dirname(MIXCLOUD_COOKIES_PATH), { recursive: true });
      fs.writeFileSync(MIXCLOUD_COOKIES_PATH, storedMixcloudCookies.content, { mode: 0o600, encoding: 'utf8' });
    } catch {
      // ignore disk sync error
    }
  }

  // Sync scraper proxy from settings/env on load
  const currentSettings = getDbSettings();
  if ((currentSettings as any).scraperProxyUrl) {
    setRuntimeScraperProxyUrl((currentSettings as any).scraperProxyUrl);
  }
}

export function saveState(): void {
  // SQLite persists immediately on mutations
}

export function getSettings(): AppSettings {
  return getDbSettings();
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const current = getDbSettings();
  const updated: AppSettings = {
    ...current,
    ...patch,
    splitLongSets: false,
    autoPollIntervalMinutes: Math.max(
      5,
      Math.min(360, Number(patch.autoPollIntervalMinutes ?? current.autoPollIntervalMinutes) || 30),
    ),
  };
  saveDbSettings(updated);
  if ((patch as any).scraperProxyUrl !== undefined) {
    setRuntimeScraperProxyUrl(String((patch as any).scraperProxyUrl || ''));
  }
  return updated;
}

export function getHistory(): PublishedRecord[] {
  return loadDbHistory();
}

export function getPublishedRecord(tracklistId: string): PublishedRecord | undefined {
  return getDbHistoryRecord(tracklistId);
}

export function addPublishedRecord(record: PublishedRecord): void {
  saveDbHistoryRecord(record);
}

export function updatePublishedRecord(
  tracklistId: string,
  patch: Partial<PublishedRecord>,
): PublishedRecord | undefined {
  const record = getPublishedRecord(tracklistId);
  if (!record) return undefined;
  const updated: PublishedRecord = {
    ...record,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  saveDbHistoryRecord(updated);
  return updated;
}

export function deletePublishedRecord(tracklistId: string): boolean {
  removeDbTrackedRelease(tracklistId);
  return deleteDbHistoryRecord(tracklistId);
}

export function clearHistory(): void {
  clearDbHistory();
}

export function isTracklistPublished(tracklistId: string): boolean {
  return hasDbHistoryRecord(tracklistId);
}

export function getTelegramCredentials(): { token: string; channelId: string } {
  const creds = getDbBotCredentials();
  return {
    token: creds.token || process.env.TELEGRAM_BOT_TOKEN?.trim() || '',
    channelId: creds.channelId || process.env.TELEGRAM_CHANNEL_ID?.trim() || '',
  };
}

export function setRuntimeTelegramCredentials(params: {
  token?: string;
  channelId?: string;
  botUsername?: string;
  channelTitle?: string;
  linkedChatId?: string;
  connectionError?: string;
}): void {
  saveDbBotCredentials(params);
}

export function maskToken(token: string): string {
  if (!token) return '';
  if (token.length <= 12) return '••••••';
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

export function getTelegramConfigStatus(): TelegramConfigStatus {
  const envToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
  const envChannel = process.env.TELEGRAM_CHANNEL_ID?.trim() || '';
  const creds = getDbBotCredentials();
  const { token, channelId } = getTelegramCredentials();
  return {
    configured: Boolean(token && channelId),
    fromEnv: Boolean(envToken && envChannel),
    maskedToken: maskToken(token),
    channelId,
    botUsername: creds.botUsername,
    channelTitle: creds.channelTitle,
    linkedChatId: creds.linkedChatId,
    connectionError: creds.connectionError,
  };
}

export interface MtprotoCredentials {
  apiId: number;
  apiHash: string;
  sessionString: string;
  botUsername?: string;
  connectionError?: string;
}

export function getMtprotoCredentials(): MtprotoCredentials {
  const dbCfg = getDbMtprotoConfig();
  const envApiId = Number.parseInt(process.env.TELEGRAM_API_ID?.trim() || '', 10) || 0;
  const envApiHash = process.env.TELEGRAM_API_HASH?.trim() || '';
  const envSession = process.env.TELEGRAM_MTPROTO_SESSION?.trim() || '';

  const apiId = dbCfg?.apiId || envApiId;
  const apiHash = dbCfg?.apiHash || envApiHash;
  const sessionString = dbCfg?.sessionString || envSession;

  return {
    apiId,
    apiHash,
    sessionString,
    botUsername: dbCfg?.botUsername,
    connectionError: dbCfg?.connectionError,
  };
}

export function isMtprotoConfigured(): boolean {
  const creds = getMtprotoCredentials();
  return creds.apiId > 0 && Boolean(creds.apiHash);
}

export function setMtprotoConfig(params: {
  apiId: number;
  apiHash: string;
  sessionString: string;
  botUsername?: string;
  connectionError?: string;
}): void {
  saveDbMtprotoConfig({
    apiId: params.apiId,
    apiHash: params.apiHash,
    sessionString: params.sessionString,
    botUsername: params.botUsername,
    connectionError: params.connectionError,
  });
}

export function updateMtprotoSession(sessionString: string): void {
  if (!sessionString) return;
  const current = getMtprotoCredentials();
  if (!current.apiId || !current.apiHash) return;
  saveDbMtprotoConfig({
    apiId: current.apiId,
    apiHash: current.apiHash,
    sessionString,
    botUsername: current.botUsername,
    connectionError: current.connectionError,
  });
}

export function clearMtprotoConfig(): void {
  saveDbMtprotoConfig(null);
}

function maskApiId(apiId: number): string {
  if (!apiId || apiId <= 0) return '';
  const str = String(apiId);
  if (str.length <= 4) return '••••';
  return `${str.slice(0, 2)}••••${str.slice(-2)}`;
}

export function getMtprotoConfigStatus(): MtprotoConfigStatus {
  const envApiId = Number.parseInt(process.env.TELEGRAM_API_ID?.trim() || '', 10) || 0;
  const envApiHash = process.env.TELEGRAM_API_HASH?.trim() || '';
  const dbCfg = getDbMtprotoConfig();
  const creds = getMtprotoCredentials();
  return {
    configured: creds.apiId > 0 && Boolean(creds.apiHash),
    fromEnv: Boolean(envApiId > 0 && envApiHash && !dbCfg),
    maskedApiId: maskApiId(creds.apiId),
    maskedApiHash: maskToken(creds.apiHash),
    hasSession: Boolean(creds.sessionString),
    botUsername: creds.botUsername,
    connectionError: creds.connectionError,
  };
}


function getEffectiveYouTubeCookies(): { content: string; lineCount: number; updatedAt?: string } | null {
  const stored = getDbYouTubeCookies();
  if (stored?.content) {
    return stored;
  }
  const envRaw = process.env.YOUTUBE_COOKIES?.trim();
  if (!envRaw) return null;
  const normalized = envRaw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = normalized.split('\n').filter((l) => {
    const t = l.trim();
    if (!t) return false;
    if (t.startsWith('#HttpOnly_')) return t.split('\t').length >= 6;
    return !t.startsWith('#') && t.includes('\t');
  });
  const finalText = normalized.startsWith('#') ? `${normalized}\n` : `# Netscape HTTP Cookie File\n${normalized}\n`;
  return {
    content: finalText,
    lineCount: lines.length || normalized.split('\n').length,
  };
}

export function getYouTubeCookiesPath(): string | undefined {
  const effective = getEffectiveYouTubeCookies();
  if (!effective?.content) return undefined;
  try {
    const currentOnDisk = fs.existsSync(YOUTUBE_COOKIES_PATH)
      ? fs.readFileSync(YOUTUBE_COOKIES_PATH, 'utf8')
      : null;
    if (currentOnDisk !== effective.content) {
      fs.mkdirSync(path.dirname(YOUTUBE_COOKIES_PATH), { recursive: true });
      fs.writeFileSync(YOUTUBE_COOKIES_PATH, effective.content, { mode: 0o600, encoding: 'utf8' });
    }
    return YOUTUBE_COOKIES_PATH;
  } catch {
    return undefined;
  }
}

export function getYouTubeCookiesStatus(): YouTubeCookiesStatus {
  const effective = getEffectiveYouTubeCookies();
  if (!effective?.content) {
    return { configured: false, lineCount: 0 };
  }
  return {
    configured: true,
    lineCount: effective.lineCount,
    updatedAt: effective.updatedAt || undefined,
  };
}

export function setYouTubeCookies(rawContent: string): YouTubeCookiesStatus {
  const normalized = rawContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    return clearYouTubeCookies();
  }
  if (Buffer.byteLength(normalized, 'utf8') > 512 * 1024) {
    throw new Error('Файл cookies.txt слишком большой (максимум 512 КБ).');
  }

  const lines = normalized.split('\n');
  const cookieRows = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('#HttpOnly_')) {
      return trimmed.split('\t').length >= 6;
    }
    if (trimmed.startsWith('#')) return false;
    return trimmed.split('\t').length >= 6;
  });

  if (cookieRows.length === 0) {
    throw new Error(
      'Некорректный формат cookies.txt. Экспортируйте файл в формате Netscape (например, через расширение «Get cookies.txt LOCALLY») со страницы youtube.com.',
    );
  }

  const finalText = normalized.startsWith('#')
    ? `${normalized}\n`
    : `# Netscape HTTP Cookie File\n${normalized}\n`;
  const updatedAt = new Date().toISOString();

  fs.mkdirSync(path.dirname(YOUTUBE_COOKIES_PATH), { recursive: true });
  fs.writeFileSync(YOUTUBE_COOKIES_PATH, finalText, { mode: 0o600, encoding: 'utf8' });
  saveDbYouTubeCookies({
    content: finalText,
    lineCount: cookieRows.length,
    updatedAt,
  });

  return {
    configured: true,
    lineCount: cookieRows.length,
    updatedAt,
  };
}

export function clearYouTubeCookies(): YouTubeCookiesStatus {
  saveDbYouTubeCookies(null);
  try {
    if (fs.existsSync(YOUTUBE_COOKIES_PATH)) {
      fs.unlinkSync(YOUTUBE_COOKIES_PATH);
    }
  } catch {
    // ignore
  }
  return { configured: false, lineCount: 0 };
}

function getEffectiveMixcloudCookies(): { content: string; lineCount: number; updatedAt?: string } | null {
  const stored = getDbMixcloudCookies();
  if (stored?.content) {
    return stored;
  }
  const envRaw = process.env.MIXCLOUD_COOKIES?.trim();
  if (!envRaw) return null;
  const normalized = envRaw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = normalized.split('\n').filter((l) => {
    const t = l.trim();
    if (!t) return false;
    if (t.startsWith('#HttpOnly_')) return t.split('\t').length >= 6;
    return !t.startsWith('#') && t.includes('\t');
  });
  const finalText = normalized.startsWith('#') ? `${normalized}\n` : `# Netscape HTTP Cookie File\n${normalized}\n`;
  return {
    content: finalText,
    lineCount: lines.length || normalized.split('\n').length,
  };
}

export function getMixcloudCookiesPath(): string | undefined {
  const effective = getEffectiveMixcloudCookies();
  if (!effective?.content) return undefined;
  try {
    const currentOnDisk = fs.existsSync(MIXCLOUD_COOKIES_PATH)
      ? fs.readFileSync(MIXCLOUD_COOKIES_PATH, 'utf8')
      : null;
    if (currentOnDisk !== effective.content) {
      fs.mkdirSync(path.dirname(MIXCLOUD_COOKIES_PATH), { recursive: true });
      fs.writeFileSync(MIXCLOUD_COOKIES_PATH, effective.content, { mode: 0o600, encoding: 'utf8' });
    }
    return MIXCLOUD_COOKIES_PATH;
  } catch {
    return undefined;
  }
}

export function getMixcloudCookiesStatus(): MixcloudCookiesStatus {
  const effective = getEffectiveMixcloudCookies();
  if (!effective?.content) {
    return { configured: false, lineCount: 0 };
  }
  return {
    configured: true,
    lineCount: effective.lineCount,
    updatedAt: effective.updatedAt || undefined,
  };
}

export function setMixcloudCookies(rawContent: string): MixcloudCookiesStatus {
  const normalized = rawContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    return clearMixcloudCookies();
  }
  if (Buffer.byteLength(normalized, 'utf8') > 512 * 1024) {
    throw new Error('Файл cookies.txt слишком большой (максимум 512 КБ).');
  }

  const lines = normalized.split('\n');
  const cookieRows = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('#HttpOnly_')) {
      return trimmed.split('\t').length >= 6;
    }
    if (trimmed.startsWith('#')) return false;
    return trimmed.split('\t').length >= 6;
  });

  if (cookieRows.length === 0) {
    throw new Error(
      'Некорректный формат cookies.txt. Экспортируйте файл в формате Netscape (через «Get cookies.txt LOCALLY») со страницы mixcloud.com.',
    );
  }

  const finalText = normalized.startsWith('#')
    ? `${normalized}\n`
    : `# Netscape HTTP Cookie File\n${normalized}\n`;
  const updatedAt = new Date().toISOString();

  fs.mkdirSync(path.dirname(MIXCLOUD_COOKIES_PATH), { recursive: true });
  fs.writeFileSync(MIXCLOUD_COOKIES_PATH, finalText, { mode: 0o600, encoding: 'utf8' });
  saveDbMixcloudCookies({
    content: finalText,
    lineCount: cookieRows.length,
    updatedAt,
  });

  return {
    configured: true,
    lineCount: cookieRows.length,
    updatedAt,
  };
}

export function clearMixcloudCookies(): MixcloudCookiesStatus {
  saveDbMixcloudCookies(null);
  try {
    if (fs.existsSync(MIXCLOUD_COOKIES_PATH)) {
      fs.unlinkSync(MIXCLOUD_COOKIES_PATH);
    }
  } catch {
    // ignore
  }
  return { configured: false, lineCount: 0 };
}
