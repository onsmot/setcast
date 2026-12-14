import type { ScraperProxyStatus } from '../shared/types.ts';

let runtimeProxyUrl = process.env.TRACKLISTS_PROXY_URL?.trim() || '';
let runtimeProxyDisabled = false;

export function getScraperProxyUrl(): string {
  if (runtimeProxyDisabled) return '';
  return runtimeProxyUrl || process.env.TRACKLISTS_PROXY_URL?.trim() || '';
}

export function setRuntimeScraperProxyUrl(proxyUrl: string): void {
  const trimmed = proxyUrl.trim();
  if (trimmed) {
    runtimeProxyDisabled = false;
  }
  runtimeProxyUrl = trimmed;
}

export function disableScraperProxyForProcess(): void {
  runtimeProxyDisabled = true;
  runtimeProxyUrl = '';
}

export function maskProxyUrl(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const auth = parsed.username || parsed.password ? '••••••@' : '';
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${auth}${parsed.hostname}${port}`;
  } catch {
    return '••••••';
  }
}

export function getScraperProxyStatus(): ScraperProxyStatus {
  const envProxy = process.env.TRACKLISTS_PROXY_URL?.trim() || '';
  const current = getScraperProxyUrl();
  return {
    configured: Boolean(current),
    fromEnv: Boolean(envProxy && current === envProxy),
    maskedUrl: maskProxyUrl(current),
  };
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const MAX_PROXY_CACHE_ENTRIES = 80;
const proxyResponseCache = new Map<string, CacheEntry<unknown>>();

export function getProxyCache<T>(key: string): T | null {
  const entry = proxyResponseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    proxyResponseCache.delete(key);
    return null;
  }
  // Refresh LRU order
  proxyResponseCache.delete(key);
  proxyResponseCache.set(key, entry);
  return entry.value as T;
}

export function setProxyCache<T>(key: string, value: T, ttlMs = 150_000): void {
  const now = Date.now();
  for (const [k, v] of proxyResponseCache.entries()) {
    if (now > v.expiresAt) {
      proxyResponseCache.delete(k);
    }
  }
  if (proxyResponseCache.has(key)) {
    proxyResponseCache.delete(key);
  }
  while (proxyResponseCache.size >= MAX_PROXY_CACHE_ENTRIES) {
    const oldestKey = proxyResponseCache.keys().next().value;
    if (!oldestKey) break;
    proxyResponseCache.delete(oldestKey);
  }
  proxyResponseCache.set(key, { value, expiresAt: now + ttlMs });
}

export function clearProxyCache(): void {
  proxyResponseCache.clear();
}
