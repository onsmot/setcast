import type { ScraperProxyStatus } from '../shared/types.ts';

let runtimeProxyUrl = process.env.TRACKLISTS_PROXY_URL?.trim() || '';

export function getScraperProxyUrl(): string {
  return runtimeProxyUrl || process.env.TRACKLISTS_PROXY_URL?.trim() || '';
}

export function setRuntimeScraperProxyUrl(proxyUrl: string): void {
  runtimeProxyUrl = proxyUrl.trim();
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
