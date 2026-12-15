import fs from 'node:fs';
import path from 'node:path';
import { Api, Logger, TelegramClient, sessions } from 'telegram';

export interface MtprotoClientConfig {
  apiId: number;
  apiHash: string;
  botToken: string;
  sessionString?: string;
}

interface CachedClientEntry {
  key: string;
  client: TelegramClient;
  connectingPromise: Promise<TelegramClient> | null;
}

let cachedEntry: CachedClientEntry | null = null;

function createQuietLogger(): Logger {
  const logger = new Logger();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  logger.setLevel('error' as any);
  return logger;
}

function buildConfigKey(cfg: MtprotoClientConfig): string {
  return `${cfg.apiId}:${cfg.apiHash.slice(0, 6)}:${cfg.botToken.slice(0, 8)}`;
}

function exportSessionString(client: TelegramClient): string {
  const sessionObj = client.session as unknown as { save?: () => unknown };
  const val = sessionObj.save?.();
  return typeof val === 'string' ? val : '';
}

export async function disconnectMtprotoClient(): Promise<void> {
  if (!cachedEntry) return;
  const target = cachedEntry;
  cachedEntry = null;
  try {
    await Promise.race([
      target.client.destroy(),
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]);
  } catch {
    // ignore disconnect errors
  }
}

async function getAuthorizedBotClient(
  cfg: MtprotoClientConfig,
  onSessionUpdated?: (sessionString: string) => void,
): Promise<TelegramClient> {
  if (!cfg.apiId || cfg.apiId <= 0 || !Number.isInteger(cfg.apiId)) {
    throw new Error('Некорректный TELEGRAM_API_ID (должно быть целое положительное число с my.telegram.org).');
  }
  if (!cfg.apiHash.trim()) {
    throw new Error('Не указан TELEGRAM_API_HASH (получите на my.telegram.org).');
  }
  if (!cfg.botToken.trim()) {
    throw new Error('Не указан токен Telegram-бота (Bot Token от @BotFather).');
  }

  const key = buildConfigKey(cfg);
  if (cachedEntry && cachedEntry.key !== key) {
    await disconnectMtprotoClient();
  }

  if (cachedEntry && cachedEntry.key === key) {
    if (cachedEntry.connectingPromise) {
      return cachedEntry.connectingPromise;
    }
    if (cachedEntry.client.connected) {
      return cachedEntry.client;
    }
  }

  const stringSession = new sessions.StringSession(cfg.sessionString?.trim() || '');
  const client = new TelegramClient(stringSession, cfg.apiId, cfg.apiHash.trim(), {
    connectionRetries: 5,
    retryDelay: 1500,
    requestRetries: 5,
    baseLogger: createQuietLogger(),
  });

  const entry: CachedClientEntry = {
    key,
    client,
    connectingPromise: null,
  };
  cachedEntry = entry;

  const connectPromise = (async () => {
    try {
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        await client.start({
          botAuthToken: cfg.botToken.trim(),
        });
      }
      const savedSession = exportSessionString(client);
      if (savedSession && savedSession !== (cfg.sessionString || '')) {
        onSessionUpdated?.(savedSession);
      }
      return client;
    } catch (err) {
      if (cachedEntry === entry) {
        cachedEntry = null;
      }
      try {
        await client.destroy();
      } catch {
        // ignore
      }
      throw err;
    } finally {
      if (cachedEntry === entry) {
        entry.connectingPromise = null;
      }
    }
  })();

  entry.connectingPromise = connectPromise;
  return connectPromise;
}

export async function testMtprotoConnection(params: {
  apiId: number;
  apiHash: string;
  botToken: string;
  sessionString?: string;
  channelId?: string;
}): Promise<{
  botUsername: string;
  sessionString: string;
}> {
  let updatedSession = params.sessionString || '';
  const client = await getAuthorizedBotClient(
    {
      apiId: params.apiId,
      apiHash: params.apiHash,
      botToken: params.botToken,
      sessionString: params.sessionString,
    },
    (next) => {
      updatedSession = next;
    },
  );

  const me = (await client.getMe()) as Api.User | undefined;
  const saved = exportSessionString(client) || updatedSession || '';

  if (params.channelId?.trim()) {
    try {
      await resolveChannelEntity(client, params.channelId.trim());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `MTProto авторизовался, но не удалось найти канал «${params.channelId.trim()}»: ${msg}`,
      );
    }
  }

  return {
    botUsername: me?.username || '',
    sessionString: saved,
  };
}

async function resolveChannelEntity(client: TelegramClient, channelId: string) {
  const trimmed = channelId.trim();
  const candidates: Array<string | number> = [];

  if (trimmed.startsWith('@')) {
    candidates.push(trimmed);
  } else if (/^-?\d+$/.test(trimmed)) {
    const asNum = Number(trimmed);
    if (Number.isSafeInteger(asNum)) {
      candidates.push(asNum);
    }
    candidates.push(trimmed);
  } else {
    candidates.push(trimmed);
  }

  let lastErr: Error | null = null;
  for (const candidate of candidates) {
    try {
      return await client.getInputEntity(candidate);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr || new Error(`Канал ${channelId} не найден через MTProto`);
}

export async function sendAudioViaMtproto(params: {
  apiId: number;
  apiHash: string;
  botToken: string;
  sessionString?: string;
  channelId: string;
  audioPath: string;
  thumbPath?: string;
  title: string;
  performer: string;
  durationSeconds: number;
  captionHtml?: string;
  replyToMessageId?: number;
  onSessionUpdated?: (sessionString: string) => void;
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}): Promise<{
  messageId: number;
  sessionString: string;
}> {
  if (!fs.existsSync(params.audioPath)) {
    throw new Error('Аудиофайл для отправки через MTProto не найден на диске.');
  }

  const stat = fs.statSync(params.audioPath);
  const totalBytes = stat.size;
  const maxMtprotoBytes = 2000 * 1024 * 1024; // 2000 MiB safe limit
  if (totalBytes > maxMtprotoBytes) {
    throw new Error('Размер файла превышает лимит Telegram MTProto (2 ГБ).');
  }

  let latestSession = params.sessionString || '';
  const client = await getAuthorizedBotClient(
    {
      apiId: params.apiId,
      apiHash: params.apiHash,
      botToken: params.botToken,
      sessionString: params.sessionString,
    },
    (next) => {
      latestSession = next;
      params.onSessionUpdated?.(next);
    },
  );

  const entity = await resolveChannelEntity(client, params.channelId);

  const fileName = path.basename(params.audioPath);
  const safeDuration = Math.max(1, Math.round(params.durationSeconds || 1));
  const attributes: Api.TypeDocumentAttribute[] = [
    new Api.DocumentAttributeAudio({
      duration: safeDuration,
      title: params.title || fileName,
      performer: params.performer || undefined,
    }),
    new Api.DocumentAttributeFilename({
      fileName,
    }),
  ];

  const thumb =
    params.thumbPath && fs.existsSync(params.thumbPath) ? params.thumbPath : undefined;

  // Telegram audio caption limit is 1024 characters
  const caption = (params.captionHtml || '').trim();
  const safeCaption = caption.length > 1024 ? caption.slice(0, 1024) : caption;

  const message = await client.sendFile(entity, {
    file: params.audioPath,
    caption: safeCaption || undefined,
    parseMode: safeCaption ? 'html' : undefined,
    attributes,
    thumb,
    forceDocument: false,
    replyTo: params.replyToMessageId,
    workers: 4,
    progressCallback: (progress: number) => {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
      params.onProgress?.(Math.round(clamped * totalBytes), totalBytes);
    },
  });

  const savedSession = exportSessionString(client) || latestSession || '';
  if (savedSession && savedSession !== (params.sessionString || '')) {
    params.onSessionUpdated?.(savedSession);
  }

  return {
    messageId: message.id,
    sessionString: savedSession,
  };
}
