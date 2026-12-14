import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AudioFormat, AudioPlatform, MediaSource } from '../shared/types.ts';
import { formatNetworkError } from './cloudDb.ts';
import { getScraperProxyUrl } from './proxyState.ts';
import { getMixcloudCookiesPath, getYouTubeCookiesPath } from './store.ts';

const execFileAsync = promisify(execFile);

const ROOT_DIR = process.cwd();
const BIN_DIR = path.resolve(ROOT_DIR, 'bin');
export const DOWNLOAD_DIR = path.resolve(ROOT_DIR, 'data', 'downloads');
export const COVERS_DIR = path.resolve(ROOT_DIR, 'data', 'covers');
const YT_DLP_LOCAL_PATH = path.resolve(BIN_DIR, 'yt-dlp');
const YT_DLP_PLUGINS_DIR = path.resolve(BIN_DIR, 'ytdlp-plugins');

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
  'app.hearthis.at',
  'api-v2.hearthis.at',
  'hearthis.app',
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

  let res: Response;
  try {
    res = await fetch(parsed.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0',
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    const wrapped = new Error(`Ошибка загрузки обложки: ${formatNetworkError(err, parsed.toString())}`);
    (wrapped as any).cause = err;
    throw wrapped;
  }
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

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function decodeHtmlAttr(val: string): string {
  return val
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function isSafeExternalHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (isPrivateIpOrLoopback(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function extractHearThisAttributesFromHtml(html: string): {
  streamUrl?: string;
  detailPath?: string;
  trackId?: string;
} {
  const srcMatch = html.match(/data-src="([^"]+)"/i);
  const detailMatch = html.match(/data-detail="([^"]+)"/i);
  const idMatch = html.match(/data-(?:trackid|id)="(\d+)"/i);

  const rawSrc = srcMatch?.[1] ? decodeHtmlAttr(srcMatch[1]) : undefined;
  const streamUrl =
    rawSrc && !rawSrc.includes('preview.hearthis.at') ? isSafeExternalHttpUrl(rawSrc) || undefined : undefined;
  const detailPath = detailMatch?.[1] ? decodeHtmlAttr(detailMatch[1]) : undefined;
  const trackId = idMatch?.[1] || undefined;

  return { streamUrl, detailPath, trackId };
}

async function fetchHearThisEmbedInfo(embedUrl: string): Promise<{
  streamUrl?: string;
  detailPath?: string;
}> {
  const safeUrl = isSafeExternalHttpUrl(embedUrl);
  if (!safeUrl) return {};
  const res = await fetch(safeUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Referer: 'https://hearthis.at/',
      Accept: 'text/html,application/xhtml+xml',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return {};
  const html = await res.text();
  const parsed = extractHearThisAttributesFromHtml(html);
  return {
    streamUrl: parsed.streamUrl,
    detailPath: parsed.detailPath,
  };
}

async function fetchHearThisApiInfo(artistSlugPath: string): Promise<{
  streamUrls: string[];
  permalinkUrl?: string;
  trackId?: string;
}> {
  const cleanPath = artistSlugPath.replace(/^\/+|\/+$/g, '');
  if (!cleanPath || cleanPath.split('/').length < 2) {
    return { streamUrls: [] };
  }
  const apiUrl = `https://api-v2.hearthis.at/${cleanPath}/`;
  const res = await fetch(apiUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'application/json',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return { streamUrls: [] };
  const text = await res.text();
  if (!text || text.trimStart().startsWith('<')) return { streamUrls: [] };

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { streamUrls: [] };
  }

  const streamUrls: string[] = [];
  const pushIfValid = (val: unknown) => {
    if (typeof val !== 'string' || !val.trim()) return;
    const safe = isSafeExternalHttpUrl(val.trim());
    if (safe && !safe.includes('preview.hearthis.at') && !streamUrls.includes(safe)) {
      streamUrls.push(safe);
    }
  };

  if (json.downloadable === '1' || json.downloadable === 1 || json.downloadable === true) {
    pushIfValid(json.download_url);
  }
  pushIfValid(json.stream_url);
  pushIfValid(json.download_url);

  const permalinkUrl =
    typeof json.permalink_url === 'string' ? isSafeExternalHttpUrl(json.permalink_url) || undefined : undefined;
  const trackId =
    typeof json.id === 'string' || typeof json.id === 'number' ? String(json.id) : undefined;

  return { streamUrls, permalinkUrl, trackId };
}

async function resolveHearThisAudioCandidates(rawUrl: string): Promise<{
  streamUrls: string[];
  canonicalPageUrl?: string;
}> {
  const streamUrls: string[] = [];
  let canonicalPageUrl: string | undefined;
  let detailPath: string | undefined;

  const pushUnique = (u?: string) => {
    if (!u) return;
    const safe = isSafeExternalHttpUrl(u);
    if (safe && !safe.includes('preview.hearthis.at') && !streamUrls.includes(safe)) {
      streamUrls.push(safe);
    }
  };

  const embedMatch = rawUrl.match(/hearthis\.at\/embed\/(\d+)/i);
  if (embedMatch) {
    const embedId = embedMatch[1];
    const primaryEmbed: { streamUrl?: string; detailPath?: string } = await fetchHearThisEmbedInfo(
      `https://app.hearthis.at/embed/${embedId}/transparent_black/`,
    ).catch(() => ({}));
    pushUnique(primaryEmbed.streamUrl);
    if (primaryEmbed.detailPath) {
      detailPath = primaryEmbed.detailPath;
    }

    if (!primaryEmbed.streamUrl && !rawUrl.includes('app.hearthis.at/embed/')) {
      const altEmbed: { streamUrl?: string; detailPath?: string } = await fetchHearThisEmbedInfo(rawUrl).catch(
        () => ({}),
      );
      pushUnique(altEmbed.streamUrl);
      if (!detailPath && altEmbed.detailPath) {
        detailPath = altEmbed.detailPath;
      }
    }
  } else {
    try {
      const parsed = new URL(rawUrl);
      const segments = parsed.pathname.split('/').filter(Boolean);
      const reserved = new Set(['embed', 'categories', 'feed', 'search', 'set', 'sets', '_']);
      if (segments.length >= 2 && !reserved.has(segments[0].toLowerCase())) {
        detailPath = `/${segments[0]}/${segments[1]}/`;
      }
    } catch {
      // ignore
    }
  }

  if (detailPath) {
    const normalizedPath = detailPath.startsWith('/') ? detailPath : `/${detailPath}`;
    canonicalPageUrl = `https://hearthis.at${normalizedPath.endsWith('/') ? normalizedPath : `${normalizedPath}/`}`;
    const apiInfo: { streamUrls: string[]; permalinkUrl?: string; trackId?: string } = await fetchHearThisApiInfo(
      normalizedPath,
    ).catch(() => ({ streamUrls: [] as string[] }));
    for (const u of apiInfo.streamUrls) {
      pushUnique(u);
    }
    if (apiInfo.permalinkUrl) {
      canonicalPageUrl = apiInfo.permalinkUrl;
    }
    if (streamUrls.length === 0 && apiInfo.trackId) {
      const embedFallback: { streamUrl?: string; detailPath?: string } = await fetchHearThisEmbedInfo(
        `https://app.hearthis.at/embed/${apiInfo.trackId}/transparent_black/`,
      ).catch(() => ({}));
      pushUnique(embedFallback.streamUrl);
    }
  }

  if (streamUrls.length === 0 && !embedMatch) {
    try {
      const pageRes = await fetch(rawUrl, {
        headers: { 'User-Agent': BROWSER_USER_AGENT },
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const attrs = extractHearThisAttributesFromHtml(html);
        pushUnique(attrs.streamUrl);
        if (streamUrls.length === 0 && attrs.trackId) {
          const embedFallback: { streamUrl?: string; detailPath?: string } = await fetchHearThisEmbedInfo(
            `https://app.hearthis.at/embed/${attrs.trackId}/transparent_black/`,
          ).catch(() => ({}));
          pushUnique(embedFallback.streamUrl);
        }
      }
    } catch {
      // ignore
    }
  }

  return { streamUrls, canonicalPageUrl };
}

async function downloadDirectAudioStream(params: {
  streamUrl: string;
  destPath: string;
  label: string;
  timeoutMs: number;
  onStage?: (stage: 'downloading' | 'transcoding', text: string) => void;
}): Promise<void> {
  const safeUrl = isSafeExternalHttpUrl(params.streamUrl);
  if (!safeUrl) {
    throw new Error('Недопустимый URL аудиопотока');
  }

  let res: Response;
  try {
    res = await fetch(safeUrl, {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Referer: 'https://hearthis.at/',
        Accept: 'audio/*,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (err) {
    const wrapped = new Error(`Ошибка скачивания аудиопотока: ${formatNetworkError(err, safeUrl)}`);
    (wrapped as any).cause = err;
    throw wrapped;
  }

  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} при скачивании аудиопотока`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    throw new Error(`Сервер вернул ${contentType} вместо аудиофайла`);
  }

  const totalBytes = Number.parseInt(res.headers.get('content-length') || '', 10);
  const reader = res.body.getReader();
  const writeStream = fs.createWriteStream(params.destPath);

  let receivedBytes = 0;
  let checkedFirstChunk = false;
  let lastReport = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;

      if (!checkedFirstChunk) {
        checkedFirstChunk = true;
        const headText = Buffer.from(value.slice(0, 64)).toString('utf8').trimStart().toLowerCase();
        if (headText.startsWith('<!doctype') || headText.startsWith('<html')) {
          throw new Error('Вместо аудиопотока получена HTML-страница');
        }
      }

      receivedBytes += value.length;
      if (!writeStream.write(value)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            writeStream.off('error', onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            writeStream.off('drain', onDrain);
            reject(err);
          };
          writeStream.once('drain', onDrain);
          writeStream.once('error', onErr);
        });
      }

      const now = Date.now();
      if (now - lastReport > 700) {
        lastReport = now;
        const mb = (receivedBytes / (1024 * 1024)).toFixed(1);
        if (Number.isFinite(totalBytes) && totalBytes > 0) {
          const pct = Math.min(99, Math.round((receivedBytes / totalBytes) * 100));
          const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
          params.onStage?.('downloading', `Загрузка с ${params.label}: ${pct}% (${mb} / ${totalMb} МБ)`);
        } else {
          params.onStage?.('downloading', `Загрузка с ${params.label}: ${mb} МБ`);
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.end(() => resolve());
      writeStream.on('error', reject);
    });
  } catch (err) {
    writeStream.destroy();
    throw err;
  }

  if (!fs.existsSync(params.destPath) || fs.statSync(params.destPath).size < 64 * 1024) {
    throw new Error('Скачанный аудиофайл слишком мал или повреждён');
  }
}

const YOUTUBE_AUTH_COOKIE_NAMES = new Set([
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

function inspectYouTubeCookiesFile(filePath: string): {
  totalRows: number;
  youtubeRows: number;
  hasAuthCookies: boolean;
} {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let totalRows = 0;
    let youtubeRows = 0;
    let hasAuthCookies = false;

    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let clean = trimmed;
      if (clean.startsWith('#HttpOnly_')) {
        clean = clean.slice('#HttpOnly_'.length);
      } else if (clean.startsWith('#')) {
        continue;
      }
      const cols = clean.split('\t');
      if (cols.length < 6) continue;
      totalRows++;
      const domain = (cols[0] || '').toLowerCase();
      const name = (cols[5] || '').trim();
      if (domain.includes('youtube.com') || domain.includes('google.com')) {
        youtubeRows++;
        if (YOUTUBE_AUTH_COOKIE_NAMES.has(name)) {
          hasAuthCookies = true;
        }
      }
    }

    return { totalRows, youtubeRows, hasAuthCookies };
  } catch {
    return { totalRows: 0, youtubeRows: 0, hasAuthCookies: false };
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

        const isHearThisSource =
          source.platform === 'hearthis' ||
          safeMediaUrl.includes('hearthis.at') ||
          safeMediaUrl.includes('hearthis.app');

        let ytDlpTargetUrl = safeMediaUrl;
        if (isHearThisSource) {
          console.log(`[audioPipeline] Trying direct HearThis.at stream resolution for ${safeMediaUrl}`);
          const resolved = await resolveHearThisAudioCandidates(safeMediaUrl);
          if (resolved.canonicalPageUrl) {
            ytDlpTargetUrl = resolved.canonicalPageUrl;
          }
          for (const streamUrl of resolved.streamUrls) {
            const directPath = resolveSafeDownloadPath(`${safeId}_src.mp3`);
            try {
              await downloadDirectAudioStream({
                streamUrl,
                destPath: directPath,
                label: source.label,
                timeoutMs: params.allowLargeMtproto ? 15 * 60 * 1000 : 5 * 60 * 1000,
                onStage: params.onStage,
              });
              downloadedRawPath = directPath;
              usedPlatform = 'hearthis';
              console.log(`[audioPipeline] Downloaded HearThis.at direct stream cleanly (${streamUrl})`);
              break;
            } catch (directErr) {
              lastErr = directErr instanceof Error ? directErr.message : String(directErr);
              console.warn(`[audioPipeline] HearThis.at direct stream failed (${streamUrl}): ${lastErr}`);
              if (fs.existsSync(directPath)) {
                try {
                  fs.unlinkSync(directPath);
                } catch {
                  // ignore
                }
              }
            }
          }
          if (downloadedRawPath) {
            break;
          }
          console.warn(`[audioPipeline] Falling back to yt-dlp for HearThis.at target: ${ytDlpTargetUrl}`);
        }

        const isYouTubeSource =
          source.platform === 'youtube' ||
          ytDlpTargetUrl.includes('youtube.com') ||
          ytDlpTargetUrl.includes('youtu.be');
        const isMixcloudSource =
          source.platform === 'mixcloud' || ytDlpTargetUrl.includes('mixcloud.com');
        const ytCookiesPath = isYouTubeSource ? getYouTubeCookiesPath() : undefined;
        const mixcloudCookiesPath = isMixcloudSource ? getMixcloudCookiesPath() : undefined;
        const cookieInspection = ytCookiesPath ? inspectYouTubeCookiesFile(ytCookiesPath) : null;
        const proxyUrl = isYouTubeSource || isMixcloudSource ? getScraperProxyUrl() : '';

        if (isYouTubeSource) {
          console.log(
            `[audioPipeline] YouTube download target=${ytDlpTargetUrl} cookies=${
              cookieInspection
                ? `D1 (${cookieInspection.totalRows} rows, ytRows=${cookieInspection.youtubeRows}, auth=${cookieInspection.hasAuthCookies})`
                : 'none'
            } proxy=${proxyUrl ? 'configured' : 'none'}`,
          );
        } else if (isMixcloudSource) {
          console.log(
            `[audioPipeline] Mixcloud download target=${ytDlpTargetUrl} cookies=${
              mixcloudCookiesPath ? 'D1 active' : 'none'
            } proxy=${proxyUrl ? 'configured' : 'none'}`,
          );
        } else {
          console.log(`[audioPipeline] Running yt-dlp for ${source.platform} (${ytDlpTargetUrl})`);
        }

        interface YtDlpStrategy {
          label: string;
          cookiesSourcePath?: string;
          playerClients?: string;
          useProxy: boolean;
        }

        const strategies: YtDlpStrategy[] = isYouTubeSource
          ? [
              {
                label: ytCookiesPath ? 'cookies+mweb,web_safari,web,tv' : 'mweb,web_safari,web,tv',
                cookiesSourcePath: ytCookiesPath,
                playerClients: 'mweb,web_safari,web,tv',
                useProxy: false,
              },
              ...(proxyUrl
                ? [
                    {
                      label: ytCookiesPath
                        ? 'proxy+cookies+mweb,web_safari,web,tv'
                        : 'proxy+mweb,web_safari,web,tv',
                      cookiesSourcePath: ytCookiesPath,
                      playerClients: 'mweb,web_safari,web,tv',
                      useProxy: true,
                    },
                  ]
                : []),
              {
                label: proxyUrl
                  ? 'proxy+mweb,web_safari,android_vr,tv_simply(no-cookies)'
                  : 'mweb,web_safari,android_vr,tv_simply(no-cookies)',
                cookiesSourcePath: undefined,
                playerClients: 'mweb,web_safari,android_vr,tv_simply',
                useProxy: Boolean(proxyUrl),
              },
            ]
          : isMixcloudSource
            ? [
                {
                  label: mixcloudCookiesPath ? 'mixcloud+cookies' : 'mixcloud',
                  cookiesSourcePath: mixcloudCookiesPath,
                  useProxy: false,
                },
                ...(proxyUrl
                  ? [
                      {
                        label: mixcloudCookiesPath ? 'proxy+mixcloud+cookies' : 'proxy+mixcloud',
                        cookiesSourcePath: mixcloudCookiesPath,
                        useProxy: true,
                      },
                    ]
                  : []),
              ]
            : [{ label: source.platform, cookiesSourcePath: undefined, useProxy: false }];

        const hasPluginsDir = fs.existsSync(YT_DLP_PLUGINS_DIR);

        for (let stratIdx = 0; stratIdx < strategies.length; stratIdx++) {
          const strat = strategies[stratIdx];
          let isolatedCookiesPath: string | undefined;
          if (strat.cookiesSourcePath && fs.existsSync(strat.cookiesSourcePath)) {
            const cookieTag = isMixcloudSource ? 'mc' : 'yt';
            isolatedCookiesPath = resolveSafeDownloadPath(
              `${safeId}_${cookieTag}_cookies_${stratIdx}.txt`,
            );
            fs.copyFileSync(strat.cookiesSourcePath, isolatedCookiesPath);
          }

          try {
            let lastPctReport = 0;
            if (stratIdx > 0) {
              console.log(`[audioPipeline] Retrying ${source.platform} with strategy: ${strat.label}`);
              params.onStage?.('downloading', `Повтор ${source.label} (${strat.label})...`);
            }

            const ytDlpArgs = [
              '--no-playlist',
              '--newline',
              '--js-runtimes',
              'node',
              ...(hasPluginsDir ? ['--plugin-dirs', YT_DLP_PLUGINS_DIR] : []),
              ...(isYouTubeSource ? ['--remote-components', 'ejs:github'] : []),
              ...(isMixcloudSource ? ['--user-agent', BROWSER_USER_AGENT] : []),
              ...(strat.playerClients
                ? ['--extractor-args', `youtube:player_client=${strat.playerClients}`]
                : []),
              ...(strat.useProxy && proxyUrl ? ['--proxy', proxyUrl] : []),
              '--concurrent-fragments',
              '12',
              '--socket-timeout',
              '15',
              '--retries',
              '3',
              '--fragment-retries',
              '5',
              ...(isolatedCookiesPath ? ['--cookies', isolatedCookiesPath] : []),
              '-f',
              params.allowLargeMtproto ? 'bestaudio/best' : 'bestaudio[abr<=128]/bestaudio/best',
              '-o',
              outTemplate,
              ytDlpTargetUrl,
            ];

            await runCommand(ytDlpCmd, ytDlpArgs, {
              timeoutMs: params.allowLargeMtproto ? 15 * 60 * 1000 : 5 * 60 * 1000,
              onStdoutLine: (line) => {
                const m = line.match(
                  /\[download\]\s+(\d+(?:\.\d+)?%)\s+of\s+~?\s*([^\s]+)(?:\s+at\s+([^\s]+))?/i,
                );
                if (m) {
                  const now = Date.now();
                  if (now - lastPctReport > 700) {
                    lastPctReport = now;
                    const speed = m[3] ? ` · ${m[3]}` : '';
                    params.onStage?.(
                      'downloading',
                      `Загрузка с ${source.label}: ${m[1]} (${m[2]}${speed})`,
                    );
                  }
                }
              },
            });

            const files = fs
              .readdirSync(DOWNLOAD_DIR)
              .filter(
                (f) => f.startsWith(`${safeId}_src.`) && !f.endsWith('.part') && !f.endsWith('.ytdl'),
              );
            if (files.length > 0) {
              downloadedRawPath = resolveSafeDownloadPath(files[0]);
              usedPlatform = source.platform;
              break;
            }
          } catch (stratErr) {
            lastErr = stratErr instanceof Error ? stratErr.message : String(stratErr);
            const lowerErr = lastErr.toLowerCase();
            const isRetryableError =
              lastErr.includes('Sign in to confirm') ||
              lastErr.includes('HTTP Error 403') ||
              lastErr.includes('LOGIN_REQUIRED') ||
              lowerErr.includes('geo-restricted') ||
              lowerErr.includes('country');
            if (!isRetryableError) {
              throw stratErr;
            }
          } finally {
            if (isolatedCookiesPath && fs.existsSync(isolatedCookiesPath)) {
              try {
                fs.unlinkSync(isolatedCookiesPath);
              } catch {
                // ignore
              }
            }
          }
        }

        if (downloadedRawPath) {
          break;
        }
        if (lastErr) {
          throw new Error(lastErr);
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
    if (lastErr.includes('Sign in to confirm') || lastErr.includes('LOGIN_REQUIRED')) {
      const cookiesPath = getYouTubeCookiesPath();
      const inspection = cookiesPath ? inspectYouTubeCookiesFile(cookiesPath) : null;
      const hasProxy = Boolean(getScraperProxyUrl());
      if (!inspection) {
        cleanErr =
          'YouTube ограничил загрузку с серверного IP (требуются cookies). Загрузите cookies.txt во вкладке «Настройки бота» или выберите сет с SoundCloud / Apple Podcasts.';
      } else if (!inspection.hasAuthCookies) {
        cleanErr =
          `В загруженном cookies.txt (${inspection.totalRows} строк) отсутствуют авторизованные cookie YouTube (LOGIN_INFO/SAPISID/SID). Войдите в аккаунт YouTube в окне Инкогнито, откройте youtube.com/robots.txt, экспортируйте cookies.txt и сразу закройте окно Инкогнито.`;
      } else {
        cleanErr = hasProxy
          ? `YouTube отклонил сессию с IP GitHub Actions даже с авторизованными cookies (${inspection.totalRows} строк) и прокси. Экспортируйте cookies заново в окне Инкогнито (youtube.com/robots.txt) и сразу закройте вкладку, либо проверьте прокси TRACKLISTS_PROXY_URL.`
          : `YouTube отклонил сессию с IP GitHub Actions (Azure), несмотря на загруженные cookies (${inspection.totalRows} строк). Возможны 2 причины: 1) сессия Google была ротирована в открытом браузере (нужен экспорт в Инкогнито через youtube.com/robots.txt с немедленным закрытием окна); 2) IP дата-центра GitHub Actions заблокирован YouTube без резидентского прокси TRACKLISTS_PROXY_URL.`;
      }
    } else if (
      lastErr.toLowerCase().includes('mixcloud') &&
      (lastErr.includes('403') ||
        lastErr.toLowerCase().includes('geo-restricted') ||
        lastErr.toLowerCase().includes('exclusive') ||
        lastErr.toLowerCase().includes('select') ||
        lastErr.toLowerCase().includes('country'))
    ) {
      const hasMcCookies = Boolean(getMixcloudCookiesPath());
      console.warn(
        `[audioPipeline] Mixcloud blocked Azure datacenter IP, region-restricted, or requires Select cookies (cookies=${hasMcCookies ? 'D1 active' : 'none'}): ${lastErr}`,
      );
      cleanErr = hasMcCookies
        ? 'Mixcloud blocked Azure datacenter IP or region-restricted (HTTP 403/Geo-restricted даже с mixcloud_cookies; проверьте подписку Mixcloud Select или TRACKLISTS_PROXY_URL).'
        : 'Mixcloud blocked Azure datacenter IP or requires Mixcloud cookies (HTTP 403/Geo-restricted). Загрузите mixcloud_cookies во вкладке «Настройки бота» или добавьте TRACKLISTS_PROXY_URL.';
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

  const ext = params.format === 'm4a' ? 'm4a' : 'mp3';
  const outPath = resolveSafeDownloadPath(`${safeId}.${ext}`);
  let coverHqPath: string | undefined;
  let thumbPath: string | undefined;
  let transcodeSucceeded = false;

  try {
    const durationSeconds = await probeDurationSeconds(downloadedRawPath);
    const artwork = await prepareArtworkFiles(params.artworkUrl, safeId);
    coverHqPath = artwork.coverHqPath;
    thumbPath = artwork.thumbPath;

    // Standard Bot API upload limit is 50 MB (target 47 MB). MTProto supports up to 2 GB (target 1.95 GB at up to 320 kbps).
    const targetMaxBytes = params.allowLargeMtproto
      ? 1950 * 1024 * 1024
      : 47 * 1024 * 1024;
    const maxSafeKbps = Math.floor((targetMaxBytes * 8) / (durationSeconds * 1000));
    const BITRATE_LADDER = params.allowLargeMtproto
      ? [320, 256, 192, 160, 128, 112, 96, 80, 64, 56, 48, 40, 32, 24]
      : [192, 160, 128, 112, 96, 80, 64, 56, 48, 40, 32, 24];
    const bitrateKbps = BITRATE_LADDER.find((b) => b <= maxSafeKbps) ?? 24;

    const rawStats = fs.statSync(downloadedRawPath);
    const rawMb = (rawStats.size / (1024 * 1024)).toFixed(1);
    const transportLabel = params.allowLargeMtproto ? 'MTProto (<=1.95 GB)' : 'Bot API (<=47 MB)';
    console.log(
      `[audioPipeline] Transcoding ${usedPlatform} raw=${rawMb}MB duration=${durationSeconds}s transport=${transportLabel} target=${ext.toUpperCase()}@${bitrateKbps}kbps`,
    );

    const audioCodecArgs =
      params.format === 'm4a'
        ? ['-c:a', 'aac', '-b:a', `${bitrateKbps}k`, '-movflags', '+faststart']
        : ['-c:a', 'libmp3lame', '-compression_level', '7', '-b:a', `${bitrateKbps}k`, '-id3v2_version', '3'];

    const audioPaths: string[] = [];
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

    const totalSizeBytes = audioPaths.reduce((acc, p) => acc + (fs.existsSync(p) ? fs.statSync(p).size : 0), 0);
    transcodeSucceeded = true;

    return {
      audioPaths,
      coverHqPath,
      thumbPath,
      durationSeconds,
      bitrateKbps,
      totalSizeBytes,
      sourcePlatform: usedPlatform,
    };
  } finally {
    if (downloadedRawPath && fs.existsSync(downloadedRawPath)) {
      try {
        fs.unlinkSync(downloadedRawPath);
      } catch {
        // ignore
      }
    }
    if (!transcodeSucceeded) {
      for (const tempFile of [outPath, coverHqPath, thumbPath]) {
        if (tempFile && fs.existsSync(tempFile)) {
          try {
            fs.unlinkSync(tempFile);
          } catch {
            // ignore
          }
        }
      }
    }
  }
}
