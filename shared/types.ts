export type AudioPlatform =
  | 'soundcloud'
  | 'youtube'
  | 'hearthis'
  | 'mixcloud'
  | 'apple'
  | 'spotify'
  | 'direct';

export interface MediaSource {
  platform: AudioPlatform;
  url: string;
  label: string;
  downloadable: boolean;
}

export interface TrackItem {
  position: string;
  cueSeconds: number | null;
  cueFormatted: string;
  title: string;
  label?: string;
}

export interface TracklistSummary {
  id: string;
  url: string;
  title: string;
  kicker?: string;
  date: string;
  duration: string;
  idedRatio: string;
  genres: string;
  artworkUrl: string;
  platforms: AudioPlatform[];
  hasDownloadableSource: boolean;
  audioStatus?: 'available' | 'none' | 'unknown';
  published?: boolean;
}

export interface TracklistDetails {
  id: string;
  url: string;
  title: string;
  performer: string;
  setTitle: string;
  date: string;
  duration: string;
  genres: string;
  artworkUrl: string;
  tracks: TrackItem[];
  mediaSources: MediaSource[];
  partialReason?: string;
}

export type AudioFormat = 'mp3' | 'm4a';
export type PublishMode = 'photo_then_audio' | 'audio_with_tracklist' | 'audio_only';
export type JobStatus =
  | 'queued'
  | 'scraping'
  | 'downloading'
  | 'transcoding'
  | 'uploading'
  | 'completed'
  | 'failed';

export interface PublishJob {
  id: string;
  tracklistId: string;
  tracklistUrl: string;
  title: string;
  performer: string;
  artworkUrl: string;
  format: AudioFormat;
  publishMode: PublishMode;
  sendToTelegram: boolean;
  status: JobStatus;
  progressText: string;
  error?: string;
  fileSizeBytes?: number;
  bitrateKbps?: number;
  durationSeconds?: number;
  downloadReady?: boolean;
  telegramMessageId?: number;
  telegramMessageUrl?: string;
  sourcePlatform?: AudioPlatform;
  customAudioUrl?: string;
  customArtworkUrl?: string;
  trackCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TelegramTracklistTarget {
  chatId: string;
  placement: 'audio_caption' | 'messages';
  messageIds: number[];
  replyToMessageId?: number;
}

export interface PublishedRecord {
  id: string;
  tracklistId: string;
  tracklistUrl: string;
  title: string;
  performer: string;
  genres: string;
  date?: string;
  artworkUrl: string;
  format: AudioFormat;
  bitrateKbps: number;
  fileSizeBytes: number;
  durationSeconds: number;
  trackCount: number;
  sourcePlatform: AudioPlatform;
  publishMode?: PublishMode;
  telegramChannelId?: string;
  telegramMessageId?: number;
  telegramPhotoMessageId?: number;
  telegramAudioMessageId?: number;
  telegramTracklistTarget?: TelegramTracklistTarget;
  telegramMessageUrl?: string;
  tracks?: TrackItem[];
  publishedAt: string;
  updatedAt?: string;
}

export type ExecutionBackend = 'github' | 'aistudio';

export interface AppSettings {
  audioFormat: AudioFormat;
  publishMode: PublishMode;
  splitLongSets: boolean;
  autoPollEnabled: boolean;
  autoPollIntervalMinutes: number;
  autoPublishGenres: string[];
  includeGenresHashtags: boolean;
  includeSourceLink: boolean;
  customFooter: string;
  executionBackend: ExecutionBackend;
}

export interface TelegramConfigStatus {
  configured: boolean;
  fromEnv: boolean;
  maskedToken: string;
  channelId: string;
  botUsername?: string;
  channelTitle?: string;
  linkedChatId?: string;
  connectionError?: string;
}

export interface MtprotoConfigStatus {
  configured: boolean;
  fromEnv: boolean;
  maskedApiId: string;
  maskedApiHash: string;
  hasSession: boolean;
  botUsername?: string;
  connectionError?: string;
}

export interface GenreOption {
  slug: string;
  label: string;
}

export interface ScraperProxyStatus {
  configured: boolean;
  fromEnv: boolean;
  maskedUrl: string;
}

export interface YouTubeCookiesStatus {
  configured: boolean;
  lineCount: number;
  updatedAt?: string;
}

export interface MixcloudCookiesStatus {
  configured: boolean;
  lineCount: number;
  updatedAt?: string;
}

export interface TracklistScrollCursor {
  type: 'frontpage' | 'genre';
  idScrollObject?: string;
  pos: number;
  lastId: string;
  hasMore: boolean;
}

export interface CloudDbStatus {
  configured: boolean;
  fromEnv: boolean;
  url: string;
  maskedSecret: string;
  connected?: boolean;
  d1Ready?: boolean;
  lastSyncAt?: string;
  lastError?: string;
}

export interface GitHubConfigStatus {
  repo: string;
  branch: string;
  workflowFile: string;
  hasPat: boolean;
  maskedPat: string;
  viaWorkerConfigured: boolean;
}

export interface GitHubWorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  event: string;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
}
