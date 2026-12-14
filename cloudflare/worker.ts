export interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<Array<{ results: T[]; success: boolean }>>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  DB?: D1Database;
  SETCAST_KV?: KVNamespace;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  ALLOWED_CHAT_ID?: string;
  GITHUB_TOKEN: string;
  GITHUB_REPO: string; // format: owner/repo
  GITHUB_WORKFLOW_FILE?: string; // default: setcast-worker.yml
  GITHUB_BRANCH?: string; // default: main
  STATE_SECRET: string;
}

interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  linked_chat_id?: number;
}

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramMessage {
  message_id: number;
  is_automatic_forward?: boolean;
  chat: TelegramChat;
  sender_chat?: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  forward_origin?: {
    chat?: TelegramChat;
    sender_chat?: TelegramChat;
    sender_user?: TelegramUser;
    message_id?: number;
  };
  forward_from_chat?: TelegramChat;
  forward_from_message_id?: number;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

interface TrackItem {
  position: string;
  cueSeconds: number | null;
  cueFormatted: string;
  title: string;
  label?: string;
}

interface TelegramTracklistTarget {
  chatId: string;
  placement: 'audio_caption' | 'messages';
  messageIds: number[];
  replyToMessageId?: number;
}

interface PublishedRecord {
  id: string;
  tracklistId: string;
  tracklistUrl: string;
  title: string;
  performer: string;
  genres: string;
  date?: string;
  artworkUrl: string;
  format: 'mp3' | 'm4a';
  bitrateKbps: number;
  fileSizeBytes: number;
  durationSeconds: number;
  trackCount: number;
  sourcePlatform: string;
  publishMode?: 'photo_then_audio' | 'audio_with_tracklist' | 'audio_only';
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

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

let d1SchemaReady = false;

async function ensureD1Schema(db: D1Database): Promise<void> {
  if (d1SchemaReady) return;
  try {
    await db.batch([
      db.prepare(
        'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      ),
      db.prepare(
        'CREATE TABLE IF NOT EXISTS history (tracklist_id TEXT PRIMARY KEY, data TEXT NOT NULL, published_at TEXT NOT NULL)',
      ),
      db.prepare(
        'CREATE TABLE IF NOT EXISTS tracked_releases (tracklist_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)',
      ),
      db.prepare(
        'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, tracklist_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
      ),
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_jobs_tracklist_id ON jobs(tracklist_id)',
      ),
      db.prepare(
        'CREATE TABLE IF NOT EXISTS seen_tracklists (tracklist_id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL, is_exclusive INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1, last_error TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL)',
      ),
      db.prepare(
        'CREATE TABLE IF NOT EXISTS telegram_forwards (forward_key TEXT PRIMARY KEY, discussion_chat_id INTEGER NOT NULL, discussion_message_id INTEGER NOT NULL, created_at INTEGER NOT NULL)',
      ),
    ]);
    d1SchemaReady = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`D1 schema initialization failed: ${msg}. Убедитесь, что база D1 создана и привязана в Cloudflare.`);
  }
}

function normalizeChatIdKey(id: string | number): string {
  return String(id).replace(/^(-100|-|@)/, '');
}

function normalizeGitHubRepo(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorizedBearer(request: Request, expectedSecret: string | undefined): boolean {
  if (!expectedSecret) return false;
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  return constantTimeEqual(auth.slice(7).trim(), expectedSecret);
}

async function telegramApi<T = unknown>(
  botToken: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: T;
    description?: string;
  };
  if (!res.ok || !json.ok) {
    throw new Error(`Telegram API (${method}): ${json.description || `HTTP ${res.status}`}`);
  }
  return json.result as T;
}

async function sendTelegramMessage(
  botToken: string,
  chatId: number | string,
  text: string,
): Promise<void> {
  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
}

async function dispatchGitHubWorkflow(
  env: Env,
  inputs: {
    mode: 'poll' | 'single';
    tracklist_url?: string;
    notify_chat_id?: string;
    format?: string;
    publish_mode?: string;
    custom_audio_url?: string;
  },
): Promise<{ ok: boolean; status: number; detail?: string }> {
  const repo = normalizeGitHubRepo(env.GITHUB_REPO || '');
  const workflowFile = (env.GITHUB_WORKFLOW_FILE || 'setcast-worker.yml').trim();
  const branch = (env.GITHUB_BRANCH || 'main').trim();
  if (!repo || !repo.includes('/')) {
    return {
      ok: false,
      status: 400,
      detail: `Некорректная переменная GITHUB_REPO («${env.GITHUB_REPO || ''}»). Укажите в формате owner/repo, например onsmot/setcast.`,
    };
  }
  if (!env.GITHUB_TOKEN) {
    return {
      ok: false,
      status: 500,
      detail: 'Переменная GITHUB_TOKEN не задана в Cloudflare Worker Secrets.',
    };
  }

  const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;

  const cleanInputs: Record<string, string> = {
    mode: inputs.mode,
  };
  if (inputs.tracklist_url) cleanInputs.tracklist_url = inputs.tracklist_url;
  if (inputs.notify_chat_id) cleanInputs.notify_chat_id = inputs.notify_chat_id;
  if (inputs.format) cleanInputs.format = inputs.format;
  if (inputs.publish_mode) cleanInputs.publish_mode = inputs.publish_mode;
  if (inputs.custom_audio_url) cleanInputs.custom_audio_url = inputs.custom_audio_url;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'SetCast-Cloudflare-Worker',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      ref: branch,
      inputs: cleanInputs,
    }),
  });

  if (res.status === 204 || res.ok) {
    return { ok: true, status: res.status };
  }
  const detail = await res.text().catch(() => '');
  return { ok: false, status: res.status, detail: detail.slice(0, 300) };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function genreHashtags(genres: string): string {
  if (!genres) return '';
  return genres
    .split(/[,/]/)
    .map((g) => g.trim().replace(/[^a-zA-Z0-9а-яА-ЯёЁ]/g, ''))
    .filter(Boolean)
    .slice(0, 4)
    .map((g) => `#${g}`)
    .join(' ');
}

function formatTrackPrefix(tr: TrackItem, index: number): string {
  if (tr.cueFormatted) return tr.cueFormatted;
  const cleaned = (tr.position || '').trim().replace(/\.$/, '');
  if (!cleaned) return `${String(index + 1).padStart(2, '0')}.`;
  if (/^\d+$/.test(cleaned)) return `${cleaned}.`;
  return cleaned;
}

function buildPostTextsWorker(
  details: { url: string; date: string; genres: string; tracks: TrackItem[] },
  settings: { includeGenresHashtags: boolean; includeSourceLink: boolean; customFooter: string },
): { headerHtml: string; tracklistHtml: string; fullCaptionHtml: string } {
  const lines: string[] = [];
  if (settings.includeGenresHashtags && details.genres) {
    const tags = genreHashtags(details.genres);
    if (tags) lines.push(tags);
  }
  const metaFooterParts: string[] = [];
  if (details.date) metaFooterParts.push(escapeHtml(details.date));
  if (settings.includeSourceLink) {
    metaFooterParts.push(`<a href="${escapeHtml(details.url)}">1001Tracklists</a>`);
  }
  if (settings.customFooter.trim()) {
    metaFooterParts.push(escapeHtml(settings.customFooter.trim()));
  }
  if (metaFooterParts.length > 0) lines.push(metaFooterParts.join(' · '));

  const headerHtml = lines.join('\n');
  const trackLines: string[] = [];
  if (details.tracks.length > 0) {
    trackLines.push('<b>Треклист:</b>');
    details.tracks.forEach((tr, idx) => {
      trackLines.push(`${escapeHtml(formatTrackPrefix(tr, idx))} ${escapeHtml(tr.title)}`);
    });
  }
  const tracklistHtml = trackLines.join('\n');
  const fullCaptionHtml = [headerHtml, tracklistHtml].filter(Boolean).join('\n\n');
  return { headerHtml, tracklistHtml, fullCaptionHtml };
}

function compactTracksTextWorker(text: string, maxHtmlLen = 1010): { compactedText: string } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { compactedText: text };

  const cleanedLines = lines.map((line) => {
    const cueMatch = line.match(/^([\[(]?\d{1,3}:\d{2}(?::\d{2})?[\])]?)\s+(.+)$/);
    const numMatch = line.match(/^(\d{1,3}[.)])\s+(.+)$/);
    const prefix = cueMatch ? cueMatch[1] : numMatch ? numMatch[1] : '';
    let title = cueMatch ? cueMatch[2].trim() : numMatch ? numMatch[2].trim() : line;
    title = title
      .replace(/\s*\((?:Original|Extended|Club|Vocal|Dub|Radio|Album|Remastered|12")\s+Mix\)/gi, '')
      .replace(/\s*-\s*(?:Original|Extended|Club|Vocal|Dub|Radio|Album)\s+Mix$/gi, '')
      .replace(/\s*\[(?:1001Tracklists|Exclusive|World Premiere|Free Download)\]/gi, '')
      .replace(/\s*\((?:feat\.|ft\.)\s*([^)]+)\)/gi, ' ft. $1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return prefix ? `${prefix} ${title}` : title;
  });

  const getHtmlLen = (trackLines: string[]) => {
    const hasHeader = trackLines.some((l) => l.includes('Треклист:'));
    return hasHeader
      ? trackLines.join('\n').length
      : ['<b>Треклист:</b>', ...trackLines].join('\n').length;
  };

  if (getHtmlLen(cleanedLines) <= maxHtmlLen) {
    return { compactedText: cleanedLines.join('\n') };
  }

  let bestK = cleanedLines.length;
  for (let k = cleanedLines.length - 1; k >= 1; k--) {
    const omitted = cleanedLines.length - k;
    const suffix = `...и ещё ${omitted} ${omitted === 1 ? 'трек' : omitted < 5 ? 'трека' : 'треков'}`;
    if (getHtmlLen([...cleanedLines.slice(0, k), suffix]) <= maxHtmlLen) {
      bestK = k;
      break;
    }
  }
  const omitted = cleanedLines.length - bestK;
  const suffix = `...и ещё ${omitted} ${omitted === 1 ? 'трек' : omitted < 5 ? 'трека' : 'треков'}`;
  return { compactedText: [...cleanedLines.slice(0, bestK), suffix].join('\n') };
}

function splitTelegramChunksWorker(text: string, maxLen = 4000): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    if ((current + '\n' + line).length > maxLen) {
      if (current) chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function parseTelegramTargetInputWorker(rawInput: string): {
  chatId?: string;
  messageId: number;
  isDiscussionComment: boolean;
} {
  const input = rawInput.trim();
  if (/^\d+$/.test(input)) {
    return { messageId: Number(input), isDiscussionComment: false };
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Неверный формат ссылки на сообщение Telegram.');
  }
  const commentParam = url.searchParams.get('comment');
  if (commentParam && /^\d+$/.test(commentParam)) {
    return { messageId: Number(commentParam), isDiscussionComment: true };
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'c' && parts.length >= 3 && /^\d+$/.test(parts[1])) {
    const msgIdStr = parts[parts.length - 1];
    if (/^\d+$/.test(msgIdStr)) {
      return { chatId: `-100${parts[1]}`, messageId: Number(msgIdStr), isDiscussionComment: false };
    }
  }
  if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) {
    return { chatId: `@${parts[0]}`, messageId: Number(parts[parts.length - 1]), isDiscussionComment: false };
  }
  throw new Error('Не удалось извлечь ID сообщения из ссылки Telegram.');
}

async function safeEditCaptionWorker(
  token: string,
  chatId: string,
  messageId: number,
  caption: string,
): Promise<void> {
  try {
    await telegramApi(token, 'editMessageCaption', {
      chat_id: chatId,
      message_id: messageId,
      caption: caption.slice(0, 1024),
      parse_mode: 'HTML',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('message is not modified')) {
      throw err;
    }
  }
}

async function safeEditTextWorker(
  token: string,
  chatId: string,
  messageId: number,
  text: string,
): Promise<boolean> {
  try {
    await telegramApi(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes('message is not modified')) {
      return true;
    }
    throw err;
  }
}

async function replacePhotoCoverWorker(
  token: string,
  chatId: string,
  photoMsgId: number,
  customArtworkUrl: string,
  headerHtml: string,
): Promise<void> {
  const mediaPayload: Record<string, unknown> = {
    type: 'photo',
    media: customArtworkUrl.startsWith('data:image/') ? 'attach://photo' : customArtworkUrl,
  };
  if (headerHtml) {
    mediaPayload.caption = headerHtml.slice(0, 1024);
    mediaPayload.parse_mode = 'HTML';
  }

  if (customArtworkUrl.startsWith('data:image/')) {
    const commaIdx = customArtworkUrl.indexOf(',');
    if (commaIdx === -1) throw new Error('Некорректный data URL обложки');
    const meta = customArtworkUrl.slice(5, commaIdx);
    const mime = meta.split(';')[0] || 'image/jpeg';
    const binary = atob(customArtworkUrl.slice(commaIdx + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('message_id', String(photoMsgId));
    form.append('media', JSON.stringify(mediaPayload));
    form.append('photo', new Blob([bytes], { type: mime }), 'cover.jpg');
    const res = await fetch(`https://api.telegram.org/bot${token}/editMessageMedia`, {
      method: 'POST',
      body: form,
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || !json.ok) {
      throw new Error(`Telegram API (editMessageMedia): ${json.description || `HTTP ${res.status}`}`);
    }
    return;
  }

  await telegramApi(token, 'editMessageMedia', {
    chat_id: chatId,
    message_id: photoMsgId,
    media: mediaPayload,
  });
}

function requireD1(env: Env): D1Database | Response {
  if (!env.DB) {
    return jsonResponse(
      { error: 'Cloudflare D1 binding "DB" не подключён в настройках Worker (Settings → Bindings).' },
      503,
    );
  }
  return env.DB;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({
        ok: true,
        service: 'setcast-cf-worker',
        d1: Boolean(env.DB),
        kv: Boolean(env.SETCAST_KV),
        telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN),
        githubConfigured: Boolean(env.GITHUB_TOKEN && env.GITHUB_REPO),
        githubRepo: normalizeGitHubRepo(env.GITHUB_REPO || ''),
        githubBranch: (env.GITHUB_BRANCH || 'main').trim(),
        githubWorkflow: (env.GITHUB_WORKFLOW_FILE || 'setcast-worker.yml').trim(),
      });
    }

    // GitHub Actions dispatch & live runs API (called directly by Web UI)
    if (url.pathname.startsWith('/actions/')) {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      if (request.method === 'POST' && url.pathname === '/actions/dispatch') {
        const body = (await request.json().catch(() => ({}))) as {
          mode?: 'poll' | 'single';
          tracklist_url?: string;
          notify_chat_id?: string;
          format?: string;
          publish_mode?: string;
          custom_audio_url?: string;
          job?: {
            id?: string;
            tracklistId?: string;
            status?: string;
            createdAt?: string;
            updatedAt?: string;
          };
        };
        const mode = body.mode === 'single' ? 'single' : 'poll';
        if (mode === 'single' && !body.tracklist_url?.trim()) {
          return jsonResponse({ error: 'tracklist_url обязателен для режима single.' }, 400);
        }

        const dispatched = await dispatchGitHubWorkflow(env, {
          mode,
          tracklist_url: body.tracklist_url?.trim(),
          notify_chat_id: body.notify_chat_id?.trim() || env.ALLOWED_CHAT_ID?.trim(),
          format: body.format,
          publish_mode: body.publish_mode,
          custom_audio_url: body.custom_audio_url?.trim(),
        });

        if (!dispatched.ok) {
          return jsonResponse(
            {
              error: `Ошибка запуска GitHub Actions (HTTP ${dispatched.status}): ${dispatched.detail || 'проверьте GITHUB_TOKEN и права actions:write'}`,
            },
            dispatched.status >= 400 ? dispatched.status : 502,
          );
        }

        if (body.job?.id && env.DB) {
          await ensureD1Schema(env.DB);
          const now = new Date().toISOString();
          await env.DB.prepare(
            'INSERT OR REPLACE INTO jobs (id, tracklist_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
            .bind(
              body.job.id,
              body.job.tracklistId || '',
              body.job.status || 'queued',
              JSON.stringify(body.job),
              body.job.createdAt || now,
              body.job.updatedAt || now,
            )
            .run();
        }

        return jsonResponse({
          ok: true,
          mode,
          repo: normalizeGitHubRepo(env.GITHUB_REPO || ''),
          workflowFile: (env.GITHUB_WORKFLOW_FILE || 'setcast-worker.yml').trim(),
          branch: (env.GITHUB_BRANCH || 'main').trim(),
        });
      }

      if (request.method === 'GET' && url.pathname === '/actions/runs') {
        const repo = normalizeGitHubRepo(env.GITHUB_REPO || '');
        const workflowFile = (env.GITHUB_WORKFLOW_FILE || 'setcast-worker.yml').trim();
        if (!repo || !repo.includes('/')) {
          return jsonResponse({ error: 'GITHUB_REPO не настроен в Cloudflare Worker.' }, 400);
        }
        if (!env.GITHUB_TOKEN) {
          return jsonResponse({ error: 'GITHUB_TOKEN не настроен в Cloudflare Worker.' }, 500);
        }
        const ghUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=10`;
        const ghRes = await fetch(ghUrl, {
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'SetCast-Cloudflare-Worker',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        });
        if (!ghRes.ok) {
          const detail = await ghRes.text().catch(() => '');
          return jsonResponse(
            { error: `GitHub API error (HTTP ${ghRes.status}): ${detail.slice(0, 200)}` },
            ghRes.status,
          );
        }
        const ghJson = (await ghRes.json()) as {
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
        return jsonResponse({
          ok: true,
          repo,
          workflowFile,
          runs: (ghJson.workflow_runs || []).map((r) => ({
            id: r.id,
            name: r.display_title || r.name || workflowFile,
            status: r.status,
            conclusion: r.conclusion,
            event: r.event,
            htmlUrl: r.html_url,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          })),
        });
      }

      return jsonResponse({ error: 'Not found' }, 404);
    }

    // Telegram Bot status & post edit/delete API (runs on Cloudflare Edge, called directly from Web UI)
    if (url.pathname.startsWith('/telegram/')) {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const dbOrErr = requireD1(env);
      if (dbOrErr instanceof Response) return dbOrErr;
      const db = dbOrErr;
      await ensureD1Schema(db);

      const token = (env.TELEGRAM_BOT_TOKEN || '').trim();

      if (request.method === 'GET' && url.pathname === '/telegram/status') {
        const metaRow = await db
          .prepare("SELECT value FROM settings WHERE key = 'telegram_meta'")
          .first<{ value: string }>();
        const meta = parseJsonSafe<{
          channelId?: string;
          botUsername?: string;
          channelTitle?: string;
          linkedChatId?: string;
        }>(metaRow?.value, {});

        if (!token) {
          return jsonResponse({
            config: {
              configured: false,
              fromEnv: false,
              maskedToken: '',
              channelId: meta.channelId || env.ALLOWED_CHAT_ID || '',
              connectionError: 'TELEGRAM_BOT_TOKEN не задан в Cloudflare Worker Secrets.',
            },
          });
        }

        try {
          const me = await telegramApi<{ username?: string }>(token, 'getMe', {});
          const targetChannel = meta.channelId || env.ALLOWED_CHAT_ID?.trim() || '';
          let channelTitle = meta.channelTitle || '';
          let resolvedChannelId = targetChannel;
          let linkedChatId = meta.linkedChatId;
          let connectionError: string | undefined;

          if (targetChannel) {
            try {
              const chat = await telegramApi<TelegramChat>(token, 'getChat', {
                chat_id: targetChannel,
              });
              resolvedChannelId = String(chat.id);
              channelTitle = chat.title || chat.username || resolvedChannelId;
              linkedChatId = chat.linked_chat_id ? String(chat.linked_chat_id) : undefined;
            } catch (err) {
              connectionError = err instanceof Error ? err.message : String(err);
            }
          }

          return jsonResponse({
            config: {
              configured: Boolean(token && resolvedChannelId),
              fromEnv: true,
              maskedToken: 'Cloudflare Secret',
              channelId: resolvedChannelId,
              botUsername: me.username,
              channelTitle,
              linkedChatId,
              connectionError,
            },
          });
        } catch (err) {
          return jsonResponse({
            config: {
              configured: false,
              fromEnv: true,
              maskedToken: 'Cloudflare Secret',
              channelId: meta.channelId || '',
              connectionError: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }

      if (request.method === 'POST' && url.pathname === '/telegram/verify') {
        if (!token) {
          return jsonResponse(
            { error: 'TELEGRAM_BOT_TOKEN не задан в Cloudflare Worker Secrets.' },
            400,
          );
        }
        const body = (await request.json().catch(() => ({}))) as { channelId?: string };
        const channelIdInput = (body.channelId || '').trim();
        if (!channelIdInput) {
          return jsonResponse({ error: 'Укажите @username или -100... ID канала.' }, 400);
        }
        const me = await telegramApi<{ username?: string }>(token, 'getMe', {});
        const chat = await telegramApi<TelegramChat>(token, 'getChat', { chat_id: channelIdInput });
        const meta = {
          channelId: String(chat.id),
          botUsername: me.username || '',
          channelTitle: chat.title || chat.username || String(chat.id),
          linkedChatId: chat.linked_chat_id ? String(chat.linked_chat_id) : undefined,
        };
        await db
          .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('telegram_meta', ?)")
          .bind(JSON.stringify(meta))
          .run();

        // Ensure Telegram sends is_automatic_forward updates to this Worker so comments without timecodes attach to channel posts
        let webhookOk = false;
        try {
          const webhookUrl = `${url.origin}/webhook`;
          await telegramApi(token, 'setWebhook', {
            url: webhookUrl,
            ...(env.TELEGRAM_WEBHOOK_SECRET ? { secret_token: env.TELEGRAM_WEBHOOK_SECRET } : {}),
            allowed_updates: ['message'],
          });
          webhookOk = true;
        } catch {
          webhookOk = false;
        }

        return jsonResponse({
          config: {
            configured: true,
            fromEnv: true,
            maskedToken: 'Cloudflare Secret',
            ...meta,
          },
          verified: {
            botUsername: meta.botUsername,
            channelTitle: meta.channelTitle,
            webhookRegistered: webhookOk,
          },
        });
      }

      if (request.method === 'POST' && url.pathname === '/telegram/delete-post') {
        const body = (await request.json().catch(() => ({}))) as {
          tracklistId?: string;
          deleteFromTelegram?: boolean;
        };
        const tracklistId = (body.tracklistId || '').trim();
        if (!tracklistId) return jsonResponse({ error: 'Missing tracklistId' }, 400);

        const row = await db
          .prepare('SELECT data FROM history WHERE tracklist_id = ?')
          .bind(tracklistId)
          .first<{ data: string }>();
        const record = parseJsonSafe<PublishedRecord | null>(row?.data, null);

        let deletedTelegramCount = 0;
        let telegramWarning: string | undefined;

        if (body.deleteFromTelegram && record) {
          const metaRow = await db
            .prepare("SELECT value FROM settings WHERE key = 'telegram_meta'")
            .first<{ value: string }>();
          const meta = parseJsonSafe<{ channelId?: string }>(metaRow?.value, {});
          const targetChannel = record.telegramChannelId || meta.channelId || env.ALLOWED_CHAT_ID?.trim() || '';

          if (!token || !targetChannel) {
            telegramWarning =
              'Запись удалена из истории, но сообщения в Telegram не удалены: не заданы TELEGRAM_BOT_TOKEN или ID канала.';
          } else {
            const targets: Array<{ chatId: string; messageId: number }> = [];
            const seenKeys = new Set<string>();
            const addTarget = (cId: string | undefined, mId: number | undefined) => {
              if (!cId || !mId) return;
              const key = `${cId}:${mId}`;
              if (seenKeys.has(key)) return;
              seenKeys.add(key);
              targets.push({ chatId: cId, messageId: mId });
            };

            addTarget(targetChannel, record.telegramPhotoMessageId);
            addTarget(targetChannel, record.telegramAudioMessageId);
            addTarget(targetChannel, record.telegramMessageId);
            for (const msgId of record.telegramTracklistTarget?.messageIds || []) {
              addTarget(record.telegramTracklistTarget?.chatId, msgId);
            }

            for (const t of targets) {
              try {
                await telegramApi(token, 'deleteMessage', {
                  chat_id: t.chatId,
                  message_id: t.messageId,
                });
                deletedTelegramCount++;
              } catch {
                // ignore already deleted or >48h
              }
            }
            if (targets.length > 0 && deletedTelegramCount === 0) {
              telegramWarning =
                'Запись удалена из истории (сообщения в Telegram уже удалены или старше 48 часов).';
            }
          }
        }

        await db.batch([
          db.prepare('DELETE FROM history WHERE tracklist_id = ?').bind(tracklistId),
          db.prepare('DELETE FROM tracked_releases WHERE tracklist_id = ?').bind(tracklistId),
          db
            .prepare(
              "DELETE FROM jobs WHERE tracklist_id = ? AND status IN ('completed', 'failed')",
            )
            .bind(tracklistId),
        ]);

        return jsonResponse({
          ok: true,
          deletedTelegramCount,
          telegramWarning,
        });
      }

      if (request.method === 'POST' && url.pathname === '/telegram/update-post') {
        if (!token) {
          return jsonResponse(
            { error: 'TELEGRAM_BOT_TOKEN не задан в Cloudflare Worker Secrets.' },
            400,
          );
        }
        const body = (await request.json().catch(() => ({}))) as {
          tracklistId?: string;
          tracks?: TrackItem[];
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
        };
        const tracklistId = (body.tracklistId || '').trim();
        if (!tracklistId) return jsonResponse({ error: 'Missing tracklistId' }, 400);

        const row = await db
          .prepare('SELECT data FROM history WHERE tracklist_id = ?')
          .bind(tracklistId)
          .first<{ data: string }>();
        const record = parseJsonSafe<PublishedRecord | null>(row?.data, null);
        if (!record) {
          return jsonResponse({ error: 'Запись о публикации не найдена в D1.' }, 404);
        }

        const metaRow = await db
          .prepare("SELECT value FROM settings WHERE key = 'telegram_meta'")
          .first<{ value: string }>();
        const meta = parseJsonSafe<{ channelId?: string }>(metaRow?.value, {});
        const channelId = record.telegramChannelId || meta.channelId || env.ALLOWED_CHAT_ID?.trim() || '';
        if (!channelId) {
          return jsonResponse({ error: 'Не задан ID канала Telegram.' }, 400);
        }

        let numericChannelId = channelId;
        let linkedChatId: string | undefined;
        try {
          const chatInfo = await telegramApi<TelegramChat>(token, 'getChat', { chat_id: channelId });
          numericChannelId = String(chatInfo.id);
          if (chatInfo.linked_chat_id) {
            linkedChatId = String(chatInfo.linked_chat_id);
          }
        } catch {
          // fallback
        }

        const tracks = Array.isArray(body.tracks) ? body.tracks : record.tracks || [];
        const genres = typeof body.genres === 'string' ? body.genres : record.genres || '';
        const date = typeof body.date === 'string' ? body.date : record.date || '';
        const updateHeader = typeof body.updateHeader === 'boolean' ? body.updateHeader : true;

        const { headerHtml, tracklistHtml, fullCaptionHtml } = buildPostTextsWorker(
          { url: record.tracklistUrl, date, genres, tracks },
          {
            includeGenresHashtags: body.includeGenresHashtags ?? true,
            includeSourceLink: body.includeSourceLink ?? true,
            customFooter: body.customFooter || '',
          },
        );

        let photoMessageId =
          record.telegramPhotoMessageId ??
          (record.publishMode === 'photo_then_audio' ? record.telegramMessageId : undefined);
        let audioMessageId = record.telegramAudioMessageId;
        let tracklistTarget = record.telegramTracklistTarget
          ? {
              ...record.telegramTracklistTarget,
              messageIds: [...record.telegramTracklistTarget.messageIds],
            }
          : undefined;

        const customArtworkUrl = (body.customArtworkUrl || '').trim();
        let overrideHandledPhotoOnly = false;

        if (body.overrideTargetInput?.trim()) {
          const parsed = parseTelegramTargetInputWorker(body.overrideTargetInput);
          const kind = body.overrideTargetKind || 'tracklist_message';
          let targetChatId = parsed.chatId || numericChannelId;
          if (parsed.isDiscussionComment) {
            if (!linkedChatId) {
              return jsonResponse(
                {
                  error:
                    'У канала не найдена привязанная группа комментариев. Добавьте бота администратором в группу обсуждений.',
                },
                400,
              );
            }
            targetChatId = linkedChatId;
          }
          if (kind === 'photo_caption') {
            photoMessageId = parsed.messageId;
            if (customArtworkUrl && customArtworkUrl !== record.artworkUrl) {
              await replacePhotoCoverWorker(token, targetChatId, parsed.messageId, customArtworkUrl, headerHtml);
            } else {
              await safeEditCaptionWorker(token, targetChatId, parsed.messageId, headerHtml);
            }
            overrideHandledPhotoOnly = true;
          } else if (kind === 'audio_caption') {
            audioMessageId = parsed.messageId;
            tracklistTarget = {
              chatId: targetChatId,
              placement: 'audio_caption',
              messageIds: [parsed.messageId],
            };
          } else {
            tracklistTarget = {
              chatId: targetChatId,
              placement: 'messages',
              messageIds: [parsed.messageId],
            };
          }
        }

        let deletedCommentCount = 0;

        if (!overrideHandledPhotoOnly) {
          if (customArtworkUrl && customArtworkUrl !== record.artworkUrl) {
            if (!photoMessageId) {
              return jsonResponse(
                { error: 'Замена обложки доступна для постов с фото-обложкой.' },
                400,
              );
            }
            await replacePhotoCoverWorker(token, numericChannelId, photoMessageId, customArtworkUrl, headerHtml);
          } else if (updateHeader && photoMessageId && headerHtml) {
            await safeEditCaptionWorker(token, numericChannelId, photoMessageId, headerHtml);
          }

          if (!tracklistTarget) {
            if (
              (record.publishMode === 'audio_with_tracklist' || record.publishMode === 'audio_only') &&
              record.telegramMessageId
            ) {
              audioMessageId = record.telegramMessageId;
              tracklistTarget = {
                chatId: numericChannelId,
                placement: 'audio_caption',
                messageIds: [record.telegramMessageId],
              };
            } else if (body.targetPlacement === 'audio_caption' && audioMessageId) {
              tracklistTarget = {
                chatId: numericChannelId,
                placement: 'audio_caption',
                messageIds: [audioMessageId],
              };
            } else if (body.targetPlacement === 'messages' && linkedChatId) {
              const anchorMsgId = audioMessageId || photoMessageId || record.telegramMessageId;
              let resolvedReplyId: number | undefined;
              let resolvedChatId = linkedChatId;
              if (anchorMsgId && env.DB) {
                const fwdKey = `fwd:${normalizeChatIdKey(numericChannelId)}:${anchorMsgId}`;
                const fwdRow = await env.DB.prepare(
                  'SELECT discussion_chat_id, discussion_message_id FROM telegram_forwards WHERE forward_key = ?',
                )
                  .bind(fwdKey)
                  .first<{ discussion_chat_id: number; discussion_message_id: number }>()
                  .catch(() => null);
                if (fwdRow) {
                  resolvedChatId = String(fwdRow.discussion_chat_id);
                  resolvedReplyId = fwdRow.discussion_message_id;
                }
              }
              tracklistTarget = {
                chatId: resolvedChatId,
                placement: 'messages',
                messageIds: [],
                replyToMessageId: resolvedReplyId,
              };
            } else if (record.telegramMessageId && updateHeader && !tracklistHtml) {
              await safeEditCaptionWorker(token, numericChannelId, record.telegramMessageId, headerHtml);
              photoMessageId = record.telegramMessageId;
            } else {
              return jsonResponse(
                {
                  error:
                    'Для этого поста не сохранён ID сообщения с треклистом. Укажите ссылку на комментарий/пост с треклистом в Telegram вручную.',
                },
                400,
              );
            }
          }

          if (tracklistTarget) {
            const desiredPlacement =
              body.targetPlacement ||
              (body.overrideTargetKind === 'audio_caption'
                ? 'audio_caption'
                : body.overrideTargetKind === 'tracklist_message'
                  ? 'messages'
                  : tracklistTarget.placement);

            if (desiredPlacement === 'audio_caption') {
              const targetAudioMsgId =
                audioMessageId ||
                record.telegramAudioMessageId ||
                (tracklistTarget.placement === 'audio_caption' ? tracklistTarget.messageIds[0] : undefined) ||
                record.telegramMessageId;
              if (!targetAudioMsgId) {
                return jsonResponse(
                  { error: 'Не найден ID аудиосообщения для размещения треклиста в аннотации.' },
                  400,
                );
              }
              const captionToSet = record.publishMode !== 'photo_then_audio' ? fullCaptionHtml : tracklistHtml;
              let finalCaption = captionToSet;
              if (finalCaption.length > 1024) {
                const compacted = compactTracksTextWorker(finalCaption, 1010);
                if (compacted.compactedText.length <= 1024) {
                  finalCaption = compacted.compactedText;
                } else {
                  return jsonResponse(
                    {
                      error: `Длина треклиста (${captionToSet.length} симв.) превышает лимит подписи (1024 символа).`,
                    },
                    400,
                  );
                }
              }

              if (
                tracklistTarget.placement === 'messages' &&
                body.deleteOldComments !== false &&
                tracklistTarget.messageIds.length > 0
              ) {
                for (const oldMsgId of tracklistTarget.messageIds) {
                  try {
                    await telegramApi(token, 'deleteMessage', {
                      chat_id: tracklistTarget.chatId,
                      message_id: oldMsgId,
                    });
                    deletedCommentCount++;
                  } catch {
                    // ignore
                  }
                }
              }

              await safeEditCaptionWorker(token, numericChannelId, targetAudioMsgId, finalCaption);
              tracklistTarget = {
                chatId: numericChannelId,
                placement: 'audio_caption',
                messageIds: [targetAudioMsgId],
              };
              audioMessageId = targetAudioMsgId;
            } else {
              if (!tracklistHtml) {
                return jsonResponse(
                  { error: 'Треклист не может быть пустым при размещении в комментариях.' },
                  400,
                );
              }
              const targetAudioMsgId =
                audioMessageId || record.telegramAudioMessageId || record.telegramMessageId;
              if (tracklistTarget.placement === 'audio_caption' && targetAudioMsgId) {
                try {
                  await safeEditCaptionWorker(token, numericChannelId, targetAudioMsgId, '');
                } catch {
                  // ignore
                }
              }

              const replyChatId =
                tracklistTarget.placement === 'messages' && tracklistTarget.chatId !== numericChannelId
                  ? tracklistTarget.chatId
                  : linkedChatId || tracklistTarget.chatId || numericChannelId;

              const chunks = splitTelegramChunksWorker(tracklistHtml);
              const oldIds = tracklistTarget.placement === 'messages' ? tracklistTarget.messageIds : [];
              const newIds: number[] = [];

              for (let i = 0; i < chunks.length; i++) {
                if (i < oldIds.length) {
                  try {
                    const edited = await safeEditTextWorker(token, replyChatId, oldIds[i], chunks[i]);
                    if (edited) {
                      newIds.push(oldIds[i]);
                      continue;
                    }
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const isUneditable =
                      msg.toLowerCase().includes("message can't be edited") ||
                      msg.toLowerCase().includes('message to edit not found');
                    if (isUneditable) {
                      await telegramApi(token, 'deleteMessage', {
                        chat_id: replyChatId,
                        message_id: oldIds[i],
                      }).catch(() => {});
                    } else {
                      throw err;
                    }
                  }
                }

                const sent = await telegramApi<{ message_id: number }>(token, 'sendMessage', {
                  chat_id: replyChatId,
                  text: chunks[i],
                  parse_mode: 'HTML',
                  ...(tracklistTarget.replyToMessageId
                    ? { reply_to_message_id: tracklistTarget.replyToMessageId }
                    : {}),
                  disable_web_page_preview: true,
                });
                newIds.push(sent.message_id);
              }

              for (let i = chunks.length; i < oldIds.length; i++) {
                await telegramApi(token, 'deleteMessage', {
                  chat_id: replyChatId,
                  message_id: oldIds[i],
                }).catch(() => {});
              }

              tracklistTarget = {
                chatId: replyChatId,
                placement: 'messages',
                messageIds: newIds,
                replyToMessageId: tracklistTarget.replyToMessageId,
              };
            }
          }
        }

        const updatedRecord: PublishedRecord = {
          ...record,
          genres,
          date,
          artworkUrl:
            customArtworkUrl && !customArtworkUrl.startsWith('data:image/')
              ? customArtworkUrl
              : record.artworkUrl,
          trackCount: tracks.length,
          tracks,
          telegramChannelId: numericChannelId,
          telegramPhotoMessageId: photoMessageId,
          telegramAudioMessageId: audioMessageId,
          telegramTracklistTarget: tracklistTarget,
          updatedAt: new Date().toISOString(),
        };

        await db
          .prepare('INSERT OR REPLACE INTO history (tracklist_id, data, published_at) VALUES (?, ?, ?)')
          .bind(
            tracklistId,
            JSON.stringify(updatedRecord),
            updatedRecord.publishedAt || new Date().toISOString(),
          )
          .run();

        return jsonResponse({
          ok: true,
          record: updatedRecord,
          deletedCommentCount,
        });
      }

      return jsonResponse({ error: 'Not found' }, 404);
    }

    // D1 Shared Database REST API (used by Web UI directly and GitHub Actions)
    if (url.pathname.startsWith('/db/')) {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const dbOrErr = requireD1(env);
      if (dbOrErr instanceof Response) return dbOrErr;
      const db = dbOrErr;
      await ensureD1Schema(db);

      // GET /db/bootstrap — download full state for Web UI or gh-worker
      if (request.method === 'GET' && url.pathname === '/db/bootstrap') {
        const [settingsRows, historyRows, trackedRows, seenRows, jobRows] = await Promise.all([
          db
            .prepare(
              "SELECT key, value FROM settings WHERE key IN ('app_settings', 'autopoll_state', 'youtube_cookies', 'mixcloud_cookies', 'telegram_meta')",
            )
            .all<{ key: string; value: string }>(),
          db.prepare('SELECT data FROM history ORDER BY published_at DESC').all<{ data: string }>(),
          db.prepare('SELECT data FROM tracked_releases ORDER BY updated_at ASC').all<{ data: string }>(),
          db
            .prepare(
              'SELECT tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at FROM seen_tracklists ORDER BY last_seen_at DESC LIMIT 500',
            )
            .all<{
              tracklist_id: string;
              url: string;
              title: string;
              is_exclusive: number;
              status: string;
              attempts: number;
              last_error: string | null;
              first_seen_at: string;
              last_seen_at: string;
            }>(),
          db.prepare('SELECT data FROM jobs ORDER BY created_at DESC LIMIT 60').all<{ data: string }>(),
        ]);

        let settings: unknown = null;
        let autoPollState: unknown = null;
        let youtubeCookies: unknown = null;
        let mixcloudCookies: unknown = null;
        let telegramMeta: unknown = null;
        for (const row of settingsRows.results) {
          if (row.key === 'app_settings') settings = parseJsonSafe(row.value, null);
          if (row.key === 'autopoll_state') autoPollState = parseJsonSafe(row.value, null);
          if (row.key === 'youtube_cookies') youtubeCookies = parseJsonSafe(row.value, null);
          if (row.key === 'mixcloud_cookies') mixcloudCookies = parseJsonSafe(row.value, null);
          if (row.key === 'telegram_meta') telegramMeta = parseJsonSafe(row.value, null);
        }

        const history = historyRows.results
          .map((r) => parseJsonSafe<unknown>(r.data, null))
          .filter(Boolean);
        const tracked = trackedRows.results
          .map((r) => parseJsonSafe<unknown>(r.data, null))
          .filter(Boolean);
        const jobs = jobRows.results
          .map((r) => parseJsonSafe<unknown>(r.data, null))
          .filter(Boolean);

        return jsonResponse({
          settings,
          autoPollState,
          youtubeCookies,
          mixcloudCookies,
          telegramMeta,
          history,
          tracked,
          seen: seenRows.results,
          jobs,
        });
      }

      // PUT /db/settings
      if (request.method === 'PUT' && url.pathname === '/db/settings') {
        const body = (await request.json().catch(() => ({}))) as { key?: string; value?: unknown };
        if (
          body.key !== 'app_settings' &&
          body.key !== 'autopoll_state' &&
          body.key !== 'youtube_cookies' &&
          body.key !== 'mixcloud_cookies' &&
          body.key !== 'telegram_meta'
        ) {
          return jsonResponse({ error: 'Invalid settings key' }, 400);
        }
        if ((body.key === 'youtube_cookies' || body.key === 'mixcloud_cookies') && body.value == null) {
          await db.prepare('DELETE FROM settings WHERE key = ?').bind(body.key).run();
          return jsonResponse({ ok: true });
        }
        await db
          .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
          .bind(body.key, JSON.stringify(body.value ?? {}))
          .run();
        return jsonResponse({ ok: true });
      }

      // PUT /db/history/:tracklistId
      if (request.method === 'PUT' && url.pathname.startsWith('/db/history/')) {
        const tracklistId = decodeURIComponent(url.pathname.slice('/db/history/'.length)).trim();
        const body = (await request.json().catch(() => ({}))) as {
          record?: { tracklistId?: string; publishedAt?: string };
        };
        if (!tracklistId || !body.record || typeof body.record !== 'object') {
          return jsonResponse({ error: 'Invalid history record' }, 400);
        }
        await db
          .prepare('INSERT OR REPLACE INTO history (tracklist_id, data, published_at) VALUES (?, ?, ?)')
          .bind(
            tracklistId,
            JSON.stringify(body.record),
            body.record.publishedAt || new Date().toISOString(),
          )
          .run();
        return jsonResponse({ ok: true });
      }

      // DELETE /db/history/:tracklistId
      if (request.method === 'DELETE' && url.pathname.startsWith('/db/history/')) {
        const tracklistId = decodeURIComponent(url.pathname.slice('/db/history/'.length)).trim();
        if (!tracklistId) return jsonResponse({ error: 'Missing tracklistId' }, 400);
        await db.batch([
          db.prepare('DELETE FROM history WHERE tracklist_id = ?').bind(tracklistId),
          db.prepare('DELETE FROM tracked_releases WHERE tracklist_id = ?').bind(tracklistId),
        ]);
        return jsonResponse({ ok: true });
      }

      // DELETE /db/history
      if (request.method === 'DELETE' && url.pathname === '/db/history') {
        await db.batch([
          db.prepare('DELETE FROM history'),
          db.prepare('DELETE FROM tracked_releases'),
        ]);
        return jsonResponse({ ok: true });
      }

      // PUT /db/tracked/:tracklistId
      if (request.method === 'PUT' && url.pathname.startsWith('/db/tracked/')) {
        const tracklistId = decodeURIComponent(url.pathname.slice('/db/tracked/'.length)).trim();
        const body = (await request.json().catch(() => ({}))) as {
          release?: Record<string, unknown>;
        };
        if (!tracklistId || !body.release || typeof body.release !== 'object') {
          return jsonResponse({ error: 'Invalid tracked release' }, 400);
        }
        const now = new Date().toISOString();
        const payload = {
          ...body.release,
          createdAt:
            typeof body.release.createdAt === 'string' && body.release.createdAt
              ? body.release.createdAt
              : now,
        };
        await db
          .prepare('INSERT OR REPLACE INTO tracked_releases (tracklist_id, data, updated_at) VALUES (?, ?, ?)')
          .bind(tracklistId, JSON.stringify(payload), now)
          .run();
        return jsonResponse({ ok: true });
      }

      // DELETE /db/tracked/:tracklistId
      if (request.method === 'DELETE' && url.pathname.startsWith('/db/tracked/')) {
        const tracklistId = decodeURIComponent(url.pathname.slice('/db/tracked/'.length)).trim();
        if (!tracklistId) return jsonResponse({ error: 'Missing tracklistId' }, 400);
        await db.prepare('DELETE FROM tracked_releases WHERE tracklist_id = ?').bind(tracklistId).run();
        return jsonResponse({ ok: true });
      }

      // POST /db/seen
      if (request.method === 'POST' && url.pathname === '/db/seen') {
        const body = (await request.json().catch(() => ({}))) as {
          tracklistId?: string;
          url?: string;
          title?: string;
          isExclusive?: boolean;
          status?: string;
          lastError?: string;
        };
        if (!body.tracklistId) return jsonResponse({ error: 'Missing tracklistId' }, 400);
        const now = new Date().toISOString();
        const existing = await db
          .prepare('SELECT attempts, first_seen_at, is_exclusive FROM seen_tracklists WHERE tracklist_id = ?')
          .bind(body.tracklistId)
          .first<{ attempts: number; first_seen_at: string; is_exclusive: number }>();

        const attempts = existing
          ? Number(existing.attempts || 1) + (body.status === 'queued' ? 1 : 0)
          : 1;
        const firstSeenAt = existing?.first_seen_at || now;
        const isExclusive = existing?.is_exclusive || body.isExclusive ? 1 : 0;

        await db
          .prepare(
            'INSERT OR REPLACE INTO seen_tracklists (tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            body.tracklistId,
            body.url || '',
            body.title || body.tracklistId,
            isExclusive,
            body.status || 'queued',
            attempts,
            body.lastError || null,
            firstSeenAt,
            now,
          )
          .run();
        return jsonResponse({ ok: true });
      }

      // PUT /db/jobs/:id
      if (request.method === 'PUT' && url.pathname.startsWith('/db/jobs/')) {
        const jobId = decodeURIComponent(url.pathname.slice('/db/jobs/'.length)).trim();
        const body = (await request.json().catch(() => ({}))) as {
          job?: {
            id?: string;
            tracklistId?: string;
            status?: string;
            createdAt?: string;
            updatedAt?: string;
          };
        };
        if (!jobId || !body.job || typeof body.job !== 'object') {
          return jsonResponse({ error: 'Invalid job payload' }, 400);
        }
        const now = new Date().toISOString();
        await db.batch([
          db
            .prepare(
              'INSERT OR REPLACE INTO jobs (id, tracklist_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .bind(
              jobId,
              body.job.tracklistId || '',
              body.job.status || 'queued',
              JSON.stringify(body.job),
              body.job.createdAt || now,
              body.job.updatedAt || now,
            ),
          db.prepare(
            "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE status IN ('completed', 'failed') ORDER BY created_at DESC LIMIT -1 OFFSET 60)",
          ),
        ]);
        return jsonResponse({ ok: true });
      }

      // DELETE /db/jobs/:id
      if (request.method === 'DELETE' && url.pathname.startsWith('/db/jobs/')) {
        const jobId = decodeURIComponent(url.pathname.slice('/db/jobs/'.length)).trim();
        if (!jobId) return jsonResponse({ error: 'Missing jobId' }, 400);
        await db.prepare('DELETE FROM jobs WHERE id = ?').bind(jobId).run();
        return jsonResponse({ ok: true });
      }

      // DELETE /db/jobs[?tracklistId=...]
      if (request.method === 'DELETE' && url.pathname === '/db/jobs') {
        const tracklistId = url.searchParams.get('tracklistId')?.trim();
        if (tracklistId) {
          await db
            .prepare(
              "DELETE FROM jobs WHERE (tracklist_id = ? OR id = ?) AND status IN ('completed', 'failed')",
            )
            .bind(tracklistId, tracklistId)
            .run();
        } else {
          await db.prepare("DELETE FROM jobs WHERE status IN ('completed', 'failed')").run();
        }
        return jsonResponse({ ok: true });
      }

      // POST /db/sync — bulk merge local records into D1 without clobbering newer D1 data
      if (request.method === 'POST' && url.pathname === '/db/sync') {
        const body = (await request.json().catch(() => ({}))) as {
          settings?: unknown;
          autoPollState?: unknown;
          youtubeCookies?: unknown;
          mixcloudCookies?: unknown;
          history?: Array<{ tracklistId?: string; publishedAt?: string }>;
          tracked?: Array<{ tracklistId?: string; updatedAt?: string }>;
          seen?: Array<{
            tracklist_id?: string;
            tracklistId?: string;
            url: string;
            title: string;
            isExclusive?: number;
            status: string;
            attempts?: number;
            lastError?: string | null;
            firstSeenAt: string;
            lastSeenAt: string;
          }>;
          jobs?: Array<{
            id: string;
            tracklistId: string;
            status: string;
            createdAt: string;
            updatedAt: string;
          }>;
        };

        const stmts: D1PreparedStatement[] = [];
        if (body.settings) {
          stmts.push(
            db
              .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('app_settings', ?)")
              .bind(JSON.stringify(body.settings)),
          );
        }
        if (body.autoPollState) {
          stmts.push(
            db
              .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('autopoll_state', ?)")
              .bind(JSON.stringify(body.autoPollState)),
          );
        }
        if (body.youtubeCookies) {
          stmts.push(
            db
              .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('youtube_cookies', ?)")
              .bind(JSON.stringify(body.youtubeCookies)),
          );
        }
        if (body.mixcloudCookies) {
          stmts.push(
            db
              .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('mixcloud_cookies', ?)")
              .bind(JSON.stringify(body.mixcloudCookies)),
          );
        }
        for (const rec of body.history || []) {
          if (!rec?.tracklistId) continue;
          stmts.push(
            db
              .prepare('INSERT OR IGNORE INTO history (tracklist_id, data, published_at) VALUES (?, ?, ?)')
              .bind(rec.tracklistId, JSON.stringify(rec), rec.publishedAt || new Date().toISOString()),
          );
        }
        for (const rel of body.tracked || []) {
          if (!rel?.tracklistId) continue;
          stmts.push(
            db
              .prepare('INSERT OR IGNORE INTO tracked_releases (tracklist_id, data, updated_at) VALUES (?, ?, ?)')
              .bind(rel.tracklistId, JSON.stringify(rel), rel.updatedAt || new Date().toISOString()),
          );
        }
        for (const s of body.seen || []) {
          if (!s?.tracklistId) continue;
          stmts.push(
            db
              .prepare(
                'INSERT OR IGNORE INTO seen_tracklists (tracklist_id, url, title, is_exclusive, status, attempts, last_error, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
              )
              .bind(
                s.tracklistId,
                s.url || '',
                s.title || s.tracklistId,
                s.isExclusive ? 1 : 0,
                s.status || 'published',
                s.attempts || 1,
                s.lastError || null,
                s.firstSeenAt || new Date().toISOString(),
                s.lastSeenAt || new Date().toISOString(),
              ),
          );
        }
        for (const job of body.jobs || []) {
          if (!job?.id) continue;
          stmts.push(
            db
              .prepare(
                'INSERT OR IGNORE INTO jobs (id, tracklist_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
              )
              .bind(
                job.id,
                job.tracklistId || '',
                job.status || 'completed',
                JSON.stringify(job),
                job.createdAt || new Date().toISOString(),
                job.updatedAt || new Date().toISOString(),
              ),
          );
        }

        for (let i = 0; i < stmts.length; i += 50) {
          await db.batch(stmts.slice(i, i + 50));
        }

        return jsonResponse({ ok: true, applied: stmts.length });
      }

      // POST /db/lock/acquire — atomic distributed lock using D1 settings table (TTL default 20 min)
      if (request.method === 'POST' && url.pathname === '/db/lock/acquire') {
        const body = (await request.json().catch(() => ({}))) as {
          owner?: string;
          ttlMs?: number;
        };
        const nowMs = Date.now();
        const ttlMs = Math.max(60_000, Math.min(60 * 60 * 1000, Number(body.ttlMs) || 20 * 60 * 1000));
        const lockId = crypto.randomUUID();
        const owner = (body.owner || 'gh-actions').trim().slice(0, 120);
        const lockPayload = {
          lockId,
          owner,
          acquiredAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + ttlMs).toISOString(),
          expiresAtMs: nowMs + ttlMs,
        };

        await db.batch([
          db
            .prepare(
              "DELETE FROM settings WHERE key = 'worker_poll_lock' AND COALESCE(CAST(json_extract(value, '$.expiresAtMs') AS INTEGER), 0) <= ?",
            )
            .bind(nowMs),
          db
            .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('worker_poll_lock', ?)")
            .bind(JSON.stringify(lockPayload)),
        ]);

        const currentRow = await db
          .prepare("SELECT value FROM settings WHERE key = 'worker_poll_lock'")
          .first<{ value: string }>();
        const current = parseJsonSafe<Partial<typeof lockPayload>>(currentRow?.value, {});
        const acquired = current.lockId === lockId;

        return jsonResponse({
          acquired,
          lockId: acquired ? lockId : undefined,
          holder: current.owner || 'another-worker',
          acquiredAt: current.acquiredAt,
          expiresAt: current.expiresAt,
        });
      }

      // POST /db/lock/release — release lock safely (only if lockId matches when provided)
      if (request.method === 'POST' && url.pathname === '/db/lock/release') {
        const body = (await request.json().catch(() => ({}))) as { lockId?: string };
        const lockId = (body.lockId || '').trim();
        if (lockId) {
          await db
            .prepare(
              "DELETE FROM settings WHERE key = 'worker_poll_lock' AND json_extract(value, '$.lockId') = ?",
            )
            .bind(lockId)
            .run();
        } else {
          await db.prepare("DELETE FROM settings WHERE key = 'worker_poll_lock'").run();
        }
        return jsonResponse({ ok: true, released: true });
      }

      return jsonResponse({ error: 'Not found' }, 404);
    }

    // Forwarded post lookup so GitHub Actions & Web App can attach tracklists as proper discussion comments
    if (request.method === 'GET' && url.pathname === '/forward') {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const channelIdParam = url.searchParams.get('channelId') || '';
      const messageIdParam = url.searchParams.get('messageId') || '';
      if (!channelIdParam || !messageIdParam) {
        return jsonResponse({ found: false }, 400);
      }
      const fwdKey = `fwd:${normalizeChatIdKey(channelIdParam)}:${messageIdParam}`;

      if (env.DB) {
        await ensureD1Schema(env.DB);
        const row = await env.DB.prepare(
          'SELECT discussion_chat_id, discussion_message_id FROM telegram_forwards WHERE forward_key = ?',
        )
          .bind(fwdKey)
          .first<{ discussion_chat_id: number; discussion_message_id: number }>();
        if (row) {
          return jsonResponse({
            found: true,
            discussionChatId: row.discussion_chat_id,
            discussionMessageId: row.discussion_message_id,
          });
        }
      }

      if (env.SETCAST_KV) {
        const raw = await env.SETCAST_KV.get(fwdKey);
        if (raw) {
          const parsed = parseJsonSafe<{ discussionChatId?: number; discussionMessageId?: number }>(raw, {});
          if (parsed.discussionChatId && parsed.discussionMessageId) {
            return jsonResponse({
              found: true,
              discussionChatId: parsed.discussionChatId,
              discussionMessageId: parsed.discussionMessageId,
            });
          }
        }
      }

      return jsonResponse({ found: false });
    }

    // One-time helper endpoint to register Telegram webhook pointing to this Worker
    if (request.method === 'POST' && url.pathname === '/setup-webhook') {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const webhookUrl = `${url.origin}/webhook`;
      const tgRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: webhookUrl,
          ...(env.TELEGRAM_WEBHOOK_SECRET ? { secret_token: env.TELEGRAM_WEBHOOK_SECRET } : {}),
          allowed_updates: ['message'],
        }),
      });
      const result = await tgRes.json();
      return jsonResponse({ webhookUrl, telegram: result });
    }

    // Telegram Bot Webhook endpoint (runs 24/7 on Cloudflare Edge)
    if (request.method === 'POST' && url.pathname === '/webhook') {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const headerSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
        if (!constantTimeEqual(headerSecret, env.TELEGRAM_WEBHOOK_SECRET)) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
      }

      const update = (await request.json().catch(() => ({}))) as TelegramUpdate;
      const msg = update.message;
      if (!msg) {
        return jsonResponse({ ok: true });
      }

      const chatId = msg.chat.id;
      const text = (msg.text || msg.caption || '').trim();

      // Record automatic forwards from channel -> linked discussion group BEFORE ALLOWED_CHAT_ID check
      if (msg.is_automatic_forward) {
        const originChatId =
          msg.forward_origin?.chat?.id ??
          msg.forward_from_chat?.id ??
          msg.sender_chat?.id;
        const originMsgId =
          msg.forward_origin?.message_id ?? msg.forward_from_message_id;
        if (originChatId && originMsgId) {
          const fwdKey = `fwd:${normalizeChatIdKey(originChatId)}:${originMsgId}`;
          const nowMs = Date.now();
          if (env.DB) {
            await ensureD1Schema(env.DB);
            await env.DB.batch([
              env.DB.prepare(
                'INSERT OR REPLACE INTO telegram_forwards (forward_key, discussion_chat_id, discussion_message_id, created_at) VALUES (?, ?, ?, ?)',
              ).bind(fwdKey, chatId, msg.message_id, nowMs),
              env.DB.prepare('DELETE FROM telegram_forwards WHERE created_at < ?').bind(
                nowMs - 7 * 24 * 60 * 60 * 1000,
              ),
            ]);
          } else if (env.SETCAST_KV) {
            await env.SETCAST_KV.put(
              fwdKey,
              JSON.stringify({ discussionChatId: chatId, discussionMessageId: msg.message_id }),
              { expirationTtl: 7 * 24 * 3600 },
            );
          }
        }
        return jsonResponse({ ok: true });
      }

      if (env.ALLOWED_CHAT_ID && String(chatId) !== env.ALLOWED_CHAT_ID.trim()) {
        return jsonResponse({ ok: true });
      }

      if (msg.chat.type === 'private' && (msg.forward_origin || msg.forward_from_chat)) {
        const fwdChat = msg.forward_origin?.chat || msg.forward_origin?.sender_chat || msg.forward_from_chat;
        const lines = ['<b>Определённые ID:</b>'];
        if (fwdChat) {
          lines.push(`ID канала/чата: <code>${fwdChat.id}</code>`);
        }
        if (msg.from) {
          lines.push(`Ваш ID: <code>${msg.from.id}</code>`);
        }
        ctx.waitUntil(sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join('\n')));
        return jsonResponse({ ok: true });
      }

      if (text.startsWith('/start') || text.startsWith('/help')) {
        ctx.waitUntil(
          sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            [
              '<b>SetCast (Cloudflare D1 + GitHub Actions + MTProto)</b>',
              '',
              'Отправьте ссылку на треклист <code>1001tracklists.com/tracklist/...</code> — GitHub Actions скачает аудио (до 320 kbps) и опубликует в канал (до 2 ГБ через MTProto).',
              'Команды: /id, /poll (проверить новые сеты + догрузить аудио/таймкоды в общую базу D1).',
            ].join('\n'),
          ),
        );
        return jsonResponse({ ok: true });
      }

      if (/^\/id(?:@\w+)?(?:\s|$)/i.test(text)) {
        ctx.waitUntil(
          sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            `<b>ID чата:</b> <code>${chatId}</code>${msg.from ? `\n<b>Ваш ID:</b> <code>${msg.from.id}</code>` : ''}`,
          ),
        );
        return jsonResponse({ ok: true });
      }

      if (/^\/poll(?:@\w+)?(?:\s|$)/i.test(text)) {
        ctx.waitUntil(
          (async () => {
            const dispatched = await dispatchGitHubWorkflow(env, {
              mode: 'poll',
              notify_chat_id: String(chatId),
            });
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              dispatched.ok
                ? 'Запущена проверка новых релизов в GitHub Actions...'
                : `Ошибка запуска GitHub Actions (HTTP ${dispatched.status}): ${escapeHtml(dispatched.detail || '')}`,
            );
          })(),
        );
        return jsonResponse({ ok: true });
      }

      const urlMatch = text.match(/https?:\/\/(?:www\.)?(?:1001tracklists\.com|1001\.tl)\/\S+/i);
      if (urlMatch) {
        const tracklistUrl = urlMatch[0];
        ctx.waitUntil(
          (async () => {
            const dispatched = await dispatchGitHubWorkflow(env, {
              mode: 'single',
              tracklist_url: tracklistUrl,
              notify_chat_id: String(chatId),
            });
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              dispatched.ok
                ? 'Задача отправлена в GitHub Actions. Скачивание и публикация через MTProto займут 1–3 минуты.'
                : `Не удалось запустить GitHub Actions (HTTP ${dispatched.status}): ${escapeHtml(dispatched.detail || '')}`,
            );
          })(),
        );
      }

      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  },

  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const nowIso = new Date().toISOString();
        if (env.DB) {
          try {
            await ensureD1Schema(env.DB);
            const rows = await env.DB.prepare(
              "SELECT key, value FROM settings WHERE key IN ('app_settings', 'autopoll_state')",
            ).all<{ key: string; value: string }>();
            interface CronAppSettings {
              autoPollEnabled?: boolean;
              autoPollIntervalMinutes?: number;
              executionBackend?: string;
            }
            interface CronAutoPollState {
              lastPollAt?: string | null;
            }
            const settingsMap = new Map<string, string>();
            for (const row of rows.results || []) {
              settingsMap.set(row.key, row.value);
            }
            const appSettings = settingsMap.has('app_settings')
              ? parseJsonSafe<CronAppSettings | null>(settingsMap.get('app_settings'), null)
              : null;
            const autoPollState = settingsMap.has('autopoll_state')
              ? parseJsonSafe<CronAutoPollState | null>(settingsMap.get('autopoll_state'), null)
              : null;
            if (appSettings?.autoPollEnabled === false) {
              console.log('[cron] Auto-poll disabled in app_settings; skipping dispatch.');
              return;
            }
            if (appSettings?.executionBackend === 'aistudio') {
              console.log('[cron] executionBackend=aistudio in app_settings; skipping GitHub dispatch.');
              return;
            }
            const intervalMs = Math.max(5, Number(appSettings?.autoPollIntervalMinutes) || 30) * 60_000;
            const graceMs = Math.min(6 * 60_000, Math.floor(intervalMs * 0.25));
            if (autoPollState?.lastPollAt) {
              const elapsedMs = Date.now() - Date.parse(autoPollState.lastPollAt);
              if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < intervalMs - graceMs) {
                console.log(`[cron] Skipping dispatch: last poll was ${Math.round(elapsedMs / 60000)}m ago (< ${Math.round((intervalMs - graceMs) / 60000)}m).`);
                return;
              }
            }
          } catch {
            // proceed with default dispatch if settings read fails
          }
        }

        const result = await dispatchGitHubWorkflow(env, { mode: 'poll' });
        if (result.ok) {
          console.log(`[cron] Dispatched GitHub Actions poll at ${nowIso}`);
        } else {
          console.error(
            `[cron] Failed to dispatch GitHub Actions (HTTP ${result.status}): ${result.detail || ''}`,
          );
          if (env.TELEGRAM_BOT_TOKEN && env.ALLOWED_CHAT_ID) {
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              env.ALLOWED_CHAT_ID.trim(),
              `Крон SetCast не смог запустить GitHub Actions (HTTP ${result.status}): ${escapeHtml(result.detail || '')}`,
            ).catch(() => {});
          }
        }
        if (env.DB) {
          try {
            await ensureD1Schema(env.DB);
            await env.DB.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
              .bind(
                'last_cron_dispatch',
                JSON.stringify({ at: nowIso, ok: result.ok, status: result.status }),
              )
              .run();
          } catch {
            // ignore D1 logging errors inside cron
          }
        }
      })(),
    );
  },
};
