export interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  SETCAST_KV: KVNamespace;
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
  chat: TelegramChat;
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

const PUBLISHED_IDS_KEY = 'published_tracklist_ids';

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
  const workflowFile = env.GITHUB_WORKFLOW_FILE || 'setcast-worker.yml';
  const branch = env.GITHUB_BRANCH || 'main';
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${workflowFile}/dispatches`;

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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'setcast-cf-worker' });
    }

    // State sync API for stateless GitHub Actions runs
    if (url.pathname === '/state') {
      if (!isAuthorizedBearer(request, env.STATE_SECRET)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      if (request.method === 'GET') {
        const raw = await env.SETCAST_KV.get(PUBLISHED_IDS_KEY);
        const ids = raw ? (JSON.parse(raw) as string[]) : [];
        return jsonResponse({ ids });
      }

      if (request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { addIds?: unknown };
        const incoming = Array.isArray(body.addIds)
          ? body.addIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : [];
        const raw = await env.SETCAST_KV.get(PUBLISHED_IDS_KEY);
        const current = raw ? (JSON.parse(raw) as string[]) : [];
        const merged = Array.from(new Set([...incoming, ...current])).slice(0, 500);
        await env.SETCAST_KV.put(PUBLISHED_IDS_KEY, JSON.stringify(merged));
        return jsonResponse({ ids: merged });
      }

      return jsonResponse({ error: 'Method not allowed' }, 405);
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
              '<b>SetCast (Cloudflare + GitHub Actions + MTProto)</b>',
              '',
              'Отправьте ссылку на треклист <code>1001tracklists.com/tracklist/...</code> — GitHub Actions скачает аудио (до 320 kbps) и опубликует в канал (до 2 ГБ через MTProto).',
              'Команды: /id, /poll (запустить проверку новых сетов сейчас).',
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
    ctx.waitUntil(dispatchGitHubWorkflow(env, { mode: 'poll' }));
  },
};
