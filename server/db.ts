import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings, PublishedRecord, PublishJob, TelegramTracklistTarget } from '../shared/types.ts';

export interface SeenTracklistRow {
  tracklistId: string;
  url: string;
  title: string;
  isExclusive: number;
  status: string;
  attempts: number;
  lastError: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface CloudMutationHooks {
  onSaveSettings?: (key: 'app_settings' | 'autopoll_state' | 'youtube_cookies' | 'mixcloud_cookies', value: unknown) => void;
  onSaveHistory?: (record: PublishedRecord) => void;
  onDeleteHistory?: (tracklistId: string) => void;
  onClearHistory?: () => void;
  onSaveJob?: (job: PublishJob) => void;
  onDeleteJob?: (jobId: string) => void;
  onClearFinishedJobs?: (tracklistId?: string) => void;
  onMarkSeen?: (params: {
    tracklistId: string;
    url: string;
    title: string;
    isExclusive?: boolean;
    status: 'queued' | 'published' | 'failed';
    lastError?: string;
  }) => void;
  onSaveTracked?: (release: TrackedRelease) => void;
  onRemoveTracked?: (tracklistId: string) => void;
}

let cloudHooks: CloudMutationHooks | null = null;
let suppressCloudHooks = false;

export function registerCloudMutationHooks(hooks: CloudMutationHooks | null): void {
  cloudHooks = hooks;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_FILE = path.resolve(DATA_DIR, 'setcast.db');
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');

// Initialize tables
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS history (
    tracklist_id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    published_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tracked_releases (
    tracklist_id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    tracklist_id TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_tracklist_id ON jobs(tracklist_id);

  CREATE TABLE IF NOT EXISTS seen_tracklists (
    tracklist_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    is_exclusive INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    last_error TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
`);

// Clean up any ghost history records that were never actually sent to Telegram (telegramMessageId = 0 / missing),
// and backfill seen_tracklists only from genuinely published records.
try {
  const existingHistory = db.prepare('SELECT tracklist_id, data, published_at FROM history').all() as Array<{
    tracklist_id: string;
    data: string;
    published_at: string;
  }>;
  const insertSeen = db.prepare(`
    INSERT OR IGNORE INTO seen_tracklists (tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, 0, 'published', 1, NULL, ?, ?)
  `);
  const delHistory = db.prepare('DELETE FROM history WHERE tracklist_id = ?');
  const delTracked = db.prepare('DELETE FROM tracked_releases WHERE tracklist_id = ?');
  const delSeen = db.prepare('DELETE FROM seen_tracklists WHERE tracklist_id = ?');

  for (const row of existingHistory) {
    try {
      const parsed = JSON.parse(row.data) as Partial<PublishedRecord>;
      const hasTgMessage = Boolean(
        (parsed.telegramMessageId && parsed.telegramMessageId > 0) ||
          (parsed.telegramPhotoMessageId && parsed.telegramPhotoMessageId > 0) ||
          (parsed.telegramAudioMessageId && parsed.telegramAudioMessageId > 0),
      );
      if (!hasTgMessage) {
        delHistory.run(row.tracklist_id);
        delTracked.run(row.tracklist_id);
        delSeen.run(row.tracklist_id);
        continue;
      }
      insertSeen.run(
        row.tracklist_id,
        parsed.tracklistUrl || '',
        parsed.title || row.tracklist_id,
        row.published_at || new Date().toISOString(),
        row.published_at || new Date().toISOString(),
      );
    } catch {
      // ignore malformed row
    }
  }
} catch {
  // ignore backfill errors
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

export function getDbSettings(): AppSettings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'app_settings'").get() as { value: string } | undefined;
  if (!row) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(row.value) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      autoPollEnabled: parsed.autoPollEnabled ?? true,
      splitLongSets: false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveDbSettings(settings: AppSettings): void {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app_settings', ?)").run(
    JSON.stringify(settings),
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onSaveSettings?.('app_settings', settings);
  }
}

export interface AutoPollState {
  lastPollAt: string | null;
  lastPollResult: { scanned: number; enqueued: number } | null;
}

export function getDbAutoPollState(): AutoPollState {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'autopoll_state'").get() as { value: string } | undefined;
  if (!row) return { lastPollAt: null, lastPollResult: null };
  try {
    const parsed = JSON.parse(row.value) as Partial<AutoPollState>;
    return {
      lastPollAt: parsed.lastPollAt || null,
      lastPollResult: parsed.lastPollResult || null,
    };
  } catch {
    return { lastPollAt: null, lastPollResult: null };
  }
}

export function saveDbAutoPollState(state: AutoPollState): void {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('autopoll_state', ?)").run(
    JSON.stringify(state),
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onSaveSettings?.('autopoll_state', state);
  }
}

export function getDbBotCredentials(): {
  token: string;
  channelId: string;
  botUsername?: string;
  channelTitle?: string;
  linkedChatId?: string;
  connectionError?: string;
} {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'bot_credentials'").get() as { value: string } | undefined;
  if (!row) {
    return {
      token: process.env.TELEGRAM_BOT_TOKEN?.trim() || '',
      channelId: process.env.TELEGRAM_CHANNEL_ID?.trim() || '',
    };
  }
  try {
    return JSON.parse(row.value);
  } catch {
    return {
      token: process.env.TELEGRAM_BOT_TOKEN?.trim() || '',
      channelId: process.env.TELEGRAM_CHANNEL_ID?.trim() || '',
    };
  }
}

export function saveDbBotCredentials(creds: {
  token?: string;
  channelId?: string;
  botUsername?: string;
  channelTitle?: string;
  linkedChatId?: string;
  connectionError?: string;
}): void {
  const current = getDbBotCredentials();
  const merged = { ...current, ...creds };
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('bot_credentials', ?)").run(
    JSON.stringify(merged),
  );
}

export interface MtprotoStoredConfig {
  apiId: number;
  apiHash: string;
  sessionString: string;
  botUsername?: string;
  connectionError?: string;
}

export function getDbMtprotoConfig(): MtprotoStoredConfig | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'mtproto_config'").get() as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<MtprotoStoredConfig>;
    if (!parsed.apiId || !parsed.apiHash) return null;
    return {
      apiId: Number(parsed.apiId) || 0,
      apiHash: String(parsed.apiHash),
      sessionString: typeof parsed.sessionString === 'string' ? parsed.sessionString : '',
      botUsername: typeof parsed.botUsername === 'string' ? parsed.botUsername : undefined,
      connectionError: typeof parsed.connectionError === 'string' ? parsed.connectionError : undefined,
    };
  } catch {
    return null;
  }
}

export function saveDbMtprotoConfig(config: MtprotoStoredConfig | null): void {
  if (!config || !config.apiId || !config.apiHash) {
    db.prepare("DELETE FROM settings WHERE key = 'mtproto_config'").run();
    return;
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mtproto_config', ?)").run(
    JSON.stringify(config),
  );
}

export interface StoredYouTubeCookies {
  content: string;
  lineCount: number;
  updatedAt: string;
}

export function getDbYouTubeCookies(): StoredYouTubeCookies | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'youtube_cookies'").get() as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredYouTubeCookies>;
    if (!parsed.content) return null;
    return {
      content: parsed.content,
      lineCount: Number(parsed.lineCount) || 0,
      updatedAt: parsed.updatedAt || '',
    };
  } catch {
    return null;
  }
}

export function saveDbYouTubeCookies(cookies: StoredYouTubeCookies | null): void {
  if (!cookies || !cookies.content) {
    db.prepare("DELETE FROM settings WHERE key = 'youtube_cookies'").run();
    if (!suppressCloudHooks) {
      cloudHooks?.onSaveSettings?.('youtube_cookies', null);
    }
    return;
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('youtube_cookies', ?)").run(
    JSON.stringify(cookies),
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onSaveSettings?.('youtube_cookies', cookies);
  }
}

export function getDbMixcloudCookies(): StoredYouTubeCookies | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'mixcloud_cookies'").get() as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredYouTubeCookies>;
    if (!parsed.content) return null;
    return {
      content: parsed.content,
      lineCount: Number(parsed.lineCount) || 0,
      updatedAt: parsed.updatedAt || '',
    };
  } catch {
    return null;
  }
}

export function saveDbMixcloudCookies(cookies: StoredYouTubeCookies | null): void {
  if (!cookies || !cookies.content) {
    db.prepare("DELETE FROM settings WHERE key = 'mixcloud_cookies'").run();
    if (!suppressCloudHooks) {
      cloudHooks?.onSaveSettings?.('mixcloud_cookies', null);
    }
    return;
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mixcloud_cookies', ?)").run(
    JSON.stringify(cookies),
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onSaveSettings?.('mixcloud_cookies', cookies);
  }
}

export interface CloudSyncStoredConfig {
  url: string;
  secret: string;
  lastSyncAt?: string;
  lastError?: string;
}

export function getDbCloudConfig(): CloudSyncStoredConfig | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'cf_sync_config'").get() as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<CloudSyncStoredConfig>;
    if (!parsed.url || !parsed.secret) return null;
    return {
      url: String(parsed.url).trim(),
      secret: String(parsed.secret).trim(),
      lastSyncAt: typeof parsed.lastSyncAt === 'string' ? parsed.lastSyncAt : undefined,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
    };
  } catch {
    return null;
  }
}

export function saveDbCloudConfig(config: CloudSyncStoredConfig | null): void {
  if (!config || !config.url || !config.secret) {
    db.prepare("DELETE FROM settings WHERE key = 'cf_sync_config'").run();
    return;
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cf_sync_config', ?)").run(
    JSON.stringify(config),
  );
}

export function loadDbHistory(): PublishedRecord[] {
  const rows = db.prepare('SELECT data FROM history ORDER BY published_at DESC').all() as Array<{ data: string }>;
  const records: PublishedRecord[] = [];
  for (const row of rows) {
    try {
      records.push(JSON.parse(row.data));
    } catch {
      // ignore
    }
  }
  return records;
}

export function getDbHistoryRecord(tracklistId: string): PublishedRecord | undefined {
  if (!tracklistId) return undefined;
  const row = db.prepare('SELECT data FROM history WHERE tracklist_id = ? LIMIT 1').get(tracklistId) as
    | { data: string }
    | undefined;
  if (row) {
    try {
      return JSON.parse(row.data) as PublishedRecord;
    } catch {
      return undefined;
    }
  }
  // Fallback in case lookup was by job id
  const rows = db.prepare('SELECT data FROM history').all() as Array<{ data: string }>;
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.data) as PublishedRecord;
      if (parsed.id === tracklistId || parsed.tracklistId === tracklistId) {
        return parsed;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

export function hasDbHistoryRecord(tracklistId: string): boolean {
  if (!tracklistId) return false;
  const row = db.prepare('SELECT 1 FROM history WHERE tracklist_id = ? LIMIT 1').get(tracklistId);
  return Boolean(row);
}

export function saveDbHistoryRecord(record: PublishedRecord): void {
  db.prepare('INSERT OR REPLACE INTO history (tracklist_id, data, published_at) VALUES (?, ?, ?)').run(
    record.tracklistId,
    JSON.stringify(record),
    record.publishedAt || new Date().toISOString(),
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onSaveHistory?.(record);
  }
}

export function deleteDbHistoryRecord(tracklistId: string): boolean {
  const res = db.prepare('DELETE FROM history WHERE tracklist_id = ?').run(tracklistId);
  if (!suppressCloudHooks) {
    cloudHooks?.onDeleteHistory?.(tracklistId);
  }
  return res.changes > 0;
}

export function clearDbHistory(): void {
  db.prepare('DELETE FROM history').run();
  if (!suppressCloudHooks) {
    cloudHooks?.onClearHistory?.();
  }
}

export function loadDbJobs(limit = 50): PublishJob[] {
  const rows = db
    .prepare('SELECT data FROM jobs ORDER BY created_at DESC LIMIT ?')
    .all(limit) as Array<{ data: string }>;
  const jobs: PublishJob[] = [];
  for (const row of rows) {
    try {
      jobs.push(JSON.parse(row.data) as PublishJob);
    } catch {
      // ignore
    }
  }
  return jobs;
}

export function saveDbJob(job: PublishJob): void {
  db.prepare(
    'INSERT OR REPLACE INTO jobs (id, tracklist_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(job.id, job.tracklistId, job.status, JSON.stringify(job), job.createdAt, job.updatedAt);

  // Trim old finished jobs above 60 to keep DB compact
  db.prepare(`
    DELETE FROM jobs
    WHERE id IN (
      SELECT id FROM jobs
      WHERE status IN ('completed', 'failed')
      ORDER BY created_at DESC
      LIMIT -1 OFFSET 60
    )
  `).run();

  if (!suppressCloudHooks) {
    cloudHooks?.onSaveJob?.(job);
  }
}

export function deleteDbJob(jobId: string): void {
  db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
  if (!suppressCloudHooks) {
    cloudHooks?.onDeleteJob?.(jobId);
  }
}

export function clearFinishedDbJobs(): void {
  db.prepare("DELETE FROM jobs WHERE status IN ('completed', 'failed')").run();
  if (!suppressCloudHooks) {
    cloudHooks?.onClearFinishedJobs?.();
  }
}

export function clearFinishedDbJobsByTracklistId(tracklistId: string): void {
  if (!tracklistId) return;
  db.prepare("DELETE FROM jobs WHERE (tracklist_id = ? OR id = ?) AND status IN ('completed', 'failed')").run(
    tracklistId,
    tracklistId,
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onClearFinishedJobs?.(tracklistId);
  }
}

export function isTracklistSeenOrHandled(tracklistId: string): boolean {
  if (!tracklistId) return false;
  if (hasDbHistoryRecord(tracklistId)) return true;
  const seenRow = db
    .prepare("SELECT 1 FROM seen_tracklists WHERE tracklist_id = ? AND status = 'published' LIMIT 1")
    .get(tracklistId);
  if (seenRow) return true;
  const jobRow = db
    .prepare("SELECT 1 FROM jobs WHERE tracklist_id = ? AND status != 'failed' LIMIT 1")
    .get(tracklistId);
  return Boolean(jobRow);
}

export function markTracklistSeen(params: {
  tracklistId: string;
  url: string;
  title: string;
  isExclusive?: boolean;
  status: 'queued' | 'published' | 'failed';
  lastError?: string;
}): void {
  if (!params.tracklistId) return;
  const now = new Date().toISOString();
  const existing = db
    .prepare('SELECT attempts, first_seen_at, is_exclusive FROM seen_tracklists WHERE tracklist_id = ?')
    .get(params.tracklistId) as { attempts: number; first_seen_at: string; is_exclusive: number } | undefined;

  const attempts = existing ? existing.attempts + (params.status === 'queued' ? 1 : 0) : 1;
  const firstSeenAt = existing?.first_seen_at || now;
  const isExclusive = existing?.is_exclusive || params.isExclusive ? 1 : 0;

  db.prepare(`
    INSERT OR REPLACE INTO seen_tracklists
    (tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.tracklistId,
    params.url,
    params.title,
    isExclusive,
    params.status,
    attempts,
    params.lastError || null,
    firstSeenAt,
    now,
  );

  if (!suppressCloudHooks) {
    cloudHooks?.onMarkSeen?.(params);
  }
}

export interface TrackedRelease {
  tracklistId: string;
  url: string;
  title: string;
  performer: string;
  artworkUrl: string;
  hasAudio: boolean;
  hasTimecodes: boolean;
  telegramMessageId?: number;
  telegramAudioMessageId?: number;
  telegramTracklistTarget?: TelegramTracklistTarget;
  createdAt?: string;
  updatedAt: string;
}

export function getDbTrackedReleases(): TrackedRelease[] {
  const rows = db.prepare('SELECT data FROM tracked_releases ORDER BY updated_at ASC').all() as Array<{ data: string }>;
  const list: TrackedRelease[] = [];
  for (const row of rows) {
    try {
      list.push(JSON.parse(row.data));
    } catch {
      // ignore
    }
  }
  return list;
}

export function saveDbTrackedRelease(release: TrackedRelease): void {
  const payload = {
    ...release,
    createdAt: release.createdAt || new Date().toISOString(),
  };
  db.prepare('INSERT OR REPLACE INTO tracked_releases (tracklist_id, data, updated_at) VALUES (?, ?, ?)').run(
    release.tracklistId,
    JSON.stringify(payload),
    new Date().toISOString(),
  );
  if (!suppressCloudHooks) {
    cloudHooks?.onSaveTracked?.(payload);
  }
}

export function removeDbTrackedRelease(tracklistId: string): void {
  db.prepare('DELETE FROM tracked_releases WHERE tracklist_id = ?').run(tracklistId);
  if (!suppressCloudHooks) {
    cloudHooks?.onRemoveTracked?.(tracklistId);
  }
}

export function loadDbSeenTracklists(limit = 500): SeenTracklistRow[] {
  const rows = db
    .prepare(
      'SELECT tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at FROM seen_tracklists ORDER BY last_seen_at DESC LIMIT ?',
    )
    .all(limit) as Array<{
    tracklist_id: string;
    url: string;
    title: string;
    is_exclusive: number;
    status: string;
    attempts: number;
    last_error: string | null;
    first_seen_at: string;
    last_seen_at: string;
  }>;
  return rows.map((r) => ({
    tracklistId: r.tracklist_id,
    url: r.url,
    title: r.title,
    isExclusive: r.is_exclusive,
    status: r.status,
    attempts: r.attempts,
    lastError: r.last_error,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
  }));
}

export function loadLocalSnapshotForCloudSync() {
  return {
    settings: getDbSettings(),
    autoPollState: getDbAutoPollState(),
    youtubeCookies: getDbYouTubeCookies(),
    mixcloudCookies: getDbMixcloudCookies(),
    history: loadDbHistory(),
    tracked: getDbTrackedReleases(),
    seen: loadDbSeenTracklists(500),
    jobs: loadDbJobs(60),
  };
}

export function applyCloudBootstrapToLocalDb(data: {
  settings?: Partial<AppSettings> | null;
  autoPollState?: Partial<AutoPollState> | null;
  youtubeCookies?: Partial<StoredYouTubeCookies> | null;
  mixcloudCookies?: Partial<StoredYouTubeCookies> | null;
  history?: PublishedRecord[];
  tracked?: TrackedRelease[];
  seen?: Array<{
    tracklist_id: string;
    url: string;
    title: string;
    is_exclusive: number;
    status: string;
    attempts: number;
    last_error: string | null;
    first_seen_at: string;
    last_seen_at: string;
  }>;
  jobs?: PublishJob[];
}): void {
  suppressCloudHooks = true;
  try {
    const runTx = db.transaction(() => {
      if (data.settings && typeof data.settings === 'object') {
        const merged: AppSettings = {
          ...DEFAULT_SETTINGS,
          ...data.settings,
          autoPollEnabled: data.settings.autoPollEnabled ?? true,
          splitLongSets: false,
        };
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app_settings', ?)").run(
          JSON.stringify(merged),
        );
      }

      if (data.autoPollState && typeof data.autoPollState === 'object') {
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('autopoll_state', ?)").run(
          JSON.stringify({
            lastPollAt: data.autoPollState.lastPollAt || null,
            lastPollResult: data.autoPollState.lastPollResult || null,
          }),
        );
      }

      if (data.youtubeCookies && typeof data.youtubeCookies === 'object' && data.youtubeCookies.content) {
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('youtube_cookies', ?)").run(
          JSON.stringify({
            content: String(data.youtubeCookies.content),
            lineCount: Number(data.youtubeCookies.lineCount) || 0,
            updatedAt: String(data.youtubeCookies.updatedAt || ''),
          }),
        );
      } else if (data.youtubeCookies === null) {
        db.prepare("DELETE FROM settings WHERE key = 'youtube_cookies'").run();
      }

      if (data.mixcloudCookies && typeof data.mixcloudCookies === 'object' && data.mixcloudCookies.content) {
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mixcloud_cookies', ?)").run(
          JSON.stringify({
            content: String(data.mixcloudCookies.content),
            lineCount: Number(data.mixcloudCookies.lineCount) || 0,
            updatedAt: String(data.mixcloudCookies.updatedAt || ''),
          }),
        );
      } else if (data.mixcloudCookies === null) {
        db.prepare("DELETE FROM settings WHERE key = 'mixcloud_cookies'").run();
      }

      if (Array.isArray(data.history)) {
        db.prepare('DELETE FROM history').run();
        const insHist = db.prepare(
          'INSERT OR REPLACE INTO history (tracklist_id, data, published_at) VALUES (?, ?, ?)',
        );
        for (const rec of data.history) {
          if (!rec || !rec.tracklistId) continue;
          insHist.run(rec.tracklistId, JSON.stringify(rec), rec.publishedAt || new Date().toISOString());
        }
      }

      if (Array.isArray(data.tracked)) {
        db.prepare('DELETE FROM tracked_releases').run();
        const insTr = db.prepare(
          'INSERT OR REPLACE INTO tracked_releases (tracklist_id, data, updated_at) VALUES (?, ?, ?)',
        );
        for (const rel of data.tracked) {
          if (!rel || !rel.tracklistId) continue;
          insTr.run(rel.tracklistId, JSON.stringify(rel), rel.updatedAt || new Date().toISOString());
        }
      }

      if (Array.isArray(data.seen)) {
        db.prepare('DELETE FROM seen_tracklists').run();
        const insSeen = db.prepare(
          'INSERT OR REPLACE INTO seen_tracklists (tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const row of data.seen) {
          if (!row || !row.tracklist_id) continue;
          insSeen.run(
            row.tracklist_id,
            row.url || '',
            row.title || row.tracklist_id,
            row.is_exclusive ? 1 : 0,
            row.status || 'published',
            Number(row.attempts) || 1,
            row.last_error || null,
            row.first_seen_at || new Date().toISOString(),
            row.last_seen_at || new Date().toISOString(),
          );
        }
      }

      if (Array.isArray(data.jobs)) {
        const activeLocalStatuses = new Set(['queued', 'scraping', 'downloading', 'transcoding', 'uploading']);
        const existingJobs = loadDbJobs(60);
        const activeLocalIds = new Set(
          existingJobs.filter((j) => activeLocalStatuses.has(j.status)).map((j) => j.id),
        );
        // Remove finished jobs that are not in remote D1, keep local active jobs until completed
        db.prepare("DELETE FROM jobs WHERE status IN ('completed', 'failed')").run();
        const insJob = db.prepare(
          'INSERT OR REPLACE INTO jobs (id, tracklist_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (const job of data.jobs) {
          if (!job || !job.id) continue;
          if (activeLocalIds.has(job.id) && activeLocalStatuses.has(job.status)) continue;
          insJob.run(
            job.id,
            job.tracklistId || '',
            job.status || 'completed',
            JSON.stringify(job),
            job.createdAt || new Date().toISOString(),
            job.updatedAt || new Date().toISOString(),
          );
        }
      }
    });
    runTx();
  } finally {
    suppressCloudHooks = false;
  }
}

