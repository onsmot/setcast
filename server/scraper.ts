import * as cheerio from 'cheerio';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  AudioPlatform,
  GenreOption,
  MediaSource,
  TrackItem,
  TracklistDetails,
  TracklistScrollCursor,
  TracklistSummary,
} from '../shared/types.ts';
import { formatNetworkError } from './cloudDb.ts';
import { getScraperProxyUrl, maskProxyUrl } from './proxyState.ts';

const require = createRequire(import.meta.url);

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const ALLOWED_TRACKLIST_HOSTS = new Set([
  'www.1001tracklists.com',
  '1001tracklists.com',
  '1001.tl',
]);

const CACHE_FILE = path.resolve(process.cwd(), 'data', 'scraper-cache.json');
const LISTING_FRESH_MS = 15 * 60 * 1000;
const DETAILS_FRESH_MS = 2 * 60 * 60 * 1000;
const MIN_REQUEST_GAP_MS = 1800;

interface CacheEntry<T> {
  fetchedAt: number;
  data: T;
}

interface DiskCache {
  listings: Record<string, CacheEntry<TracklistSummary[]>>;
  details: Record<string, CacheEntry<TracklistDetails>>;
  feedArchive?: TracklistSummary[];
  rssFeed?: CacheEntry<TracklistSummary[]>;
  scrollCursors?: Record<string, TracklistScrollCursor>;
}

const memCache: DiskCache = {
  listings: {},
  details: {},
  feedArchive: [],
  rssFeed: undefined,
  scrollCursors: {},
};

let cacheLoaded = false;
let savedGuidCookie = '';
let lastFetchAt = 0;
let fetchQueue: Promise<unknown> = Promise.resolve();
let subpageRateLimitedUntil = 0;

function ensureCacheLoaded(): void {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) as Partial<DiskCache>;
    if (raw.listings && typeof raw.listings === 'object') {
      memCache.listings = raw.listings;
    }
    if (raw.details && typeof raw.details === 'object') {
      const sanitizedDetails: Record<string, CacheEntry<TracklistDetails>> = {};
      for (const [k, entry] of Object.entries(raw.details)) {
        if (entry && entry.data) {
          sanitizedDetails[k] = {
            fetchedAt: entry.fetchedAt,
            data: {
              ...entry.data,
              tracks: sanitizeTracklistCues(entry.data.tracks || []),
            },
          };
        }
      }
      memCache.details = sanitizedDetails;
    }
    if (Array.isArray(raw.feedArchive)) {
      memCache.feedArchive = raw.feedArchive;
    }
    if (raw.rssFeed && Array.isArray(raw.rssFeed.data)) {
      memCache.rssFeed = raw.rssFeed;
    }
    if (raw.scrollCursors && typeof raw.scrollCursors === 'object') {
      memCache.scrollCursors = raw.scrollCursors;
    }
  } catch {
    // ignore corrupt cache
  }
}

function persistCache(): void {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    // Keep at most 30 listings and 80 detail pages on disk
    const listingKeys = Object.keys(memCache.listings).slice(-30);
    const trimmedListings: Record<string, CacheEntry<TracklistSummary[]>> = {};
    for (const k of listingKeys) trimmedListings[k] = memCache.listings[k];

    const detailKeys = Object.keys(memCache.details).slice(-80);
    const trimmedDetails: Record<string, CacheEntry<TracklistDetails>> = {};
    for (const k of detailKeys) trimmedDetails[k] = memCache.details[k];

    memCache.listings = trimmedListings;
    memCache.details = trimmedDetails;
    memCache.feedArchive = (memCache.feedArchive || []).slice(0, 400);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(memCache), 'utf8');
  } catch {
    // ignore cache write failure
  }
}

export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitError';
  }
}

export const GENRE_OPTIONS: GenreOption[] = [
  { slug: '', label: 'Все жанры' },
  { slug: 'melodic-house-techno', label: 'Melodic House & Techno' },
  { slug: 'tech-house', label: 'Tech House' },
  { slug: 'house', label: 'House' },
  { slug: 'techno', label: 'Techno' },
  { slug: 'trance', label: 'Trance' },
  { slug: 'progressive-house', label: 'Progressive House' },
  { slug: 'drum-n-bass', label: 'Drum & Bass' },
  { slug: 'mainstage', label: 'Mainstage' },
  { slug: 'afro-house', label: 'Afro House' },
  { slug: 'deep-house', label: 'Deep House' },
  { slug: 'organic-house-downtempo', label: 'Organic House / Downtempo' },
  { slug: 'minimal-deeptech', label: 'Minimal / Deep Tech' },
  { slug: 'dubstep', label: 'Dubstep' },
  { slug: 'electro', label: 'Electro' },
  { slug: 'hard-dance', label: 'Hard Dance' },
  { slug: 'bass-house', label: 'Bass House' },
];

export function assertSafeTracklistUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Некорректный URL. Укажите ссылку вида https://www.1001tracklists.com/tracklist/...');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Разрешены только HTTP/HTTPS ссылки.');
  }

  if (!ALLOWED_TRACKLIST_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Разрешены только ссылки с домена 1001tracklists.com или 1001.tl.');
  }

  return parsed;
}

export function formatCueSeconds(seconds: number | null): string {
  if (seconds === null || Number.isNaN(seconds) || seconds < 0) {
    return '';
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function parseCueTextToSeconds(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\[\]()]/g, '').trim();
  if (!cleaned) return null;
  if (/^\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const match = cleaned.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  if (match[3] !== undefined) {
    const hrs = Number(match[1]);
    const mins = Number(match[2]);
    const secs = Number(match[3]);
    if (mins >= 60 || secs >= 60) return null;
    return hrs * 3600 + mins * 60 + secs;
  }
  const mins = Number(match[1]);
  const secs = Number(match[2]);
  if (secs >= 60) return null;
  return mins * 60 + secs;
}

export function sanitizeTracklistCues(tracks: TrackItem[]): TrackItem[] {
  const normalized = tracks.map((t) => {
    const parsedFromFormatted =
      t.cueSeconds !== null && Number.isFinite(t.cueSeconds)
        ? t.cueSeconds
        : parseCueTextToSeconds(t.cueFormatted);
    return {
      ...t,
      cueSeconds: parsedFromFormatted,
    };
  });
  const hasAnyPositiveCue = normalized.some((t) => t.cueSeconds !== null && t.cueSeconds > 0);
  return normalized.map((t, index) => {
    const isPlaceholderZero = t.cueSeconds === 0 && (!hasAnyPositiveCue || index > 0);
    const cueSeconds = isPlaceholderZero ? null : t.cueSeconds;
    return {
      ...t,
      cueSeconds,
      cueFormatted: formatCueSeconds(cueSeconds),
    };
  });
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeArtworkUrl(raw: string | undefined): string {
  if (!raw || raw.includes('/images/static/empty.png') || raw.includes('empty.png')) {
    return '';
  }
  if (raw.startsWith('//')) {
    return `https:${raw}`;
  }
  if (raw.startsWith('/')) {
    return `https://www.1001tracklists.com${raw}`;
  }
  return raw;
}

function detectPlatformsFromClasses(htmlFragment: string): AudioPlatform[] {
  const platforms: AudioPlatform[] = [];
  if (htmlFragment.includes('fa-soundcloud')) platforms.push('soundcloud');
  if (htmlFragment.includes('fa-apple') || htmlFragment.includes('with apple')) platforms.push('apple');
  if (
    htmlFragment.includes('fa-youtube') ||
    htmlFragment.includes('with youtube video')
  ) {
    platforms.push('youtube');
  }
  if (htmlFragment.includes('fa-hearthis')) platforms.push('hearthis');
  if (htmlFragment.includes('fa-mixcloud')) platforms.push('mixcloud');
  if (htmlFragment.includes('fa-spotify')) platforms.push('spotify');
  return platforms;
}

function isAntiBotResponse(status: number, html: string): boolean {
  if (status === 403 || status === 206 || status === 429) {
    return true;
  }
  if (
    html.includes('turnstile-container') ||
    html.includes('limited due to overuse') ||
    html.includes('Please wait, you will be forwarded')
  ) {
    return true;
  }
  return false;
}

export function validateProxyUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректный формат прокси. Пример: http://user:pass@ip:port');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Поддерживаются только http:// и https:// прокси.');
  }
  const host = parsed.hostname.toLowerCase();
  
  // Helper to check IPv4 in range 100.64.0.0 - 100.127.255.255 (Tailscale CGNAT 100.64.0.0/10)
  const isTailscaleCgNat = (ip: string): boolean => {
    const parts = ip.split('.').map(Number);
    if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127 && parts[2] >= 0 && parts[2] <= 255 && parts[3] >= 0 && parts[3] <= 255) {
      return true;
    }
    return false;
  };

  const isLocalOrPrivate =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);

  if (isLocalOrPrivate && !isTailscaleCgNat(host)) {
    throw new Error('Локальные и внутренние IP-адреса прокси запрещены.');
  }
  return parsed.toString();
}

export function isTailscaleCgNatHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase();
    const parts = host.split('.').map(Number);
    return (
      parts.length === 4 &&
      parts[0] === 100 &&
      parts[1] >= 64 &&
      parts[1] <= 127 &&
      parts[2] >= 0 &&
      parts[2] <= 255 &&
      parts[3] >= 0 &&
      parts[3] <= 255
    );
  } catch {
    return false;
  }
}

export function clearScraperRateLimit(): void {
  subpageRateLimitedUntil = 0;
}

let cachedProxyKey = '';
let cachedDispatcher: unknown = undefined;

function getProxyDispatcher(): unknown {
  const proxyUrl = getScraperProxyUrl();
  if (!proxyUrl) {
    cachedProxyKey = '';
    cachedDispatcher = undefined;
    return undefined;
  }
  if (proxyUrl !== cachedProxyKey) {
    const safeProxy = validateProxyUrl(proxyUrl);
    const { ProxyAgent } = require('undici') as { ProxyAgent: new (uri: string) => unknown };
    cachedDispatcher = new ProxyAgent(safeProxy);
    cachedProxyKey = proxyUrl;
  }
  return cachedDispatcher;
}

async function throttledFetch1001(targetUrl: string): Promise<{ status: number; finalUrl: string; html: string }> {
  const task = async () => {
    const jitterMs = Math.floor(Math.random() * 400);
    const waitMs = Math.max(0, lastFetchAt + MIN_REQUEST_GAP_MS + jitterMs - Date.now());
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    lastFetchAt = Date.now();

    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: 'https://www.1001tracklists.com/',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Upgrade-Insecure-Requests': '1',
    };
    if (savedGuidCookie) {
      headers.Cookie = savedGuidCookie;
    }

    const dispatcher = getProxyDispatcher();
    const fetchOpts: RequestInit & { dispatcher?: unknown } = {
      headers,
      redirect: 'follow',
    };
    if (dispatcher) {
      fetchOpts.dispatcher = dispatcher;
    }

    let res: Response;
    try {
      res = await fetch(targetUrl, fetchOpts);
    } catch (err) {
      const proxyUrl = getScraperProxyUrl();
      if (dispatcher && proxyUrl) {
        console.warn(
          `[scraper] Proxy ${maskProxyUrl(proxyUrl)} failed for ${targetUrl} (${formatNetworkError(err)}), retrying direct...`,
        );
        try {
          res = await fetch(targetUrl, { headers, redirect: 'follow' });
        } catch (directErr) {
          const wrapped = new Error(
            `Ошибка сети (${targetUrl} via proxy ${maskProxyUrl(proxyUrl)}: ${formatNetworkError(err)}; direct: ${formatNetworkError(directErr)})`,
          );
          (wrapped as any).cause = directErr;
          throw wrapped;
        }
      } else {
        const wrapped = new Error(`Ошибка сети (${targetUrl}): ${formatNetworkError(err)}`);
        (wrapped as any).cause = err;
        throw wrapped;
      }
    }

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/guid=[^;]+/);
      if (m) {
        savedGuidCookie = m[0];
      }
    }

    const html = await res.text();
    return { status: res.status, finalUrl: res.url || targetUrl, html };
  };

  const run = fetchQueue.then(task, task);
  fetchQueue = run.catch(() => {});
  return run;
}

async function throttledPost1001Form(
  targetUrl: string,
  formParams: Record<string, string>,
  refererUrl: string,
): Promise<{ status: number; text: string }> {
  const task = async () => {
    const waitMs = Math.max(0, lastFetchAt + MIN_REQUEST_GAP_MS - Date.now());
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    lastFetchAt = Date.now();

    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: 'https://www.1001tracklists.com',
      Referer: refererUrl,
    };
    if (savedGuidCookie) {
      headers.Cookie = savedGuidCookie;
    }

    const dispatcher = getProxyDispatcher();
    const body = new URLSearchParams(formParams).toString();
    const fetchOpts: RequestInit & { dispatcher?: unknown } = {
      method: 'POST',
      headers,
      body,
      redirect: 'follow',
    };
    if (dispatcher) {
      fetchOpts.dispatcher = dispatcher;
    }

    let res: Response;
    try {
      res = await fetch(targetUrl, fetchOpts);
    } catch (err) {
      const proxyUrl = getScraperProxyUrl();
      if (dispatcher && proxyUrl) {
        console.warn(
          `[scraper] Proxy ${maskProxyUrl(proxyUrl)} failed for POST ${targetUrl} (${formatNetworkError(err)}), retrying direct...`,
        );
        try {
          res = await fetch(targetUrl, {
            method: 'POST',
            headers,
            body,
            redirect: 'follow',
          });
        } catch (directErr) {
          const wrapped = new Error(
            `Ошибка сети (POST ${targetUrl} via proxy ${maskProxyUrl(proxyUrl)}: ${formatNetworkError(err)}; direct: ${formatNetworkError(directErr)})`,
          );
          (wrapped as any).cause = directErr;
          throw wrapped;
        }
      } else {
        const wrapped = new Error(`Ошибка сети (POST ${targetUrl}): ${formatNetworkError(err)}`);
        (wrapped as any).cause = err;
        throw wrapped;
      }
    }
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/guid=[^;]+/);
      if (m) {
        savedGuidCookie = m[0];
      }
    }

    const text = await res.text();
    return { status: res.status, text };
  };

  const run = fetchQueue.then(task, task);
  fetchQueue = run.catch(() => {});
  return run;
}

function extractScrollCursorFromPageHtml(html: string, fallbackType: 'frontpage' | 'genre'): TracklistScrollCursor | undefined {
  const $ = cheerio.load(html);
  const sDiv = $('#sDivTracklists').first();
  const typeAttr = sDiv.attr('data-type');
  const type: 'frontpage' | 'genre' =
    typeAttr === 'genre' || typeAttr === 'frontpage' ? typeAttr : fallbackType;

  let idScrollObject = sDiv.attr('data-id') || '';
  if (!idScrollObject && type === 'genre') {
    const varMatch = html.match(/window\.idScrollObject\s*=\s*["']([^"']+)["']/);
    if (varMatch) idScrollObject = varMatch[1];
  }

  const oItems = sDiv.length ? sDiv.find('.oItm') : $('.oItm');
  const count = oItems.length;
  const lastEl = oItems.last();
  const lastId = lastEl.attr('data-id') || lastEl.attr('id') || '';
  if (!count || !lastId) {
    return undefined;
  }
  return {
    type,
    ...(idScrollObject ? { idScrollObject } : {}),
    pos: count,
    lastId,
    hasMore: true,
  };
}

function extractChunkProgress(fragmentHtml: string): { count: number; lastId: string } {
  const $ = cheerio.load(fragmentHtml);
  const oItems = $('.oItm');
  const items = oItems.length ? oItems : $('div.bItm');
  const count = items.length;
  const lastEl = items.last();
  const lastId = lastEl.attr('data-id') || lastEl.attr('id') || '';
  return { count, lastId };
}

function parseListingHtml(html: string): TracklistSummary[] {
  const $ = cheerio.load(html);
  const results: TracklistSummary[] = [];
  const seenIds = new Set<string>();

  $('div.bItm').each((_, el) => {
    const item = $(el);
    const id = item.attr('data-id') || item.attr('id') || '';
    const linkEl = item.find('.bTitle a').first();
    const href = linkEl.attr('href') || '';
    const title = cleanText(linkEl.text());

    if (!href || !title || !href.includes('/tracklist/')) {
      return;
    }

    const urlIdMatch = href.match(/\/tracklist\/([a-z0-9]+)\//i);
    const safeId = urlIdMatch?.[1] || href.split('/')[2] || id || '';
    if (!safeId || seenIds.has(safeId)) {
      return;
    }
    seenIds.add(safeId);

    const kicker = cleanText(item.find('.bTitle .redTxt').text()) || undefined;
    const date = cleanText(item.find('[title="tracklist date"]').text());
    const duration = cleanText(item.find('[title="play time"]').text());
    const idedRatio = cleanText(item.find('[title="IDed tracks / total tracks"]').text());
    const genres = cleanText(item.find('[title="musicstyle(s)"]').text());

    const imgEl = item.find('img.artM').first();
    const artworkUrl = normalizeArtworkUrl(imgEl.attr('data-src') || imgEl.attr('src'));

    const itemHtml = $.html(el);
    const platforms = detectPlatformsFromClasses(itemHtml);
    const hasDownloadableSource =
      platforms.includes('soundcloud') ||
      platforms.includes('apple') ||
      platforms.includes('youtube') ||
      platforms.includes('hearthis');

    const fullUrl = href.startsWith('http')
      ? href
      : `https://www.1001tracklists.com${href.startsWith('/') ? '' : '/'}${href}`;

    results.push({
      id: safeId,
      url: fullUrl,
      title,
      kicker,
      date,
      duration,
      idedRatio,
      genres,
      artworkUrl,
      platforms,
      hasDownloadableSource,
      audioStatus: hasDownloadableSource ? 'available' : 'none',
    });
  });

  return results;
}

function parseSidebarTracklistsHtml(html: string): TracklistSummary[] {
  const $ = cheerio.load(html);
  const results: TracklistSummary[] = [];
  const seenIds = new Set<string>();

  $('#csLeft .wRow').each((_, el) => {
    const row = $(el);
    const linkEl = row.find('a[href*="/tracklist/"]').first();
    const href = linkEl.attr('href') || '';
    const title = cleanText(linkEl.text());
    if (!href || !title) return;

    const safeId = href.split('/')[2] || '';
    if (!safeId || seenIds.has(safeId)) return;
    seenIds.add(safeId);

    const date = cleanText(row.find('[title="tracklist date"]').text());
    const rowHtml = $.html(el);
    const platforms = detectPlatformsFromClasses(rowHtml);
    const hasDownloadableSource =
      platforms.includes('soundcloud') ||
      platforms.includes('apple') ||
      platforms.includes('youtube') ||
      platforms.includes('hearthis');

    const fullUrl = href.startsWith('http')
      ? href
      : `https://www.1001tracklists.com${href.startsWith('/') ? '' : '/'}${href}`;

    results.push({
      id: safeId,
      url: fullUrl,
      title,
      date,
      duration: '',
      idedRatio: '',
      genres: '',
      artworkUrl: '',
      platforms,
      hasDownloadableSource,
      audioStatus: hasDownloadableSource ? 'available' : 'none',
    });
  });

  return results;
}

function parseRssDescription(desc: string): {
  idedRatio: string;
  duration: string;
  genres: string;
} {
  let rest = cleanText(desc);
  let totalTracks = '';
  let idedRatio = '';
  let duration = '';

  const tracksMatch = rest.match(/^(\d+)\s+Tracks?,\s*/i);
  if (tracksMatch) {
    totalTracks = tracksMatch[1];
    rest = rest.slice(tracksMatch[0].length);
  }

  const fullIdMatch = rest.match(/^full\s+IDed(?:,\s*|$)/i);
  if (fullIdMatch) {
    if (totalTracks) idedRatio = `all/${totalTracks}`;
    rest = rest.slice(fullIdMatch[0].length);
  } else {
    const partialIdMatch = rest.match(/^(\d+)\s+ID'?s(?:,\s*|$)/i);
    if (partialIdMatch) {
      if (totalTracks) {
        const known = Math.max(0, Number(totalTracks) - Number(partialIdMatch[1]));
        idedRatio = `${known}/${totalTracks}`;
      }
      rest = rest.slice(partialIdMatch[0].length);
    }
  }

  const durMatch = rest.match(/^(\d{1,2}:\d{2}(?::\d{2})?)(?:,\s*|$)/);
  if (durMatch) {
    duration = durMatch[1];
    rest = rest.slice(durMatch[0].length);
  }

  return {
    idedRatio,
    duration,
    genres: rest.trim(),
  };
}

function parseRssTracklistsXml(xml: string): TracklistSummary[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const results: TracklistSummary[] = [];
  const seenIds = new Set<string>();

  $('item').each((_, el) => {
    const item = $(el);
    const rawTitle = cleanText(item.find('title').text());
    const link = cleanText(item.find('link').text());
    const desc = cleanText(item.find('description').text());

    if (!rawTitle || !link || !link.includes('/tracklist/')) return;
    const idMatch = link.match(/\/tracklist\/([a-z0-9]+)\//i);
    const safeId = idMatch?.[1] || '';
    if (!safeId || seenIds.has(safeId)) return;
    seenIds.add(safeId);

    const dateMatch = rawTitle.match(/\s+(\d{4}-\d{2}-\d{2})$/);
    const date = dateMatch ? dateMatch[1] : '';
    const title = dateMatch ? rawTitle.slice(0, rawTitle.length - dateMatch[0].length).trim() : rawTitle;
    const parsedDesc = parseRssDescription(desc);

    results.push({
      id: safeId,
      url: link,
      title,
      date,
      duration: parsedDesc.duration,
      idedRatio: parsedDesc.idedRatio,
      genres: parsedDesc.genres,
      artworkUrl: '',
      platforms: [],
      hasDownloadableSource: false,
      audioStatus: 'unknown',
    });
  });

  return results;
}

function inferAudioStatus(item: TracklistSummary): 'available' | 'none' | 'unknown' {
  if (item.audioStatus === 'available' || item.audioStatus === 'none' || item.audioStatus === 'unknown') {
    if (item.audioStatus === 'unknown' && (item.hasDownloadableSource || item.platforms.length > 0)) {
      return item.hasDownloadableSource ? 'available' : 'none';
    }
    return item.audioStatus;
  }
  if (item.hasDownloadableSource) return 'available';
  return 'none';
}

function mergeOneSummary(existing: TracklistSummary, incoming: TracklistSummary): TracklistSummary {
  const existingStatus = inferAudioStatus(existing);
  const incomingStatus = inferAudioStatus(incoming);
  const existingKnown = existingStatus !== 'unknown';
  const incomingKnown = incomingStatus !== 'unknown';

  const useExistingAudio = existingKnown && !incomingKnown;
  const platforms = useExistingAudio
    ? existing.platforms
    : incoming.platforms.length > 0
      ? incoming.platforms
      : existing.platforms;
  const hasDownloadableSource = useExistingAudio
    ? existing.hasDownloadableSource
    : incomingKnown
      ? incoming.hasDownloadableSource
      : existing.hasDownloadableSource;
  const audioStatus: 'available' | 'none' | 'unknown' = useExistingAudio
    ? existingStatus
    : incomingKnown
      ? incomingStatus
      : existingStatus;

  return {
    id: existing.id,
    url: incoming.url || existing.url,
    title: incoming.title || existing.title,
    kicker: incoming.kicker || existing.kicker,
    date: incoming.date || existing.date,
    duration: incoming.duration || existing.duration,
    idedRatio: incoming.idedRatio || existing.idedRatio,
    genres: incoming.genres || existing.genres,
    artworkUrl: incoming.artworkUrl || existing.artworkUrl,
    platforms,
    hasDownloadableSource,
    audioStatus,
  };
}

function mergeSummaryLists(...lists: TracklistSummary[][]): TracklistSummary[] {
  const byId = new Map<string, TracklistSummary>();
  for (const list of lists) {
    for (const item of list) {
      const prev = byId.get(item.id);
      if (prev) {
        byId.set(item.id, mergeOneSummary(prev, item));
      } else {
        byId.set(item.id, { ...item });
      }
    }
  }
  return Array.from(byId.values());
}

function upsertFeedArchive(items: TracklistSummary[], appendOlder = false): TracklistSummary[] {
  ensureCacheLoaded();
  const merged = appendOlder
    ? mergeSummaryLists(memCache.feedArchive || [], items).slice(0, 500)
    : mergeSummaryLists(items, memCache.feedArchive || []).slice(0, 500);
  memCache.feedArchive = merged;
  persistCache();
  return merged;
}

function updateFeedArchiveFromDetails(details: TracklistDetails): void {
  ensureCacheLoaded();
  const platforms = Array.from(new Set(details.mediaSources.map((s) => s.platform)));
  const hasDownloadableSource = details.mediaSources.some((s) => s.downloadable);
  const summaryPatch: TracklistSummary = {
    id: details.id,
    url: details.url,
    title: details.title,
    date: details.date,
    duration: details.duration,
    idedRatio: details.tracks.length > 0 ? `${details.tracks.length}` : '',
    genres: details.genres,
    artworkUrl: details.artworkUrl,
    platforms,
    hasDownloadableSource,
    audioStatus: hasDownloadableSource ? 'available' : 'none',
  };

  const archive = memCache.feedArchive || [];
  const idx = archive.findIndex((item) => item.id === details.id);
  if (idx >= 0) {
    archive[idx] = mergeOneSummary(archive[idx], summaryPatch);
  } else {
    archive.unshift(summaryPatch);
  }
  memCache.feedArchive = archive.slice(0, 250);

  for (const entry of Object.values(memCache.listings)) {
    const lIdx = entry.data.findIndex((item) => item.id === details.id);
    if (lIdx >= 0) {
      entry.data[lIdx] = mergeOneSummary(entry.data[lIdx], summaryPatch);
    }
  }
  if (memCache.rssFeed) {
    const rIdx = memCache.rssFeed.data.findIndex((item) => item.id === details.id);
    if (rIdx >= 0) {
      memCache.rssFeed.data[rIdx] = mergeOneSummary(memCache.rssFeed.data[rIdx], summaryPatch);
    }
  }
}

async function scrapeTracklistListingPage(targetUrl: string): Promise<TracklistSummary[]> {
  ensureCacheLoaded();
  const cached = memCache.listings[targetUrl];
  const isHomepage = targetUrl === 'https://www.1001tracklists.com/';

  if (cached && Date.now() - cached.fetchedAt < LISTING_FRESH_MS) {
    return cached.data;
  }

  if (!isHomepage && Date.now() < subpageRateLimitedUntil) {
    if (cached) return cached.data;
    throw new RateLimitError(
      '1001Tracklists временно ограничил запросы жанров с IP этого сервера (антибот-проверка). Выберите «Все жанры» или укажите прокси в настройках.',
    );
  }

  const { status, html } = await throttledFetch1001(targetUrl);

  if (isAntiBotResponse(status, html)) {
    if (!isHomepage) {
      subpageRateLimitedUntil = Date.now() + 5 * 60 * 1000;
    }
    if (cached) {
      return cached.data;
    }
    throw new RateLimitError(
      isHomepage
        ? `1001Tracklists временно ограничил доступ с IP сервера (HTTP ${status}). Повторите чуть позже.`
        : '1001Tracklists временно ограничил запросы жанров с IP этого сервера (антибот-проверка). Выберите «Все жанры» или укажите прокси в настройках.',
    );
  }

  if (status < 200 || status >= 300) {
    if (cached) return cached.data;
    throw new Error(`1001tracklists.com вернул HTTP ${status}`);
  }

  const results = parseListingHtml(html);
  if (results.length > 0) {
    memCache.listings[targetUrl] = { fetchedAt: Date.now(), data: results };
    const cursor = extractScrollCursorFromPageHtml(html, isHomepage ? 'frontpage' : 'genre');
    if (cursor) {
      if (!memCache.scrollCursors) memCache.scrollCursors = {};
      memCache.scrollCursors[targetUrl] = cursor;
    }
    persistCache();
  } else if (cached) {
    return cached.data;
  }

  return results;
}

export function getListingScrollCursor(genreSlug?: string): TracklistScrollCursor | undefined {
  ensureCacheLoaded();
  const cleanGenre = (genreSlug || '').replace(/[^a-z0-9-]/gi, '');
  const targetUrl = cleanGenre
    ? `https://www.1001tracklists.com/genre/${cleanGenre}/index.html`
    : 'https://www.1001tracklists.com/';
  return memCache.scrollCursors?.[targetUrl];
}

async function fetchRssTracklists(forceRefresh = false): Promise<TracklistSummary[]> {
  ensureCacheLoaded();
  const cached = memCache.rssFeed;
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < LISTING_FRESH_MS) {
    return cached.data;
  }

  try {
    const { status, html } = await throttledFetch1001('https://www.1001tracklists.com/rss/tracklists.xml');
    if (status >= 200 && status < 300 && html.includes('<rss')) {
      const parsed = parseRssTracklistsXml(html);
      if (parsed.length > 0) {
        memCache.rssFeed = { fetchedAt: Date.now(), data: parsed };
        persistCache();
        return parsed;
      }
    }
  } catch {
    // fallback to cached RSS below
  }

  return cached?.data || [];
}

function matchesGenreFilter(item: TracklistSummary, genreSlug: string): boolean {
  if (!genreSlug) return true;
  const opt = GENRE_OPTIONS.find((g) => g.slug === genreSlug);
  const tokens = (opt?.label || genreSlug)
    .toLowerCase()
    .split(/[/,&]+|\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) return true;
  const hay = `${item.genres} ${item.title}`.toLowerCase();
  if (genreSlug === 'melodic-house-techno') {
    return hay.includes('melodic house') || hay.includes('melodic techno');
  }
  if (genreSlug === 'house') {
    return /\bhouse\b/i.test(hay) && !hay.includes('tech house') && !hay.includes('deep house') && !hay.includes('afro house') && !hay.includes('bass house') && !hay.includes('progressive house');
  }
  return tokens.every((tok) => hay.includes(tok));
}

export async function fetchLatestTracklists(options?: {
  genreSlug?: string;
  skipPaginationEnrichment?: boolean;
}): Promise<TracklistSummary[]> {
  ensureCacheLoaded();
  const genreSlug = (options?.genreSlug || '').replace(/[^a-z0-9-]/gi, '');

  if (genreSlug) {
    const rssItems = await fetchRssTracklists().catch(() => [] as TracklistSummary[]);
    const localArchive = mergeSummaryLists(rssItems, memCache.feedArchive || []).filter((item) =>
      matchesGenreFilter(item, genreSlug),
    );

    try {
      const genreUrl = `https://www.1001tracklists.com/genre/${genreSlug}/index.html`;
      let genreItems = await scrapeTracklistListingPage(genreUrl);
      const genreCursor = memCache.scrollCursors?.[genreUrl];
      if (!options?.skipPaginationEnrichment && genreItems.length > 0 && genreItems.length <= 20 && genreCursor?.hasMore && genreCursor.pos <= 20) {
        try {
          const extra = await loadMoreTracklistsFromSite({
            genreSlug,
            onlyAudio: false,
            cursor: genreCursor,
          });
          if (extra.newItems.length > 0) {
            genreItems = mergeSummaryLists(genreItems, extra.newItems);
          }
        } catch {
          // Ignore optional pagination enrichment error
        }
      }
      const merged = mergeSummaryLists(genreItems, localArchive);
      upsertFeedArchive(genreItems);
      return merged;
    } catch (err) {
      if (localArchive.length > 0) {
        return localArchive;
      }
      throw err;
    }
  }

  const [homepageRes, rssRes] = await Promise.allSettled([
    scrapeTracklistListingPage('https://www.1001tracklists.com/'),
    fetchRssTracklists(),
  ]);

  const homeItems = homepageRes.status === 'fulfilled' ? homepageRes.value : [];
  const rssItems = rssRes.status === 'fulfilled' ? rssRes.value : [];

  if (homeItems.length === 0 && rssItems.length === 0 && (memCache.feedArchive || []).length === 0) {
    if (homepageRes.status === 'rejected') {
      throw homepageRes.reason;
    }
    return [];
  }

  let enrichedItems: TracklistSummary[] = [];
  const homeUrl = 'https://www.1001tracklists.com/';
  if (!options?.skipPaginationEnrichment && homeItems.length > 0 && memCache.scrollCursors?.[homeUrl]?.hasMore) {
    const knownWithArtwork = new Set(
      [...homeItems, ...(memCache.feedArchive || [])]
        .filter((item) => Boolean(item.artworkUrl))
        .map((item) => item.id),
    );
    const missingArtworkCount = rssItems.filter((item) => !knownWithArtwork.has(item.id)).length;
    if (missingArtworkCount >= 5 || memCache.scrollCursors[homeUrl].pos <= 20) {
      for (let page = 0; page < 2; page += 1) {
        const cursor = memCache.scrollCursors?.[homeUrl];
        if (!cursor || !cursor.hasMore || cursor.pos >= 55) break;
        try {
          const extra = await loadMoreTracklistsFromSite({
            genreSlug: '',
            onlyAudio: false,
            cursor,
          });
          if (extra.newItems.length === 0) break;
          enrichedItems = mergeSummaryLists(enrichedItems, extra.newItems);
        } catch {
          break;
        }
      }
    }
  }

  const freshMerged = mergeSummaryLists(homeItems, enrichedItems, rssItems);
  return upsertFeedArchive(freshMerged);
}

const DISCOVER_GENRE_SLUGS = [
  'melodic-house-techno',
  'techno',
  'trance',
  'progressive-house',
  'tech-house',
  'house',
];

export async function discoverMoreTracklists(genreSlug?: string): Promise<{
  items: TracklistSummary[];
  addedCount: number;
}> {
  ensureCacheLoaded();
  const beforeIds = new Set((memCache.feedArchive || []).map((i) => i.id));
  const discovered: TracklistSummary[] = [];

  // 1. Fresh RSS feed (up to 50 newest sets)
  const rssItems = await fetchRssTracklists(true);
  discovered.push(...rssItems);

  // 2. Homepage main feed + sidebar "Most Viewed Tracklists"
  try {
    const { status, html } = await throttledFetch1001('https://www.1001tracklists.com/');
    if (status >= 200 && status < 300 && !isAntiBotResponse(status, html)) {
      discovered.push(...parseListingHtml(html), ...parseSidebarTracklistsHtml(html));
    }
  } catch {
    // ignore homepage failure
  }

  // 3. Genre pages if subpages are not rate-limited
  if (Date.now() >= subpageRateLimitedUntil) {
    const targetSlugs = genreSlug
      ? [genreSlug]
      : DISCOVER_GENRE_SLUGS.slice(0, 3);
    for (const slug of targetSlugs) {
      try {
        const items = await scrapeTracklistListingPage(
          `https://www.1001tracklists.com/genre/${slug}/index.html`,
        );
        discovered.push(...items);
      } catch {
        break;
      }
    }
  }

  const archive = upsertFeedArchive(discovered);
  const addedCount = archive.filter((i) => !beforeIds.has(i.id)).length;
  const filtered = genreSlug
    ? archive.filter((item) => matchesGenreFilter(item, genreSlug))
    : archive;

  return { items: filtered, addedCount };
}

export async function loadMoreTracklistsFromSite(options: {
  genreSlug?: string;
  onlyAudio?: boolean;
  cursor?: TracklistScrollCursor | null;
}): Promise<{
  newItems: TracklistSummary[];
  cursor: TracklistScrollCursor;
  hasMore: boolean;
}> {
  ensureCacheLoaded();
  const cleanGenre = (options.genreSlug || '').replace(/[^a-z0-9-]/gi, '');
  const targetUrl = cleanGenre
    ? `https://www.1001tracklists.com/genre/${cleanGenre}/index.html`
    : 'https://www.1001tracklists.com/';

  let cursor: TracklistScrollCursor | undefined = options.cursor || memCache.scrollCursors?.[targetUrl];

  // If no valid cursor or missing session guid cookie, fetch the listing page once to obtain a fresh cursor
  if (!cursor || !cursor.lastId || !savedGuidCookie) {
    const freshCheck = await throttledFetch1001(targetUrl);
    if (isAntiBotResponse(freshCheck.status, freshCheck.html)) {
      throw new RateLimitError(
        cleanGenre
          ? '1001Tracklists временно ограничил запросы жанров с IP этого сервера. Выберите «Все жанры» или укажите прокси.'
          : '1001Tracklists временно ограничил доступ с IP сервера. Повторите чуть позже.',
      );
    }
    if (freshCheck.status >= 200 && freshCheck.status < 300) {
      const parsedPage = parseListingHtml(freshCheck.html);
      if (parsedPage.length > 0) {
        memCache.listings[targetUrl] = { fetchedAt: Date.now(), data: parsedPage };
      }
      const extracted = extractScrollCursorFromPageHtml(freshCheck.html, cleanGenre ? 'genre' : 'frontpage');
      if (!cursor && extracted) {
        cursor = extracted;
      }
    }
  }

  if (!cursor || !cursor.lastId || !cursor.hasMore) {
    return {
      newItems: [],
      cursor: cursor || {
        type: cleanGenre ? 'genre' : 'frontpage',
        pos: 0,
        lastId: '',
        hasMore: false,
      },
      hasMore: false,
    };
  }

  const collected: TracklistSummary[] = [];
  const seenBatchIds = new Set<string>();
  let currentCursor: TracklistScrollCursor = { ...cursor };
  let attempts = 0;
  const maxAttempts = options.onlyAudio ? 2 : 1;

  while (attempts < maxAttempts && currentCursor.hasMore && currentCursor.lastId) {
    attempts += 1;
    const formParams: Record<string, string> = {
      type: currentCursor.type,
      subtype: 'tracklists',
      pos: String(currentCursor.pos),
      id: currentCursor.lastId,
      count: '20',
      width: '1440',
    };
    if (currentCursor.idScrollObject) {
      formParams.idScrollObject = currentCursor.idScrollObject;
    }

    const { status, text } = await throttledPost1001Form(
      'https://www.1001tracklists.com/ajax/get_data.php',
      formParams,
      targetUrl,
    );

    if (isAntiBotResponse(status, text)) {
      throw new RateLimitError(
        '1001Tracklists временно ограничил подгрузку ленты (антибот-проверка). Попробуйте чуть позже.',
      );
    }

    if (status < 200 || status >= 300) {
      throw new Error(`1001tracklists.com вернул HTTP ${status}`);
    }

    let payload: { success?: boolean; data?: string; message?: string; end?: boolean };
    try {
      payload = JSON.parse(text) as { success?: boolean; data?: string; message?: string; end?: boolean };
    } catch {
      throw new Error('1001tracklists.com вернул некорректный ответ при подгрузке');
    }

    if (!payload.success || !payload.data || payload.end) {
      currentCursor = { ...currentCursor, hasMore: false };
      break;
    }

    const parsed = parseListingHtml(payload.data);
    const progress = extractChunkProgress(payload.data);

    if (progress.count === 0 || !progress.lastId || progress.lastId === currentCursor.lastId) {
      currentCursor = { ...currentCursor, hasMore: false };
      break;
    }

    currentCursor = {
      ...currentCursor,
      pos: currentCursor.pos + progress.count,
      lastId: progress.lastId,
      hasMore: true,
    };

    if (parsed.length > 0) {
      upsertFeedArchive(parsed, true);
      for (const item of parsed) {
        if (seenBatchIds.has(item.id)) continue;
        seenBatchIds.add(item.id);
        if (!options.onlyAudio || item.hasDownloadableSource || item.audioStatus === 'unknown') {
          collected.push(item);
        }
      }
    }

    if (collected.length > 0) {
      break;
    }
  }

  if (!memCache.scrollCursors) memCache.scrollCursors = {};
  memCache.scrollCursors[targetUrl] = currentCursor;
  persistCache();

  return {
    newItems: collected,
    cursor: currentCursor,
    hasMore: currentCursor.hasMore,
  };
}

export function splitPerformerAndTitle(fullTitle: string): { performer: string; setTitle: string } {
  const withoutDate = fullTitle.replace(/\s+\d{4}-\d{2}-\d{2}$/, '').trim();
  const sepIdx = withoutDate.indexOf(' - ');
  if (sepIdx > 0) {
    return {
      performer: withoutDate.slice(0, sepIdx).trim(),
      setTitle: withoutDate.slice(sepIdx + 3).trim(),
    };
  }
  return {
    performer: 'Various Artists',
    setTitle: withoutDate,
  };
}

function extractMediaSources($: cheerio.CheerioAPI, rawHtml: string): MediaSource[] {
  const sources: MediaSource[] = [];
  const seenUrls = new Set<string>();

  const addSource = (platform: AudioPlatform, url: string, label: string, downloadable: boolean) => {
    const cleaned = url.trim();
    if (!cleaned || seenUrls.has(cleaned)) return;
    seenUrls.add(cleaned);
    sources.push({ platform, url: cleaned, label, downloadable });
  };

  // 1. Parse iframes
  $('iframe').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || '';
    if (!src) return;

    if (src.includes('w.soundcloud.com/player/')) {
      try {
        const parsed = new URL(src.startsWith('//') ? `https:${src}` : src);
        const scUrl = parsed.searchParams.get('url');
        if (scUrl) {
          addSource('soundcloud', scUrl, 'SoundCloud', true);
        }
      } catch {
        // ignore malformed iframe url
      }
    } else if (src.includes('youtube.com/embed/') || src.includes('youtube-nocookie.com/embed/')) {
      const m = src.match(/embed\/([A-Za-z0-9_-]{11})/);
      if (m) {
        addSource('youtube', `https://www.youtube.com/watch?v=${m[1]}`, 'YouTube', true);
      }
    } else if (src.includes('player-widget.mixcloud.com')) {
      try {
        const parsed = new URL(src.startsWith('//') ? `https:${src}` : src);
        const feed = parsed.searchParams.get('feed');
        if (feed) {
          const mixUrl = feed.startsWith('http') ? feed : `https://www.mixcloud.com${feed}`;
          addSource('mixcloud', mixUrl, 'Mixcloud', true);
        }
      } catch {
        // ignore
      }
    } else if (src.includes('hearthis.at')) {
      addSource('hearthis', src.startsWith('//') ? `https:${src}` : src, 'HearThis.at', true);
    } else if (src.includes('podcasts.apple.com')) {
      const normalized = src
        .replace(/^\/\//, 'https://')
        .replace('embed.podcasts.apple.com', 'podcasts.apple.com');
      addSource('apple', normalized, 'Apple Podcasts', true);
    }
  });

  // 2. Scan raw HTML for SoundCloud API track URLs, YouTube embeds/widgets, or Apple Podcasts embeds
  const scMatches = rawHtml.matchAll(/https?:\/\/api\.soundcloud\.com\/tracks\/\d+/gi);
  for (const m of scMatches) {
    addSource('soundcloud', m[0], 'SoundCloud', true);
  }

  const ytEmbedMatches = rawHtml.matchAll(/https?:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([A-Za-z0-9_-]{11})/gi);
  for (const m of ytEmbedMatches) {
    addSource('youtube', `https://www.youtube.com/watch?v=${m[1]}`, 'YouTube', true);
  }

  const ytWidgetMatches = rawHtml.matchAll(/id="ytWidget_([A-Za-z0-9_-]{11})"/gi);
  for (const m of ytWidgetMatches) {
    addSource('youtube', `https://www.youtube.com/watch?v=${m[1]}`, 'YouTube', true);
  }

  const appleEmbedMatches = rawHtml.matchAll(/https?:\/\/(?:embed\.)?podcasts\.apple\.com\/[^"'\s<]+/gi);
  for (const m of appleEmbedMatches) {
    addSource(
      'apple',
      m[0].replace('embed.podcasts.apple.com', 'podcasts.apple.com'),
      'Apple Podcasts',
      true,
    );
  }

  // 3. Parse #mediaTab1001 external links
  $('#mediaTab1001 a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (!href.startsWith('http')) return;
    if (href.includes('soundcloud.com')) {
      addSource('soundcloud', href, 'SoundCloud', true);
    } else if (href.includes('youtube.com/watch') || href.includes('youtu.be/')) {
      addSource('youtube', href, 'YouTube', true);
    } else if (href.includes('hearthis.at/')) {
      addSource('hearthis', href, 'HearThis.at', true);
    } else if (href.includes('mixcloud.com/')) {
      addSource('mixcloud', href, 'Mixcloud', true);
    } else if (href.includes('podcasts.apple.com/')) {
      addSource('apple', href, 'Apple Podcasts', true);
    } else if (/\.(mp3|m4a)(\?|$)/i.test(href)) {
      addSource('direct', href, 'Direct Audio', true);
    }
  });

  const priority: Record<AudioPlatform, number> = {
    soundcloud: 1,
    apple: 2,
    hearthis: 3,
    direct: 4,
    youtube: 5,
    mixcloud: 6,
    spotify: 7,
  };

  sources.sort((a, b) => priority[a.platform] - priority[b.platform]);
  return sources;
}

export function parseTracklistDetailsHtml(html: string, sourceUrl: string): TracklistDetails {
  const $ = cheerio.load(html);

  const canonicalUrl =
    $('link[rel="canonical"]').attr('href') ||
    $('meta[property="og:url"]').attr('content') ||
    '';
  const resolvedUrl = canonicalUrl.includes('/tracklist/')
    ? assertSafeTracklistUrl(canonicalUrl).toString()
    : assertSafeTracklistUrl(sourceUrl).toString();

  const title =
    cleanText($('meta[property="og:title"]').attr('content') || '') ||
    cleanText($('h1#pageTitle').text()) ||
    cleanText($('title').text());

  if (!title || isAntiBotResponse(200, html)) {
    throw new Error('Вставленный HTML не содержит страницу треклиста (или содержит страницу проверки).');
  }

  const idMatch = resolvedUrl.match(/\/tracklist\/([a-z0-9]+)\//i);
  const id = idMatch?.[1] || Buffer.from(resolvedUrl).toString('base64url').slice(0, 12);

  const ogImage = normalizeArtworkUrl($('meta[property="og:image"]').attr('content'));
  const leftArtwork = normalizeArtworkUrl(
    $('#artworkLeft img').attr('data-src') ||
      $('#artworkLeft img').attr('src') ||
      $('#artworkTop img').attr('data-src') ||
      $('#artworkTop img').attr('src'),
  );
  const artworkUrl = ogImage || leftArtwork;

  let date = '';
  const dateMatch = title.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (dateMatch) {
    date = dateMatch[1];
  } else {
    date = cleanText($('[title="tracklist date"]').first().text());
  }

  const genres = cleanText($('#tl_music_styles').text() || $('[title="musicstyle(s)"]').first().text());
  const duration = cleanText($('[title="play time"]').first().text());

  interface RawParsedTrack {
    position: string;
    cueSeconds: number | null;
    hasExplicitTextCue: boolean;
    title: string;
    label?: string;
  }

  const rawTracks: RawParsedTrack[] = [];
  const rowNodes = $('div.tlpItem, tr.tlpItem');
  const rows = rowNodes.length > 0 ? rowNodes : $('div.tlpTog');

  rows.each((idx, el) => {
    const row = $(el);
    const rowId = row.attr('id') || '';
    const posId = row.attr('data-id') || '';
    const posText =
      cleanText(row.find('[id$="_tracknumber_value"]').first().text()) ||
      String(idx + 1).padStart(2, '0');

    // 1. Check hidden cue_seconds input inside row, by rowId, by data-id, or by row index
    const inputEls = [
      row.find('input[id$="_cue_seconds"], input[id*="cue_seconds"], input[name*="cue_seconds"]').first(),
      rowId ? $(`#${rowId}_cue_seconds`).first() : null,
      posId ? $(`#tlp${posId}_cue_seconds`).first() : null,
      $(`#tlp${idx}_cue_seconds`).first(),
    ];

    let cueFromInput: number | null = null;
    for (const inputEl of inputEls) {
      if (!inputEl || inputEl.length === 0) continue;
      const val = inputEl.attr('value') ?? inputEl.attr('data-value');
      if (val !== undefined && val.trim() !== '') {
        const n = Number(val.trim());
        if (!Number.isNaN(n) && n >= 0) {
          cueFromInput = n;
          break;
        }
      }
    }
    if (cueFromInput === null) {
      const rowDataCueSec = row.attr('data-cue-seconds');
      if (rowDataCueSec && /^\d+$/.test(rowDataCueSec.trim())) {
        cueFromInput = Number(rowDataCueSec.trim());
      }
    }

    // 2. Check visible cue text / attributes inside row (works for Ctrl+U and DevTools DOM HTML)
    let cueFromText: number | null = null;
    const rowDataCue = parseCueTextToSeconds(row.attr('data-cue'));
    if (rowDataCue !== null) {
      cueFromText = rowDataCue;
    } else {
      row
        .find('.cueValueField, [id$="_cue"], [id$="_cue_value"], .cue, .bCue, [data-cue]')
        .each((_, cueNode) => {
          if (cueFromText !== null) return;
          const node = $(cueNode);
          const candidate =
            node.attr('data-cue') ??
            node.attr('value') ??
            cleanText(node.text());
          const parsed = parseCueTextToSeconds(candidate);
          if (parsed !== null) {
            cueFromText = parsed;
          }
        });
    }

    let rawCueNum: number | null = null;
    if (cueFromText !== null && cueFromText > 0) {
      rawCueNum = cueFromText;
    } else if (cueFromInput !== null && cueFromInput > 0) {
      rawCueNum = cueFromInput;
    } else if (cueFromText !== null) {
      rawCueNum = cueFromText;
    } else if (cueFromInput !== null) {
      rawCueNum = cueFromInput;
    }

    let trackName = cleanText(row.find('meta[itemprop="name"]').attr('content') || '');
    if (!trackName) {
      trackName = cleanText(row.find('.trackFormat, .trackValue').first().text());
    }
    if (!trackName) {
      return;
    }

    const rawPub = row.find('meta[itemprop="publisher"]').attr('content') || '';
    const label = rawPub ? cleanText(cheerio.load(rawPub).text()) : undefined;

    rawTracks.push({
      position: posText,
      cueSeconds: rawCueNum,
      hasExplicitTextCue: cueFromText !== null,
      title: trackName,
      label: label || undefined,
    });
  });

  const tracks: TrackItem[] = sanitizeTracklistCues(
    rawTracks.map((t) => ({
      position: t.position,
      cueSeconds: t.cueSeconds,
      cueFormatted: formatCueSeconds(t.cueSeconds),
      title: t.title,
      label: t.label,
    })),
  );

  const mediaSources = extractMediaSources($, html);
  const { performer, setTitle } = splitPerformerAndTitle(title);

  return {
    id,
    url: resolvedUrl,
    title,
    performer,
    setTitle,
    date,
    duration,
    genres,
    artworkUrl,
    tracks,
    mediaSources,
  };
}

export function importTracklistDetailsFromHtml(html: string, providedUrl?: string): TracklistDetails {
  ensureCacheLoaded();
  const $ = cheerio.load(html);
  const extractedUrl =
    $('link[rel="canonical"]').attr('href') ||
    $('meta[property="og:url"]').attr('content') ||
    providedUrl ||
    '';

  if (!extractedUrl.trim()) {
    throw new Error('Не найден адрес треклиста в HTML. Убедитесь, что скопировали весь исходный код страницы.');
  }

  const details = parseTracklistDetailsHtml(html, extractedUrl);
  memCache.details[details.url] = { fetchedAt: Date.now(), data: details };
  if (providedUrl && providedUrl.trim()) {
    try {
      const normalizedProvided = assertSafeTracklistUrl(providedUrl).toString();
      memCache.details[normalizedProvided] = { fetchedAt: Date.now(), data: details };
    } catch {
      // ignore invalid hint
    }
  }
  updateFeedArchiveFromDetails(details);
  persistCache();
  return details;
}

export async function fetchTracklistDetails(
  rawUrl: string,
  options?: { forceRefresh?: boolean },
): Promise<TracklistDetails> {
  ensureCacheLoaded();
  const safeUrl = assertSafeTracklistUrl(rawUrl).toString();
  const forceRefresh = Boolean(options?.forceRefresh);

  const withSanitized = (data: TracklistDetails): TracklistDetails => ({
    ...data,
    tracks: sanitizeTracklistCues(data.tracks || []),
  });

  const cached = memCache.details[safeUrl];
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < DETAILS_FRESH_MS) {
    return withSanitized(cached.data);
  }

  const urlIdMatch = safeUrl.match(/\/tracklist\/([a-z0-9]+)\//i) || safeUrl.match(/^https?:\/\/1001\.tl\/([a-z0-9]+)/i);
  if (!forceRefresh && urlIdMatch) {
    const byId = Object.values(memCache.details).find(
      (entry) =>
        entry.data.id === urlIdMatch[1] &&
        Date.now() - entry.fetchedAt < DETAILS_FRESH_MS,
    );
    if (byId) {
      return withSanitized(byId.data);
    }
  }

  if (Date.now() < subpageRateLimitedUntil) {
    if (cached) return withSanitized(cached.data);
    throw new RateLimitError(
      '1001Tracklists временно ограничил загрузку страниц треклистов с IP сервера (антибот-проверка). Обойти можно через HTML из вашего браузера ниже или через прокси в Настройках.',
    );
  }

  let { status, finalUrl, html } = await throttledFetch1001(safeUrl);

  const isSoftRateLimit = (s: number, body: string) =>
    (s === 429 || body.includes('limited due to overuse')) && !body.includes('turnstile-container');

  if (isSoftRateLimit(status, html)) {
    console.warn(`[scraper] Soft rate limit (HTTP ${status}) for ${safeUrl}; retrying once after 10s...`);
    await new Promise((r) => setTimeout(r, 10_000));
    ({ status, finalUrl, html } = await throttledFetch1001(safeUrl));
  }

  if (isAntiBotResponse(status, html)) {
    subpageRateLimitedUntil = Date.now() + 5 * 60 * 1000;
    if (cached) {
      return withSanitized(cached.data);
    }
    throw new RateLimitError(
      '1001Tracklists временно ограничил загрузку страниц треклистов с IP сервера (антибот-проверка). Обойти можно через HTML из вашего браузера ниже или через прокси в Настройках.',
    );
  }

  if (status < 200 || status >= 300) {
    if (cached) return withSanitized(cached.data);
    throw new Error(`Не удалось загрузить страницу треклиста (HTTP ${status})`);
  }

  assertSafeTracklistUrl(finalUrl);
  const details = parseTracklistDetailsHtml(html, finalUrl);

  memCache.details[safeUrl] = { fetchedAt: Date.now(), data: details };
  if (finalUrl !== safeUrl) {
    memCache.details[finalUrl] = { fetchedAt: Date.now(), data: details };
  }
  updateFeedArchiveFromDetails(details);
  persistCache();

  return details;
}
