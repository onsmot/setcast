import type {
  AppSettings,
  AudioFormat,
  CloudDbStatus,
  GenreOption,
  MtprotoConfigStatus,
  PublishedRecord,
  PublishJob,
  PublishMode,
  ScraperProxyStatus,
  TelegramConfigStatus,
  TracklistDetails,
  TracklistScrollCursor,
  TracklistSummary,
  YouTubeCookiesStatus,
} from '../shared/types.ts';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  let data: (T & { error?: string }) | null = null;
  try {
    data = JSON.parse(text) as T & { error?: string };
  } catch {
    throw new Error(
      res.ok
        ? 'Сервер временно вернул некорректный ответ. Нажмите «Повторить загрузку».'
        : `Сервер недоступен или перезагружается (HTTP ${res.status}). Повторите через пару секунд.`,
    );
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export function fetchGenres() {
  return requestJson<{ genres: GenreOption[] }>('/api/genres');
}

export function fetchTracklists(params: { genre: string; onlyAudio: boolean }) {
  const qs = new URLSearchParams({
    genre: params.genre,
    onlyAudio: String(params.onlyAudio),
  });
  return requestJson<{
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
  return requestJson<{
    newItems: TracklistSummary[];
    cursor: TracklistScrollCursor;
    hasMore: boolean;
  }>('/api/tracklists/load-more', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export function discoverMoreTracklistsApi(params: { genre: string; onlyAudio: boolean }) {
  return requestJson<{ items: TracklistSummary[]; addedCount: number }>('/api/tracklists/discover', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export function inspectTracklist(url: string, summary?: TracklistSummary, forceRefresh = false) {
  return requestJson<{ details: TracklistDetails; published: boolean }>('/api/tracklists/inspect', {
    method: 'POST',
    body: JSON.stringify({ url, summary, forceRefresh }),
  });
}

export function importTracklistHtml(html: string, url?: string) {
  return requestJson<{ details: TracklistDetails; published: boolean }>('/api/tracklists/import-html', {
    method: 'POST',
    body: JSON.stringify({ html, url }),
  });
}

export function fetchJobs() {
  return requestJson<{ jobs: PublishJob[] }>('/api/jobs');
}

export function createJob(payload: {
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
}) {
  return requestJson<{ job: PublishJob }>('/api/jobs', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchJobFiles(jobId: string) {
  return requestJson<{ parts: Array<{ index: number; sizeBytes: number; url: string }> }>(
    `/api/jobs/${encodeURIComponent(jobId)}/files`,
  );
}

export function deleteJob(jobId: string) {
  return requestJson<{ jobs: PublishJob[] }>(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
}

export function clearFinishedJobsApi() {
  return requestJson<{ jobs: PublishJob[] }>('/api/jobs', {
    method: 'DELETE',
  });
}

export function fetchHistory() {
  return requestJson<{ history: PublishedRecord[] }>('/api/history');
}

export function deleteHistoryRecord(tracklistId: string, deleteFromTelegram = false) {
  const qs = deleteFromTelegram ? '?telegram=true' : '';
  return requestJson<{
    history: PublishedRecord[];
    jobs?: PublishJob[];
    deletedTelegramCount?: number;
    telegramWarning?: string;
  }>(
    `/api/history/${encodeURIComponent(tracklistId)}${qs}`,
    { method: 'DELETE' },
  );
}

export function clearHistoryApi() {
  return requestJson<{ history: PublishedRecord[]; jobs?: PublishJob[] }>('/api/history', {
    method: 'DELETE',
  });
}

export function updatePublishedTelegramPost(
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
) {
  return requestJson<{ record: PublishedRecord; history: PublishedRecord[]; deletedCommentCount?: number }>(
    `/api/history/${encodeURIComponent(tracklistId)}/update-telegram`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export function extractTracklistToAudioCaption(tracklistId: string) {
  return requestJson<{ record: PublishedRecord; history: PublishedRecord[]; deletedCommentCount?: number }>(
    `/api/history/${encodeURIComponent(tracklistId)}/extract-to-caption`,
    {
      method: 'POST',
    },
  );
}

export function fetchSettings() {
  return requestJson<{
    settings: AppSettings;
    autoPollStatus: {
      lastPollAt: string | null;
      lastPollResult: { scanned: number; enqueued: number } | null;
    };
  }>('/api/settings');
}

export function saveSettings(patch: Partial<AppSettings>) {
  return requestJson<{ settings: AppSettings }>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

export function fetchTelegramConfig() {
  return requestJson<{ config: TelegramConfigStatus }>('/api/telegram/config');
}

export function saveAndVerifyTelegramConfig(payload: { botToken?: string; channelId: string }) {
  return requestJson<{
    config: TelegramConfigStatus;
    verified: { botUsername: string; channelTitle: string };
  }>('/api/telegram/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchMtprotoConfig() {
  return requestJson<{ mtproto: MtprotoConfigStatus }>('/api/telegram/mtproto');
}

export function saveAndVerifyMtprotoConfig(payload: { apiId?: number | string; apiHash?: string }) {
  return requestJson<{
    mtproto: MtprotoConfigStatus;
    verified: { botUsername: string; hasSession: boolean };
  }>('/api/telegram/mtproto', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function deleteMtprotoConfig() {
  return requestJson<{ mtproto: MtprotoConfigStatus }>('/api/telegram/mtproto', {
    method: 'DELETE',
  });
}

export function triggerAutoPollNow() {
  return requestJson<{
    lastPollAt: string;
    lastPollResult: { scanned: number; enqueued: number };
  }>('/api/autopoll/run', { method: 'POST' });
}

export function fetchScraperProxy() {
  return requestJson<{ proxy: ScraperProxyStatus }>('/api/scraper/proxy');
}

export function saveScraperProxy(proxyUrl: string) {
  return requestJson<{ proxy: ScraperProxyStatus; testedCount: number }>('/api/scraper/proxy', {
    method: 'POST',
    body: JSON.stringify({ proxyUrl }),
  });
}

export function fetchYouTubeCookies() {
  return requestJson<{ cookies: YouTubeCookiesStatus }>('/api/youtube/cookies');
}

export function saveYouTubeCookies(content: string) {
  return requestJson<{ cookies: YouTubeCookiesStatus }>('/api/youtube/cookies', {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
}

export function deleteYouTubeCookies() {
  return requestJson<{ cookies: YouTubeCookiesStatus }>('/api/youtube/cookies', {
    method: 'DELETE',
  });
}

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
}

export function fetchCloudDbConfig() {
  return requestJson<{ cloud: CloudDbStatus }>('/api/cloudflare/config');
}

export function connectCloudDb(payload: { url: string; secret?: string }) {
  return requestJson<CloudSyncResponse>('/api/cloudflare/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function syncCloudDbNow() {
  return requestJson<CloudSyncResponse>('/api/cloudflare/sync', {
    method: 'POST',
  });
}

export function disconnectCloudDbApi() {
  return requestJson<{ cloud: CloudDbStatus }>('/api/cloudflare/config', {
    method: 'DELETE',
  });
}

