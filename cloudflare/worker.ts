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

let d1SchemaReady = false;

async function ensureD1Schema(db: D1Database): Promise<void> {
  if (d1SchemaReady) return;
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
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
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

  const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;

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
      inputs: {
        mode: inputs.mode,
        ...(inputs.tracklist_url ? { tracklist_url: inputs.tracklist_url } : {}),
        ...(inputs.notify_chat_id ? { notify_chat_id: inputs.notify_chat_id } : {}),
      },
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
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({
        ok: true,
        service: 'setcast-cf-worker',
        d1: Boolean(env.DB),
        kv: Boolean(env.SETCAST_KV),
      });
    }

    // D1 Shared Database REST API (used by both AI Studio Web UI and GitHub Actions)
    if (url.pathname.startsWith('/db/')) {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const dbOrErr = requireD1(env);
      if (dbOrErr instanceof Response) return dbOrErr;
      const db = dbOrErr;
      await ensureD1Schema(db);

      // GET /db/bootstrap — download full state for web UI or gh-worker
      if (request.method === 'GET' && url.pathname === '/db/bootstrap') {
        const [settingsRows, historyRows, trackedRows, seenRows, jobRows] = await Promise.all([
          db
            .prepare(
              "SELECT key, value FROM settings WHERE key IN ('app_settings', 'autopoll_state', 'youtube_cookies')",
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
        for (const row of settingsRows.results) {
          if (row.key === 'app_settings') settings = parseJsonSafe(row.value, null);
          if (row.key === 'autopoll_state') autoPollState = parseJsonSafe(row.value, null);
          if (row.key === 'youtube_cookies') youtubeCookies = parseJsonSafe(row.value, null);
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
          body.key !== 'youtube_cookies'
        ) {
          return jsonResponse({ error: 'Invalid settings key' }, 400);
        }
        if (body.key === 'youtube_cookies' && body.value == null) {
          await db.prepare("DELETE FROM settings WHERE key = 'youtube_cookies'").run();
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
          history?: Array<{ tracklistId?: string; publishedAt?: string }>;
          tracked?: Array<{ tracklistId?: string; updatedAt?: string }>;
          seen?: Array<{
            tracklistId: string;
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

        // Execute in chunks of 50 statements
        for (let i = 0; i < stmts.length; i += 50) {
          await db.batch(stmts.slice(i, i + 50));
        }

        return jsonResponse({ ok: true, applied: stmts.length });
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
          ctx.waitUntil(
            (async () => {
              if (env.DB) {
                await ensureD1Schema(env.DB);
                await env.DB.batch([
                  env.DB.prepare(
                    'INSERT OR REPLACE INTO telegram_forwards (forward_key, discussion_chat_id, discussion_message_id, created_at) VALUES (?, ?, ?, ?)',
                  ).bind(fwdKey, chatId, msg.message_id, nowMs),
                  env.DB.prepare('DELETE FROM telegram_forwards WHERE created_at < ?').bind(
                    nowMs - 60 * 60 * 1000,
                  ),
                ]);
              } else if (env.SETCAST_KV) {
                await env.SETCAST_KV.put(
                  fwdKey,
                  JSON.stringify({ discussionChatId: chatId, discussionMessageId: msg.message_id }),
                  { expirationTtl: 3600 },
                );
              }
            })(),
          );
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
        const result = await dispatchGitHubWorkflow(env, { mode: 'poll' });
        const nowIso = new Date().toISOString();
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
