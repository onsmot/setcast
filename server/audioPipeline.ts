import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AudioFormat, AudioPlatform, MediaSource } from '../shared/types.ts';
import { getYouTubeCookiesPath } from './store.ts';

const execFileAsync = promisify(execFile);

const ROOT_DIR = process.cwd();
const BIN_DIR = path.resolve(ROOT_DIR, 'bin');
export const DOWNLOAD_DIR = path.resolve(ROOT_DIR, 'data', 'downloads');
export const COVERS_DIR = path.resolve(ROOT_DIR, 'data', 'covers');
const YT_DLP_LOCAL_PATH = path.resolve(BIN_DIR, 'yt-dlp');

const ALLOWED_MEDIA_HOSTS = [
  'soundcloud.com',
  'api.soundcloud.com',
  'w.soundcloud.com',
  'podcasts.apple.com',
  'embed.podcasts.apple.com',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'hearthis.at',
  'www.hearthis.at',
  'mixcloud.com',
  'www.mixcloud.com',
];

function isPrivateIpOrLoopback(hostname: string): boolean {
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

export function validateExternalMediaUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Неподдерживаемый протокол медиаисточника');
  }
  if (isPrivateIpOrLoopback(parsed.hostname)) {
    throw new Error('Запрещенный локальный адрес медиаисточника');
  }
  const host = parsed.hostname.toLowerCase();
  const isKnownHost = ALLOWED_MEDIA_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  const isDirectAudio = /\.(mp3|m4a|aac|ogg|wav)(\?|$)/i.test(parsed.pathname);
  if (!isKnownHost && !isDirectAudio) {
    throw new Error(`Неизвестный медиахост: ${host}`);
  }
  return parsed.toString();
}

export function sanitizeJobFileId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) {
    throw new Error('Некорректный идентификатор задания');
  }
  return cleaned;
}

export function resolveSafeDownloadPath(filename: string): string {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const baseName = path.basename(filename);
  const resolved = path.resolve(DOWNLOAD_DIR, baseName);
  if (!resolved.startsWith(DOWNLOAD_DIR + path.sep)) {
    throw new Error('Нарушение границ директории загрузок');
  }
  return resolved;
}

export function resolveSafeCoverPath(filename: string): string {
  fs.mkdirSync(COVERS_DIR, { recursive: true });
  const baseName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '');
  if (!baseName) {
    throw new Error('Некорректное имя файла обложки');
  }
  const resolved = path.resolve(COVERS_DIR, baseName);
  if (!resolved.startsWith(COVERS_DIR + path.sep)) {
    throw new Error('Нарушение границ директории обложек');
  }
  return resolved;
}

export function deleteCoverByPublicUrl(publicUrl?: string): void {
  if (!publicUrl || !publicUrl.startsWith('/api/covers/')) return;
  try {
    const fileName = decodeURIComponent(publicUrl.slice('/api/covers/'.length));
    const resolved = resolveSafeCoverPath(fileName);
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // ignore cleanup errors
  }
}

export async function loadArtworkBuffer(artworkInput: string): Promise<Buffer> {
  const trimmed = artworkInput.trim();
  if (!trimmed) {
    throw new Error('Пустой адрес обложки');
  }

  if (trimmed.startsWith('/api/covers/')) {
    const fileName = decodeURIComponent(trimmed.slice('/api/covers/'.length));
    const resolved = resolveSafeCoverPath(fileName);
    if (!fs.existsSync(resolved)) {
      throw new Error('Файл обложки не найден на сервере');
    }
    return fs.readFileSync(resolved);
  }

  const dataMatch = trimmed.match(/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,([A-Za-z0-9+/=]+)$/i);
  if (dataMatch) {
    const buf = Buffer.from(dataMatch[1], 'base64');
    if (buf.length < 32 || buf.length > 8 * 1024 * 1024) {
      throw new Error('Размер загруженного изображения должен быть до 8 МБ.');
    }
    return buf;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректная ссылка на обложку');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Поддерживаются только http/https ссылки на изображение');
  }
  if (isPrivateIpOrLoopback(parsed.hostname)) {
    throw new Error('Запрещённый локальный адрес изображения');
  }

  const res = await fetch(parsed.toString(), {
    headers: {
      'User-Agent': 'Mozilla/5.0',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Не удалось загрузить обложку (HTTP ${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 32 || buf.length > 15 * 1024 * 1024) {
    throw new Error('Изображение слишком маленькое или превышает 15 МБ.');
  }
  return buf;
}

export async function normalizeArtworkToJpegBuffer(rawBuffer: Buffer, maxSize = 1000): Promise<Buffer> {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const tempId = `art_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const rawPath = resolveSafeDownloadPath(`${tempId}_raw`);
  const outPath = resolveSafeDownloadPath(`${tempId}_out.jpg`);
  try {
    fs.writeFileSync(rawPath, rawBuffer);
    await runCommand('ffmpeg', [
      '-y',
      '-i',
      rawPath,
      '-vf',
      `scale=${maxSize}:${maxSize}:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2`,
      '-q:v',
      '2',
      outPath,
    ]);
    if (!fs.existsSync(outPath)) {
      throw new Error('Не удалось сконвертировать изображение обложки');
    }
    return fs.readFileSync(outPath);
  } finally {
    for (const p of [rawPath, outPath]) {
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  }
}

export async function saveCustomArtworkFromInput(
  artworkInput: string,
  keyPrefix: string,
): Promise<{ publicUrl: string; jpegBuffer?: Buffer }> {
  const trimmed = artworkInput.trim();
  if (!trimmed) {
    return { publicUrl: '' };
  }

  if (trimmed.startsWith('/api/covers/')) {
    const fileName = decodeURIComponent(trimmed.slice('/api/covers/'.length));
    const resolved = resolveSafeCoverPath(fileName);
    if (!fs.existsSync(resolved)) {
      throw new Error('Файл обложки не найден');
    }
    return { publicUrl: `/api/covers/${path.basename(resolved)}` };
  }

  if (trimmed.startsWith('data:image/')) {
    const rawBuf = await loadArtworkBuffer(trimmed);
    const jpegBuf = await normalizeArtworkToJpegBuffer(rawBuf, 1200);
    const safePrefix = sanitizeJobFileId(keyPrefix);
    const fileName = `${safePrefix}_${Date.now()}.jpg`;
    const outPath = resolveSafeCoverPath(fileName);
    fs.writeFileSync(outPath, jpegBuf);
    return {
      publicUrl: `/api/covers/${fileName}`,
      jpegBuffer: jpegBuf,
    };
  }

  // External HTTP(S) URL: validate safely, leave as URL unless caller downloads it
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Поддерживаются только http/https ссылки на изображение');
  }
  if (isPrivateIpOrLoopback(parsed.hostname)) {
    throw new Error('Запрещённый локальный адрес изображения');
  }
  return { publicUrl: parsed.toString() };
}

async function ensureYtDlp(forceUpdate = false): Promise<string> {
  if (!forceUpdate && fs.existsSync(YT_DLP_LOCAL_PATH)) {
    try {
      const stats = fs.statSync(YT_DLP_LOCAL_PATH);
      const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
      if (ageHours < 24) {
        return YT_DLP_LOCAL_PATH;
      }
    } catch {
      // ignore
    }
  }

  try {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    const res = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp', {
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 1024 * 1024) {
        fs.writeFileSync(YT_DLP_LOCAL_PATH, buf, { mode: 0o755 });
        return YT_DLP_LOCAL_PATH;
      }
    }
  } catch {
    // fallback to existing or global
  }

  if (fs.existsSync(YT_DLP_LOCAL_PATH)) {
    return YT_DLP_LOCAL_PATH;
  }
  try {
    await execFileAsync('yt-dlp', ['--version'], { timeout: 5000 });
    return 'yt-dlp';
  } catch {
    // ignore
  }
  return YT_DLP_LOCAL_PATH;
}

function runCommand(
  cmd: string,
  args: string[],
  options?: {
    timeoutMs?: number;
    onStdoutLine?: (line: string) => void;
    onStderrLine?: (line: string) => void;
  },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 8 * 60 * 1000;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { shell: false });
    let stderr = '';
    let stdoutBuf = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Превышено время выполнения ${cmd}`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (!options?.onStdoutLine) return;
      stdoutBuf += chunk.toString();
      const parts = stdoutBuf.split(/[\r\n]+/);
      stdoutBuf = parts.pop() || '';
      for (const line of parts) {
        if (line.trim()) options.onStdoutLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 4000) {
        stderr = stderr.slice(-4000);
      }
      if (options?.onStderrLine) {
        stderrBuf += text;
        const parts = stderrBuf.split(/[\r\n]+/);
        stderrBuf = parts.pop() || '';
        for (const line of parts) {
          if (line.trim()) options.onStderrLine(line);
        }
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} завершился с кодом ${code}: ${stderr.slice(-400)}`));
      }
    });
  });
}

async function probeDurationSeconds(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    { timeout: 15000 },
  );
  const val = Number.parseFloat(stdout.trim());
  return Number.isFinite(val) && val > 0 ? Math.round(val) : 3600;
}

export async function prepareArtworkFiles(
  artworkUrl: string,
  safeId: string,
): Promise<{ coverHqPath?: string; thumbPath?: string }> {
  if (!artworkUrl) return {};

  try {
    const buf = await loadArtworkBuffer(artworkUrl);
    if (buf.length < 32 || buf.length > 15 * 1024 * 1024) return {};

    const rawCoverPath = resolveSafeDownloadPath(`${safeId}_raw_art`);
    const coverHqPath = resolveSafeDownloadPath(`${safeId}_cover.jpg`);
    const thumbPath = resolveSafeDownloadPath(`${safeId}_thumb.jpg`);

    fs.writeFileSync(rawCoverPath, buf);

    // High quality 1000x1000 cover for ID3 & sendPhoto
    await runCommand('ffmpeg', [
      '-y',
      '-i',
      rawCoverPath,
      '-vf',
      'scale=1000:1000:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
      '-q:v',
      '2',
      coverHqPath,
    ]);

    // 320x320 thumbnail required by Telegram sendAudio (<= 200KB)
    await runCommand('ffmpeg', [
      '-y',
      '-i',
      rawCoverPath,
      '-vf',
      'scale=320:320:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
      '-q:v',
      '5',
      thumbPath,
    ]);

    try {
      fs.unlinkSync(rawCoverPath);
    } catch {
      // ignore
    }

    return {
      coverHqPath: fs.existsSync(coverHqPath) ? coverHqPath : undefined,
      thumbPath: fs.existsSync(thumbPath) ? thumbPath : undefined,
    };
  } catch {
    return {};
  }
}

export interface PreparedAudioResult {
  audioPaths: string[];
  coverHqPath?: string;
  thumbPath?: string;
  durationSeconds: number;
  bitrateKbps: number;
  totalSizeBytes: number;
  sourcePlatform: AudioPlatform;
}

export async function downloadAndPrepareAudio(params: {
  jobId: string;
  mediaSources: MediaSource[];
  format: AudioFormat;
  title: string;
  performer: string;
  album: string;
  genre: string;
  date: string;
  artworkUrl: string;
  splitLongSets?: boolean;
  allowLargeMtproto?: boolean;
  onStage?: (stage: 'downloading' | 'transcoding', text: string) => void;
}): Promise<PreparedAudioResult> {
  const safeId = sanitizeJobFileId(params.jobId);
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

  let ytDlpCmd = await ensureYtDlp();
  const candidates = params.mediaSources.filter((s) => s.downloadable);
  const fallbackCandidates = params.mediaSources.filter((s) => !s.downloadable);
  const ordered = [...candidates, ...fallbackCandidates];

  if (ordered.length === 0) {
    throw new Error('На странице этого треклиста не найдены ссылки на аудиопоток (SoundCloud / YouTube / HearThis).');
  }

  let downloadedRawPath: string | null = null;
  let usedPlatform: AudioPlatform = ordered[0].platform;
  let lastErr = '';

  for (const source of ordered) {
    let attempt = 0;
    while (attempt < 2) {
      attempt++;
      try {
        const safeMediaUrl = validateExternalMediaUrl(source.url);
        params.onStage?.('downloading', `Подключение к ${source.label}${attempt > 1 ? ' (повтор)' : ''}...`);
        const outTemplate = resolveSafeDownloadPath(`${safeId}_src.%(ext)s`);

        let lastPctReport = 0;
        const isYouTubeSource =
          source.platform === 'youtube' ||
          safeMediaUrl.includes('youtube.com') ||
          safeMediaUrl.includes('youtu.be');
        const ytCookiesPath = isYouTubeSource ? getYouTubeCookiesPath() : undefined;
        const ytDlpArgs = [
          '--no-playlist',
          '--newline',
          '--js-runtimes',
          'node',
          '--concurrent-fragments',
          '12',
          '--socket-timeout',
          '15',
          '--retries',
          '3',
          '--fragment-retries',
          '5',
          ...(ytCookiesPath ? ['--cookies', ytCookiesPath] : []),
          '-f',
          params.allowLargeMtproto ? 'bestaudio/best' : 'bestaudio[abr<=128]/bestaudio/best',
          '-o',
          outTemplate,
          safeMediaUrl,
        ];

        await runCommand(
          ytDlpCmd,
          ytDlpArgs,
          {
            timeoutMs: params.allowLargeMtproto ? 15 * 60 * 1000 : 5 * 60 * 1000,
            onStdoutLine: (line) => {
              const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?%)\s+of\s+~?\s*([^\s]+)(?:\s+at\s+([^\s]+))?/i);
              if (m) {
                const now = Date.now();
                if (now - lastPctReport > 700) {
                  lastPctReport = now;
                  const speed = m[3] ? ` · ${m[3]}` : '';
                  params.onStage?.('downloading', `Загрузка с ${source.label}: ${m[1]} (${m[2]}${speed})`);
                }
              }
            },
          },
        );

        const files = fs
          .readdirSync(DOWNLOAD_DIR)
          .filter((f) => f.startsWith(`${safeId}_src.`) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
        if (files.length > 0) {
          downloadedRawPath = resolveSafeDownloadPath(files[0]);
          usedPlatform = source.platform;
          break;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        if (
          attempt === 1 &&
          (lastErr.includes('Failed to parse JSON') ||
            lastErr.includes('JSONDecodeError') ||
            lastErr.includes('ExtractorError'))
        ) {
          params.onStage?.('downloading', 'Обновление yt-dlp для исправления ошибки экстрактора...');
          try {
            ytDlpCmd = await ensureYtDlp(true);
          } catch {
            // ignore
          }
          continue;
        }
        break;
      } finally {
        if (!downloadedRawPath) {
          for (const f of fs.readdirSync(DOWNLOAD_DIR).filter((x) => x.startsWith(`${safeId}_src.`))) {
            try {
              fs.unlinkSync(resolveSafeDownloadPath(f));
            } catch {
              // ignore
            }
          }
        }
      }
    }
    if (downloadedRawPath) break;
  }

  if (!downloadedRawPath || !fs.existsSync(downloadedRawPath)) {
    let cleanErr = lastErr;
    if (lastErr.includes('Sign in to confirm')) {
      const hasCookies = Boolean(getYouTubeCookiesPath());
      cleanErr = hasCookies
        ? 'Загруженные cookies.txt для YouTube устарели или отклонены. Обновите cookies.txt во вкладке «Настройки бота».'
        : 'YouTube ограничил загрузку с серверного IP (требуются cookies). Загрузите cookies.txt во вкладке «Настройки бота» или выберите сет с SoundCloud / Apple Podcasts.';
    } else if (lastErr.includes('Premieres in')) {
      const match = lastErr.match(/Premieres in ([^\n]+)/i);
      const timeStr = match ? match[1] : '';
      cleanErr = `YouTube-премьера еще не началась${timeStr ? ` (премьера через ${timeStr})` : ''}. Загрузка станет доступна после начала трансляции.`;
    } else if (lastErr.includes('Private video')) {
      cleanErr = 'Это приватное видео YouTube.';
    } else if (lastErr.includes('Video unavailable')) {
      cleanErr = 'Видео YouTube недоступно или удалено.';
    } else {
      cleanErr = lastErr || 'источник недоступен';
    }
    throw new Error(`Не удалось скачать аудио: ${cleanErr}`);
  }

  params.onStage?.('transcoding', 'Обработка аудио и подготовка обложки...');

  const durationSeconds = await probeDurationSeconds(downloadedRawPath);
  const { coverHqPath, thumbPath } = await prepareArtworkFiles(params.artworkUrl, safeId);

  // Standard Bot API upload limit is 50 MB (target 47 MB). MTProto supports up to 2 GB (target 1.95 GB at up to 320 kbps).
  const targetMaxBytes = params.allowLargeMtproto
    ? 1950 * 1024 * 1024
    : 47 * 1024 * 1024;
  const maxSafeKbps = Math.floor((targetMaxBytes * 8) / (durationSeconds * 1000));
  const BITRATE_LADDER = params.allowLargeMtproto
    ? [320, 256, 192, 160, 128, 112, 96, 80, 64, 56, 48, 40, 32, 24]
    : [192, 160, 128, 112, 96, 80, 64, 56, 48, 40, 32, 24];
  const bitrateKbps = BITRATE_LADDER.find((b) => b <= maxSafeKbps) ?? 24;

  const ext = params.format === 'm4a' ? 'm4a' : 'mp3';
  const audioCodecArgs =
    params.format === 'm4a'
      ? ['-c:a', 'aac', '-b:a', `${bitrateKbps}k`, '-movflags', '+faststart']
      : ['-c:a', 'libmp3lame', '-compression_level', '7', '-b:a', `${bitrateKbps}k`, '-id3v2_version', '3'];

  const audioPaths: string[] = [];
  const rawStats = fs.statSync(downloadedRawPath);
  const isAlreadyTargetM4a =
    params.format === 'm4a' &&
    downloadedRawPath.toLowerCase().endsWith('.m4a') &&
    rawStats.size <= targetMaxBytes;

  const runFfmpegWithProgress = async (args: string[], label: string) => {
    let lastReport = 0;
    await runCommand(
      'ffmpeg',
      ['-progress', 'pipe:1', '-nostats', ...args],
      {
        timeoutMs: params.allowLargeMtproto ? 20 * 60 * 1000 : 8 * 60 * 1000,
        onStdoutLine: (line) => {
          const m = line.match(/^out_time_us=(\d+)/);
          if (m && durationSeconds > 0) {
            const now = Date.now();
            if (now - lastReport > 700) {
              lastReport = now;
              const sec = Number(m[1]) / 1_000_000;
              const pct = Math.min(99, Math.max(0, Math.round((sec / durationSeconds) * 100)));
              params.onStage?.('transcoding', `${label}: ${pct}%`);
            }
          }
        },
      },
    );
  };

  const outPath = resolveSafeDownloadPath(`${safeId}.${ext}`);
  const args: string[] = ['-y', '-threads', '0', '-i', downloadedRawPath];
  if (isAlreadyTargetM4a) {
    args.push('-vn', '-c:a', 'copy', '-movflags', '+faststart');
  } else {
    if (coverHqPath && params.format === 'mp3') {
      args.push('-i', coverHqPath, '-map', '0:a', '-map', '1:v', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic');
    } else {
      args.push('-vn');
    }
    args.push(...audioCodecArgs);
  }
  args.push(
    '-metadata',
    `title=${params.title}`,
    '-metadata',
    `artist=${params.performer}`,
    '-metadata',
    `album=${params.album}`,
    '-metadata',
    `genre=${params.genre || 'Electronic'}`,
    '-metadata',
    `date=${params.date || ''}`,
    outPath,
  );
  await runFfmpegWithProgress(
    args,
    isAlreadyTargetM4a ? 'Запись метаданных M4A' : `Кодирование ${ext.toUpperCase()} (${bitrateKbps} kbps)`,
  );
  audioPaths.push(outPath);

  // Cleanup raw downloaded file
  try {
    fs.unlinkSync(downloadedRawPath);
  } catch {
    // ignore
  }

  const totalSizeBytes = audioPaths.reduce((acc, p) => acc + (fs.existsSync(p) ? fs.statSync(p).size : 0), 0);

  return {
    audioPaths,
    coverHqPath,
    thumbPath,
    durationSeconds,
    bitrateKbps,
    totalSizeBytes,
    sourcePlatform: usedPlatform,
  };
}
