import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import type {
  AppSettings,
  PublishMode,
  PublishedRecord,
  TelegramTracklistTarget,
  TrackItem,
  TracklistDetails,
} from '../shared/types.ts';
import { sendAudioViaMtproto } from './mtproto.ts';
import { formatCueSeconds, parseCueTextToSeconds, sanitizeTracklistCues } from './scraper.ts';

const BOT_API_SAFE_LIMIT_BYTES = 48 * 1024 * 1024;

export interface TelegramMtprotoOptions {
  apiId: number;
  apiHash: string;
  sessionString?: string;
  onSessionUpdated?: (sessionString: string) => void;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

export function formatTrackPrefix(tr: TrackItem, index: number): string {
  if (tr.cueFormatted) {
    return tr.cueFormatted;
  }
  const cleaned = tr.position.trim().replace(/\.$/, '');
  if (!cleaned) {
    return `${String(index + 1).padStart(2, '0')}.`;
  }
  if (/^\d+$/.test(cleaned)) {
    return `${cleaned}.`;
  }
  return cleaned;
}

export function formatTracklistLines(tracks: TrackItem[]): string[] {
  const sanitized = sanitizeTracklistCues(tracks);
  return sanitized.map((tr, idx) => `${formatTrackPrefix(tr, idx)} ${tr.title}`);
}

export function hasTracklistTimecodes(tracks: TrackItem[]): boolean {
  const sanitized = sanitizeTracklistCues(tracks);
  return sanitized.some(
    (t) =>
      (t.cueSeconds !== null && t.cueSeconds > 0) ||
      (Boolean(t.cueFormatted) && t.cueFormatted !== '00:00' && t.cueFormatted !== '0:00'),
  );
}

export function compactTracksText(text: string, maxHtmlLen = 1010): {
  compactedText: string;
  savedChars: number;
  omittedCount: number;
} {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return { compactedText: text, savedChars: 0, omittedCount: 0 };

  // Pass 1: Clean verbose mix suffixes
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
    const finalText = cleanedLines.join('\n');
    return {
      compactedText: finalText,
      savedChars: Math.max(0, text.length - finalText.length),
      omittedCount: 0,
    };
  }

  // Pass 2: Truncate lower tracks if still exceeding maxHtmlLen
  let bestK = cleanedLines.length;
  for (let k = cleanedLines.length - 1; k >= 1; k--) {
    const omitted = cleanedLines.length - k;
    const suffix = `...и ещё ${omitted} ${omitted === 1 ? 'трек' : omitted < 5 ? 'трека' : 'треков'}`;
    const candidateLines = [...cleanedLines.slice(0, k), suffix];
    if (getHtmlLen(candidateLines) <= maxHtmlLen) {
      bestK = k;
      break;
    }
  }

  const omitted = cleanedLines.length - bestK;
  const suffix = `...и ещё ${omitted} ${omitted === 1 ? 'трек' : omitted < 5 ? 'трека' : 'треков'}`;
  const finalLines = [...cleanedLines.slice(0, bestK), suffix];
  const finalText = finalLines.join('\n');

  return {
    compactedText: finalText,
    savedChars: Math.max(0, text.length - finalText.length),
    omittedCount: omitted,
  };
}

export function parseEditedTracksText(tracksText: string): TrackItem[] {
  const lines = tracksText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const raw: TrackItem[] = lines.map((line, idx) => {
    const cueMatch = line.match(/^[\[(]?(\d{1,3}:\d{2}(?::\d{2})?)[\])]?\s+(.+)$/);
    if (cueMatch) {
      const cueSec = parseCueTextToSeconds(cueMatch[1]);
      if (cueSec !== null) {
        return {
          position: String(idx + 1).padStart(2, '0'),
          cueSeconds: cueSec,
          cueFormatted: formatCueSeconds(cueSec),
          title: cueMatch[2].trim(),
        };
      }
    }

    const numMatch = line.match(/^(\d{1,3})[.)]\s+(.+)$/);
    if (numMatch) {
      return {
        position: numMatch[1],
        cueSeconds: null,
        cueFormatted: '',
        title: numMatch[2].trim(),
      };
    }

    if (/^w\/\s+/i.test(line)) {
      return {
        position: 'w/',
        cueSeconds: null,
        cueFormatted: '',
        title: line.slice(2).trim(),
      };
    }

    return {
      position: String(idx + 1).padStart(2, '0'),
      cueSeconds: null,
      cueFormatted: '',
      title: line,
    };
  });

  return sanitizeTracklistCues(raw);
}

export function buildTelegramPostTexts(
  details: Pick<TracklistDetails, 'url' | 'date' | 'genres' | 'tracks'>,
  settings: Pick<AppSettings, 'includeGenresHashtags' | 'includeSourceLink' | 'customFooter'>,
): {
  headerHtml: string;
  tracklistHtml: string;
  fullCaptionHtml: string;
} {
  const lines: string[] = [];

  if (settings.includeGenresHashtags && details.genres) {
    const tags = genreHashtags(details.genres);
    if (tags) lines.push(tags);
  }

  const metaFooterParts: string[] = [];
  if (details.date) {
    metaFooterParts.push(escapeHtml(details.date));
  }
  if (settings.includeSourceLink) {
    metaFooterParts.push(`<a href="${escapeHtml(details.url)}">1001Tracklists</a>`);
  }
  if (settings.customFooter.trim()) {
    metaFooterParts.push(escapeHtml(settings.customFooter.trim()));
  }
  if (metaFooterParts.length > 0) {
    lines.push(metaFooterParts.join(' · '));
  }

  const headerHtml = lines.join('\n');

  // IMPORTANT: Timecodes MUST be plain text (NOT wrapped in <code>...</code>)
  // so Telegram clients automatically convert 00:00 / 1:02:30 into clickable audio seek links!
  const sanitizedTracks = sanitizeTracklistCues(details.tracks);
  const trackLines: string[] = [];
  if (sanitizedTracks.length > 0) {
    trackLines.push('<b>Треклист:</b>');
    sanitizedTracks.forEach((tr, idx) => {
      const prefix = formatTrackPrefix(tr, idx);
      trackLines.push(`${escapeHtml(prefix)} ${escapeHtml(tr.title)}`);
    });
  }

  const tracklistHtml = trackLines.join('\n');
  const fullCaptionHtml = [headerHtml, tracklistHtml].filter(Boolean).join('\n\n');

  return {
    headerHtml,
    tracklistHtml,
    fullCaptionHtml,
  };
}

function splitTelegramChunks(text: string, maxLen = 4000): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  const lines = text.split('\n');
  let current = '';
  for (const line of lines) {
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

const telegramHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 8,
});

export type TelegramMultipartItem =
  | { type: 'field'; name: string; value: string }
  | {
      type: 'file';
      fieldName: string;
      filename: string;
      contentType: string;
      filePath?: string;
      buffer?: Buffer;
    };

function sanitizeMultipartName(raw: string): string {
  return raw.replace(/["\r\n\\]/g, '_');
}

export async function telegramMultipartUpload<T>(
  token: string,
  method: string,
  items: TelegramMultipartItem[],
  options?: {
    inactivityTimeoutMs?: number;
    maxDurationMs?: number;
    onProgress?: (uploadedBytes: number, totalBytes: number) => void;
  },
): Promise<T> {
  const boundary = `----SetCastBoundary${crypto.randomBytes(12).toString('hex')}`;
  const chunksMeta: Array<{
    header: Buffer;
    filePath?: string;
    buffer?: Buffer;
    dataLen: number;
    trailer: Buffer;
  }> = [];

  let totalBytes = 0;
  for (const item of items) {
    if (item.type === 'field') {
      const buf = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeMultipartName(item.name)}"\r\n\r\n${item.value}\r\n`,
        'utf-8',
      );
      totalBytes += buf.length;
      chunksMeta.push({
        header: buf,
        dataLen: 0,
        trailer: Buffer.alloc(0),
      });
    } else {
      const header = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeMultipartName(item.fieldName)}"; filename="${sanitizeMultipartName(item.filename)}"\r\nContent-Type: ${item.contentType}\r\n\r\n`,
        'utf-8',
      );
      const trailer = Buffer.from('\r\n', 'utf-8');
      let dataLen = 0;
      if (item.buffer) {
        dataLen = item.buffer.length;
      } else if (item.filePath) {
        dataLen = fs.statSync(item.filePath).size;
      }
      totalBytes += header.length + dataLen + trailer.length;
      chunksMeta.push({
        header,
        filePath: item.filePath,
        buffer: item.buffer,
        dataLen,
        trailer,
      });
    }
  }

  const endBoundary = Buffer.from(`--${boundary}--\r\n`, 'utf-8');
  totalBytes += endBoundary.length;

  const inactivityMs = options?.inactivityTimeoutMs ?? 90_000;
  const maxDurationMs = options?.maxDurationMs ?? 15 * 60 * 1000;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let uploadedBytes = 0;
    let lastProgressAt = 0;

    const req = https.request(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${token}/${method}`,
        method: 'POST',
        family: 4,
        agent: telegramHttpsAgent,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalBytes),
        },
      },
      (res) => {
        const resChunks: Buffer[] = [];
        res.on('data', (c: Buffer) => resChunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(overallTimer);
          const rawBody = Buffer.concat(resChunks).toString('utf-8');
          try {
            const json = JSON.parse(rawBody) as { ok: boolean; result?: T; description?: string };
            if (!json.ok) {
              reject(new Error(`Telegram API (${method}): ${json.description || `HTTP ${res.statusCode}`}`));
              return;
            }
            resolve(json.result as T);
          } catch {
            reject(new Error(`Telegram API (${method}): некорректный ответ (HTTP ${res.statusCode})`));
          }
        });
      },
    );

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      req.destroy(err);
      reject(err);
    };

    const overallTimer = setTimeout(() => {
      fail(new Error(`Превышено общее время отправки в Telegram (${method})`));
    }, maxDurationMs);

    req.setTimeout(inactivityMs, () => {
      fail(new Error(`Таймаут соединения при отправке в Telegram (${method})`));
    });

    req.on('error', (err) => {
      fail(new Error(`Ошибка сети Telegram (${method}): ${err.message}`));
    });

    const reportProgress = (force = false) => {
      if (!options?.onProgress) return;
      const now = Date.now();
      if (force || now - lastProgressAt >= 500) {
        lastProgressAt = now;
        options.onProgress(Math.min(uploadedBytes, totalBytes), totalBytes);
      }
    };

    const writeBuffer = (buf: Buffer): Promise<void> =>
      new Promise<void>((resWrite, rejWrite) => {
        if (settled || buf.length === 0) {
          resWrite();
          return;
        }
        const ok = req.write(buf, (err) => {
          if (err) rejWrite(err);
        });
        uploadedBytes += buf.length;
        reportProgress(false);
        if (ok) {
          resWrite();
        } else {
          const onDrain = () => {
            req.off('error', onErr);
            resWrite();
          };
          const onErr = (e: Error) => {
            req.off('drain', onDrain);
            rejWrite(e);
          };
          req.once('drain', onDrain);
          req.once('error', onErr);
        }
      });

    const streamFile = (filePath: string): Promise<void> =>
      new Promise<void>((resStream, rejStream) => {
        const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
        rs.on('data', (chunk: string | Buffer) => {
          if (settled) {
            rs.destroy();
            return;
          }
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          const ok = req.write(buf);
          uploadedBytes += buf.length;
          reportProgress(false);
          if (!ok) {
            rs.pause();
            req.once('drain', () => {
              if (!settled) rs.resume();
            });
          }
        });
        rs.on('end', () => resStream());
        rs.on('error', (e) => rejStream(e));
      });

    (async () => {
      try {
        for (const meta of chunksMeta) {
          if (settled) return;
          await writeBuffer(meta.header);
          if (meta.buffer) {
            await writeBuffer(meta.buffer);
          } else if (meta.filePath) {
            await streamFile(meta.filePath);
          }
          if (meta.trailer.length > 0) {
            await writeBuffer(meta.trailer);
          }
        }
        await writeBuffer(endBoundary);
        reportProgress(true);
        if (!settled) {
          req.end();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        fail(new Error(`Ошибка отправки файла в Telegram (${method}): ${msg}`));
      }
    })();
  });
}

export async function telegramRequest<T>(
  token: string,
  method: string,
  body: Record<string, unknown>,
  timeoutMs = 45_000,
): Promise<T> {
  const payload = Buffer.from(JSON.stringify(body), 'utf-8');
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${token}/${method}`,
        method: 'POST',
        family: 4,
        agent: telegramHttpsAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(chunks).toString('utf-8');
          try {
            const json = JSON.parse(raw) as { ok: boolean; result?: T; description?: string };
            if (!json.ok) {
              reject(new Error(`Telegram API (${method}): ${json.description || `HTTP ${res.statusCode}`}`));
              return;
            }
            resolve(json.result as T);
          } catch {
            reject(new Error(`Telegram API (${method}): некорректный ответ (HTTP ${res.statusCode})`));
          }
        });
      },
    );

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.destroy(err);
      reject(err);
    };

    req.setTimeout(timeoutMs, () => {
      fail(new Error(`Таймаут запроса Telegram API (${method})`));
    });
    req.on('error', (err) => {
      fail(new Error(`Ошибка сети Telegram (${method}): ${err.message}`));
    });
    req.write(payload);
    req.end();
  });
}

export async function testTelegramConnection(
  token: string,
  channelId: string,
): Promise<{
  botUsername: string;
  channelTitle: string;
  resolvedChannelId: string;
  linkedChatId?: string;
}> {
  const me = await telegramRequest<{ username: string }>(token, 'getMe', {});

  const trimmed = channelId.trim();
  const candidates: string[] = [trimmed];
  if (/^\d{8,15}$/.test(trimmed)) {
    candidates.push(`-${trimmed}`, `-100${trimmed}`);
  }

  let lastErr: Error | null = null;
  for (const candidate of candidates) {
    try {
      const chat = await telegramRequest<{
        title?: string;
        username?: string;
        id?: number;
        linked_chat_id?: number;
      }>(token, 'getChat', { chat_id: candidate });
      return {
        botUsername: me.username,
        channelTitle: chat.title || chat.username || candidate,
        resolvedChannelId: chat.id ? String(chat.id) : candidate,
        linkedChatId: chat.linked_chat_id ? String(chat.linked_chat_id) : undefined,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw new Error(
    `${lastErr?.message || 'Канал не найден'}. Убедитесь, что бот @${me.username} добавлен администратором в канал, и для приватного канала указан ID вида -100... или @username для публичного.`,
  );
}

// Waiters for Telegram automatic forwards from channel -> linked discussion group
interface ForwardWaiter {
  resolve: (info: { discussionChatId: number; discussionMessageId: number }) => void;
  timer: NodeJS.Timeout;
}

const forwardWaiters = new Map<string, ForwardWaiter>();
const recentForwards = new Map<string, { discussionChatId: number; discussionMessageId: number }>();

function normalizeChatIdKey(id: string | number): string {
  return String(id).replace(/^(-100|-|@)/, '');
}

function makeForwardKey(channelId: string | number, channelMsgId: number): string {
  return `${normalizeChatIdKey(channelId)}:${channelMsgId}`;
}

function registerForwardWaiter(
  channelId: string,
  channelMsgId: number,
  timeoutMs = 12000,
): Promise<{ discussionChatId: number; discussionMessageId: number } | null> {
  const key = makeForwardKey(channelId, channelMsgId);
  const existing = recentForwards.get(key);
  if (existing) {
    recentForwards.delete(key);
    return Promise.resolve(existing);
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      forwardWaiters.delete(key);
      resolve(null);
    }, timeoutMs);

    forwardWaiters.set(key, {
      resolve: (info) => {
        clearTimeout(timer);
        forwardWaiters.delete(key);
        resolve(info);
      },
      timer,
    });
  });
}

function recordIncomingForward(
  originChannelId: string | number,
  originMsgId: number,
  discussionChatId: number,
  discussionMessageId: number,
): void {
  const key = makeForwardKey(originChannelId, originMsgId);
  const waiter = forwardWaiters.get(key);
  if (waiter) {
    waiter.resolve({ discussionChatId, discussionMessageId });
  } else {
    recentForwards.set(key, { discussionChatId, discussionMessageId });
    if (recentForwards.size > 100) {
      const firstKey = recentForwards.keys().next().value;
      if (firstKey) recentForwards.delete(firstKey);
    }
  }
}

export async function publishToTelegram(params: {
  token: string;
  channelId: string;
  details: TracklistDetails;
  audioPaths: string[];
  coverHqPath?: string;
  thumbPath?: string;
  durationSeconds: number;
  publishMode: PublishMode;
  settings: Pick<AppSettings, 'includeGenresHashtags' | 'includeSourceLink' | 'customFooter'>;
  mtproto?: TelegramMtprotoOptions;
  resolveForward?: (
    channelId: string,
    channelMsgId: number,
  ) => Promise<{ discussionChatId: number; discussionMessageId: number } | null>;
  onProgress?: (text: string) => void;
}): Promise<{
  messageId: number;
  messageUrl?: string;
  channelId: string;
  photoMessageId?: number;
  audioMessageId?: number;
  tracklistTarget?: TelegramTracklistTarget;
}> {
  const { headerHtml, tracklistHtml, fullCaptionHtml } = buildTelegramPostTexts(
    params.details,
    params.settings,
  );

  // Fetch fresh chat metadata to detect linked_chat_id (channel comments group) and numeric channel id
  let linkedChatId: string | undefined;
  let numericChannelId = params.channelId;
  try {
    const chatInfo = await telegramRequest<{ id: number; linked_chat_id?: number }>(
      params.token,
      'getChat',
      { chat_id: params.channelId },
    );
    numericChannelId = String(chatInfo.id);
    if (chatInfo.linked_chat_id) {
      linkedChatId = String(chatInfo.linked_chat_id);
    }
  } catch {
    // proceed with provided channelId
  }

  let primaryMessageId = 0;
  let photoMessageId: number | undefined;
  let audioMessageId: number | undefined;
  let tracklistTarget: TelegramTracklistTarget | undefined;

  const waitForForward = (anchorId: number, timeoutMs: number) =>
    params.resolveForward
      ? params.resolveForward(numericChannelId, anchorId)
      : registerForwardWaiter(numericChannelId, anchorId, timeoutMs);

  const sendSingleAudio = async (
    audioPath: string,
    title: string,
    caption: string,
    replyToId?: number,
    partIndex = 0,
    totalParts = 1,
  ): Promise<number> => {
    const fileSizeBytes = fs.existsSync(audioPath) ? fs.statSync(audioPath).size : 0;
    const fileSizeMb = (fileSizeBytes / (1024 * 1024)).toFixed(1);
    const partLabel = totalParts > 1 ? ` (${partIndex + 1}/${totalParts})` : '';
    const startedAt = Date.now();

    if (fileSizeBytes > BOT_API_SAFE_LIMIT_BYTES) {
      if (!params.mtproto?.apiId || !params.mtproto?.apiHash) {
        throw new Error(
          `Размер аудио (${fileSizeMb} МБ) превышает лимит Bot API (50 МБ). Укажите API ID и API Hash (MTProto) во вкладке «Настройки бота», чтобы загружать файлы до 2 ГБ.`,
        );
      }

      params.onProgress?.(`Отправка через MTProto${partLabel}: 0% (0.0 / ${fileSizeMb} МБ)...`);
      let lastReportAt = 0;
      const mtRes = await sendAudioViaMtproto({
        apiId: params.mtproto.apiId,
        apiHash: params.mtproto.apiHash,
        botToken: params.token,
        sessionString: params.mtproto.sessionString,
        channelId: params.channelId,
        audioPath,
        thumbPath: params.thumbPath,
        title,
        performer: params.details.performer,
        durationSeconds: params.durationSeconds,
        captionHtml: caption,
        replyToMessageId: replyToId,
        onSessionUpdated: params.mtproto.onSessionUpdated,
        onProgress: (uploaded, total) => {
          const now = Date.now();
          if (uploaded < total && now - lastReportAt < 500) return;
          lastReportAt = now;
          const pct = total > 0 ? Math.min(99, Math.round((uploaded / total) * 100)) : 0;
          const sentMb = (uploaded / (1024 * 1024)).toFixed(1);
          const totalMb = (total / (1024 * 1024)).toFixed(1);
          const elapsedSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
          const speedMb = uploaded / (1024 * 1024) / elapsedSec;
          const speedStr = speedMb >= 0.1 ? ` · ${speedMb.toFixed(1)} МБ/с` : '';
          params.onProgress?.(
            pct >= 99
              ? `Финализация аудио в Telegram через MTProto${partLabel} (${totalMb} МБ)...`
              : `Отправка через MTProto${partLabel}: ${pct}% (${sentMb} / ${totalMb} МБ${speedStr})`,
          );
        },
      });
      return mtRes.messageId;
    }

    const mime = audioPath.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg';
    const items: TelegramMultipartItem[] = [
      { type: 'field', name: 'chat_id', value: params.channelId },
      { type: 'field', name: 'title', value: title },
      { type: 'field', name: 'performer', value: params.details.performer },
      { type: 'field', name: 'duration', value: String(params.durationSeconds) },
      { type: 'field', name: 'parse_mode', value: 'HTML' },
    ];
    if (caption) {
      items.push({ type: 'field', name: 'caption', value: caption.slice(0, 1024) });
    }
    if (replyToId) {
      items.push({ type: 'field', name: 'reply_to_message_id', value: String(replyToId) });
    }
    items.push({
      type: 'file',
      fieldName: 'audio',
      filename: path.basename(audioPath),
      contentType: mime,
      filePath: audioPath,
    });
    if (params.thumbPath && fs.existsSync(params.thumbPath)) {
      items.push({
        type: 'file',
        fieldName: 'thumbnail',
        filename: 'thumb.jpg',
        contentType: 'image/jpeg',
        filePath: params.thumbPath,
      });
    }

    params.onProgress?.(`Отправка аудио в Telegram${partLabel}: 0% (0.0 / ${fileSizeMb} МБ)...`);

    const msg = await telegramMultipartUpload<{ message_id: number }>(params.token, 'sendAudio', items, {
      onProgress: (uploaded, total) => {
        const pct = total > 0 ? Math.min(99, Math.round((uploaded / total) * 100)) : 0;
        const sentMb = (uploaded / (1024 * 1024)).toFixed(1);
        const totalMb = (total / (1024 * 1024)).toFixed(1);
        const elapsedSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
        const speedMb = uploaded / (1024 * 1024) / elapsedSec;
        const speedStr = speedMb >= 0.1 ? ` · ${speedMb.toFixed(1)} МБ/с` : '';
        params.onProgress?.(
          pct >= 99
            ? `Обработка аудио на сервере Telegram${partLabel} (${totalMb} МБ)...`
            : `Отправка аудио в Telegram${partLabel}: ${pct}% (${sentMb} / ${totalMb} МБ${speedStr})`,
        );
      },
    });
    return msg.message_id;
  };

  if (params.publishMode === 'photo_then_audio' && params.coverHqPath && fs.existsSync(params.coverHqPath)) {
    params.onProgress?.('Отправка обложки в Telegram...');
    const photoItems: TelegramMultipartItem[] = [
      { type: 'field', name: 'chat_id', value: params.channelId },
      { type: 'field', name: 'parse_mode', value: 'HTML' },
    ];
    if (headerHtml) {
      photoItems.push({ type: 'field', name: 'caption', value: headerHtml.slice(0, 1024) });
    }
    photoItems.push({
      type: 'file',
      fieldName: 'photo',
      filename: 'cover.jpg',
      contentType: 'image/jpeg',
      filePath: params.coverHqPath,
    });

    const photoMsg = await telegramMultipartUpload<{ message_id: number }>(
      params.token,
      'sendPhoto',
      photoItems,
    );
    primaryMessageId = photoMsg.message_id;
    photoMessageId = photoMsg.message_id;

    // 2. Audio post(s)
    // Rule: if mix HAS timecodes and fits in 1024 chars, put it in audio caption so timecodes are clickable in player.
    // If mix has NO timecodes, it MUST go into comments (not as 3rd channel message, not in caption),
    // and can later be extracted/moved to audio caption once timecodes appear.
    const hasTimecodes = hasTracklistTimecodes(params.details.tracks);
    const canPutInAudioCaptionDirectly =
      hasTimecodes && Boolean(tracklistHtml) && tracklistHtml.length <= 1024;

    let firstAudioMsgId = 0;
    for (let i = 0; i < params.audioPaths.length; i++) {
      const partLabel =
        params.audioPaths.length > 1
          ? `${params.details.setTitle} (Part ${i + 1}/${params.audioPaths.length})`
          : params.details.setTitle;
      const audioCaption = i === 0 && canPutInAudioCaptionDirectly ? tracklistHtml : '';
      const audioMsgId = await sendSingleAudio(
        params.audioPaths[i],
        partLabel,
        audioCaption,
        undefined,
        i,
        params.audioPaths.length,
      );
      if (i === 0) firstAudioMsgId = audioMsgId;
    }
    if (firstAudioMsgId) {
      audioMessageId = firstAudioMsgId;
    }

    if (canPutInAudioCaptionDirectly && firstAudioMsgId) {
      tracklistTarget = {
        chatId: numericChannelId,
        placement: 'audio_caption',
        messageIds: [firstAudioMsgId],
      };
    }

    // 3. Post tracklist inside comments (linked discussion group)
    // NEVER send tracklist as a 3rd message into the channel feed!
    const commentAnchorId = firstAudioMsgId || photoMessageId || 0;
    if (tracklistHtml && commentAnchorId && !canPutInAudioCaptionDirectly) {
      params.onProgress?.(
        hasTimecodes
          ? 'Публикация треклиста с таймкодами в комментариях...'
          : 'Публикация треклиста в комментариях...',
      );
      let commented = false;
      if (linkedChatId) {
        const forwarded = await waitForForward(commentAnchorId, 20000);
        if (forwarded) {
          try {
            const sentIds: number[] = [];
            for (const chunk of splitTelegramChunks(tracklistHtml)) {
              const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
                chat_id: forwarded.discussionChatId,
                text: chunk,
                parse_mode: 'HTML',
                reply_to_message_id: forwarded.discussionMessageId,
                disable_web_page_preview: true,
              });
              sentIds.push(sent.message_id);
            }
            commented = true;
            tracklistTarget = {
              chatId: String(forwarded.discussionChatId),
              placement: 'messages',
              messageIds: sentIds,
              replyToMessageId: forwarded.discussionMessageId,
            };
          } catch {
            commented = false;
          }
        } else {
          console.warn(
            `[telegram] Авто-форвард поста ${commentAnchorId} в группу обсуждений (${linkedChatId}) не получен — проверяю прямую отправку. Убедитесь, что бот добавлен администратором в группу обсуждений канала и webhook настроен.`,
          );
        }

        // If waiter timed out but linkedChatId is present, post directly to the discussion group
        if (!commented) {
          try {
            const sentIds: number[] = [];
            for (const chunk of splitTelegramChunks(tracklistHtml)) {
              const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
                chat_id: linkedChatId,
                text: chunk,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
              });
              sentIds.push(sent.message_id);
            }
            commented = true;
            tracklistTarget = {
              chatId: linkedChatId,
              placement: 'messages',
              messageIds: sentIds,
            };
          } catch (groupErr) {
            console.warn(
              `[telegram] Не удалось отправить треклист в группу обсуждений (${linkedChatId}): ${groupErr instanceof Error ? groupErr.message : String(groupErr)}`,
            );
            commented = false;
          }
        }
      }

      // If channel has no discussion group (or bot has no permission there), fall back to audio caption
      if (!commented && firstAudioMsgId) {
        const fallbackCaption =
          tracklistHtml.length <= 1024 ? tracklistHtml : compactTracksText(tracklistHtml, 1010).compactedText;
        if (fallbackCaption.length <= 1024) {
          try {
            await telegramRequest(params.token, 'editMessageCaption', {
              chat_id: numericChannelId,
              message_id: firstAudioMsgId,
              caption: fallbackCaption,
              parse_mode: 'HTML',
            });
            commented = true;
            tracklistTarget = {
              chatId: numericChannelId,
              placement: 'audio_caption',
              messageIds: [firstAudioMsgId],
            };
          } catch {
            commented = false;
          }
        }
      }
    }
  } else if (params.publishMode === 'audio_with_tracklist') {
    const fitsAudioCaption = fullCaptionHtml.length <= 1024;
    let firstAudioMsgId = 0;
    for (let i = 0; i < params.audioPaths.length; i++) {
      const partLabel =
        params.audioPaths.length > 1
          ? `${params.details.setTitle} (Part ${i + 1}/${params.audioPaths.length})`
          : params.details.setTitle;
      const caption = i === 0 ? (fitsAudioCaption ? fullCaptionHtml : headerHtml) : partLabel;
      const msgId = await sendSingleAudio(
        params.audioPaths[i],
        partLabel,
        caption,
        undefined,
        i,
        params.audioPaths.length,
      );
      if (i === 0) {
        primaryMessageId = msgId;
        firstAudioMsgId = msgId;
      }
    }
    if (firstAudioMsgId) {
      audioMessageId = firstAudioMsgId;
      if (fitsAudioCaption) {
        tracklistTarget = {
          chatId: numericChannelId,
          placement: 'audio_caption',
          messageIds: [firstAudioMsgId],
        };
      }
    }

    if (!fitsAudioCaption && tracklistHtml && firstAudioMsgId) {
      params.onProgress?.('Публикация треклиста в комментариях...');
      let commented = false;
      if (linkedChatId) {
        const forwarded = await waitForForward(firstAudioMsgId, 6000);
        if (forwarded) {
          try {
            const sentIds: number[] = [];
            for (const chunk of splitTelegramChunks(tracklistHtml)) {
              const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
                chat_id: forwarded.discussionChatId,
                text: chunk,
                parse_mode: 'HTML',
                reply_to_message_id: forwarded.discussionMessageId,
                disable_web_page_preview: true,
              });
              sentIds.push(sent.message_id);
            }
            commented = true;
            tracklistTarget = {
              chatId: String(forwarded.discussionChatId),
              placement: 'messages',
              messageIds: sentIds,
              replyToMessageId: forwarded.discussionMessageId,
            };
          } catch {
            commented = false;
          }
        }
      }
      if (!commented) {
        const sentIds: number[] = [];
        for (const chunk of splitTelegramChunks(tracklistHtml)) {
          const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
            chat_id: params.channelId,
            text: chunk,
            parse_mode: 'HTML',
            reply_to_message_id: firstAudioMsgId,
            disable_web_page_preview: true,
          });
          sentIds.push(sent.message_id);
        }
        tracklistTarget = {
          chatId: numericChannelId,
          placement: 'messages',
          messageIds: sentIds,
          replyToMessageId: firstAudioMsgId,
        };
      }
    }
  } else {
    for (let i = 0; i < params.audioPaths.length; i++) {
      const partLabel =
        params.audioPaths.length > 1
          ? `${params.details.setTitle} (Part ${i + 1}/${params.audioPaths.length})`
          : params.details.setTitle;
      const msgId = await sendSingleAudio(
        params.audioPaths[i],
        partLabel,
        i === 0 ? fullCaptionHtml.slice(0, 1024) : partLabel,
        undefined,
        i,
        params.audioPaths.length,
      );
      if (i === 0) {
        primaryMessageId = msgId;
        audioMessageId = msgId;
        tracklistTarget = {
          chatId: numericChannelId,
          placement: 'audio_caption',
          messageIds: [msgId],
        };
      }
    }
  }

  if (!primaryMessageId && params.audioPaths.length === 0) {
    params.onProgress?.('Публикация релиза в Telegram (без аудио)...');
    const textToPost = linkedChatId ? headerHtml : fullCaptionHtml;
    const chunks = splitTelegramChunks(textToPost || headerHtml || params.details.title);
    for (let i = 0; i < chunks.length; i++) {
      const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
        chat_id: params.channelId,
        text: chunks[i],
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      if (i === 0) {
        primaryMessageId = sent.message_id;
      }
    }

    if (linkedChatId && tracklistHtml && primaryMessageId) {
      const forwarded = await waitForForward(primaryMessageId, 10000);
      try {
        const sentIds: number[] = [];
        for (const chunk of splitTelegramChunks(tracklistHtml)) {
          const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
            chat_id: forwarded ? forwarded.discussionChatId : linkedChatId,
            text: chunk,
            parse_mode: 'HTML',
            ...(forwarded ? { reply_to_message_id: forwarded.discussionMessageId } : {}),
            disable_web_page_preview: true,
          });
          sentIds.push(sent.message_id);
        }
        tracklistTarget = {
          chatId: String(forwarded ? forwarded.discussionChatId : linkedChatId),
          placement: 'messages',
          messageIds: sentIds,
          replyToMessageId: forwarded?.discussionMessageId,
        };
      } catch {
        // ignore comment failure
      }
    }
  }

  if (!primaryMessageId) {
    throw new Error('Не удалось отправить ни одного сообщения в Telegram-канал.');
  }

  let messageUrl: string | undefined;
  if (params.channelId.startsWith('@') && primaryMessageId) {
    messageUrl = `https://t.me/${params.channelId.slice(1)}/${primaryMessageId}`;
  }

  return {
    messageId: primaryMessageId,
    messageUrl,
    channelId: numericChannelId,
    photoMessageId,
    audioMessageId,
    tracklistTarget,
  };
}

export async function attachAudioToPublishedPost(params: {
  token: string;
  channelId: string;
  record: PublishedRecord;
  details: TracklistDetails;
  audioPaths: string[];
  thumbPath?: string;
  durationSeconds: number;
  settings: Pick<AppSettings, 'includeGenresHashtags' | 'includeSourceLink' | 'customFooter'>;
  mtproto?: TelegramMtprotoOptions;
}): Promise<{
  channelId: string;
  audioMessageId?: number;
  tracklistTarget?: TelegramTracklistTarget;
}> {
  if (params.audioPaths.length === 0) {
    return {
      channelId: params.record.telegramChannelId || params.channelId,
      audioMessageId: params.record.telegramAudioMessageId,
      tracklistTarget: params.record.telegramTracklistTarget,
    };
  }

  const targetChannel = params.record.telegramChannelId || params.channelId;
  const { tracklistHtml, fullCaptionHtml } = buildTelegramPostTexts(params.details, params.settings);
  const hasTimecodes = hasTracklistTimecodes(params.details.tracks);
  let finalTracklistHtml = tracklistHtml;
  let useAudioCaption =
    hasTimecodes &&
    Boolean(finalTracklistHtml) &&
    finalTracklistHtml.length <= 1024;
  if (hasTimecodes && finalTracklistHtml && finalTracklistHtml.length > 1024) {
    const compacted = compactTracksText(finalTracklistHtml, 1010);
    if (compacted.compactedText.length <= 1024) {
      finalTracklistHtml = compacted.compactedText;
      useAudioCaption = true;
    }
  }

  let firstAudioMsgId = 0;
  for (let i = 0; i < params.audioPaths.length; i++) {
    const audioPath = params.audioPaths[i];
    const partLabel =
      params.audioPaths.length > 1
        ? `${params.details.setTitle} (Part ${i + 1}/${params.audioPaths.length})`
        : params.details.setTitle;
    const caption =
      i === 0
        ? useAudioCaption
          ? finalTracklistHtml
          : params.record.publishMode === 'photo_then_audio'
            ? ''
            : fullCaptionHtml.slice(0, 1024)
        : partLabel;

    const fileSizeBytes = fs.existsSync(audioPath) ? fs.statSync(audioPath).size : 0;
    const replyToId = i === 0 ? params.record.telegramPhotoMessageId : undefined;

    if (fileSizeBytes > BOT_API_SAFE_LIMIT_BYTES) {
      if (!params.mtproto?.apiId || !params.mtproto?.apiHash) {
        const sizeMb = (fileSizeBytes / (1024 * 1024)).toFixed(1);
        throw new Error(
          `Размер аудио (${sizeMb} МБ) превышает лимит Bot API (50 МБ). Настройте MTProto для загрузки до 2 ГБ.`,
        );
      }
      const mtRes = await sendAudioViaMtproto({
        apiId: params.mtproto.apiId,
        apiHash: params.mtproto.apiHash,
        botToken: params.token,
        sessionString: params.mtproto.sessionString,
        channelId: targetChannel,
        audioPath,
        thumbPath: params.thumbPath,
        title: partLabel,
        performer: params.details.performer,
        durationSeconds: params.durationSeconds,
        captionHtml: caption,
        replyToMessageId: replyToId,
        onSessionUpdated: params.mtproto.onSessionUpdated,
      });
      if (i === 0) firstAudioMsgId = mtRes.messageId;
      continue;
    }

    const mime = audioPath.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg';
    const items: TelegramMultipartItem[] = [
      { type: 'field', name: 'chat_id', value: targetChannel },
      { type: 'field', name: 'title', value: partLabel },
      { type: 'field', name: 'performer', value: params.details.performer },
      { type: 'field', name: 'duration', value: String(params.durationSeconds) },
      { type: 'field', name: 'parse_mode', value: 'HTML' },
    ];
    if (caption) {
      items.push({ type: 'field', name: 'caption', value: caption.slice(0, 1024) });
    }
    if (replyToId) {
      items.push({
        type: 'field',
        name: 'reply_to_message_id',
        value: String(replyToId),
      });
    }
    items.push({
      type: 'file',
      fieldName: 'audio',
      filename: path.basename(audioPath),
      contentType: mime,
      filePath: audioPath,
    });
    if (params.thumbPath && fs.existsSync(params.thumbPath)) {
      items.push({
        type: 'file',
        fieldName: 'thumbnail',
        filename: 'thumb.jpg',
        contentType: 'image/jpeg',
        filePath: params.thumbPath,
      });
    }

    const msg = await telegramMultipartUpload<{ message_id: number }>(params.token, 'sendAudio', items);
    if (i === 0) firstAudioMsgId = msg.message_id;
  }

  let nextTarget = params.record.telegramTracklistTarget;
  if (useAudioCaption && firstAudioMsgId) {
    // Delete old comments if tracklist moved into audio caption
    if (
      params.record.telegramTracklistTarget?.placement === 'messages' &&
      params.record.telegramTracklistTarget.messageIds.length > 0
    ) {
      for (const oldId of params.record.telegramTracklistTarget.messageIds) {
        await telegramRequest(params.token, 'deleteMessage', {
          chat_id: params.record.telegramTracklistTarget.chatId,
          message_id: oldId,
        }).catch(() => {});
      }
    }
    nextTarget = {
      chatId: targetChannel,
      placement: 'audio_caption',
      messageIds: [firstAudioMsgId],
    };
  }

  return {
    channelId: targetChannel,
    audioMessageId: firstAudioMsgId || params.record.telegramAudioMessageId,
    tracklistTarget: nextTarget,
  };
}

export interface ParsedTelegramTargetInput {
  chatId?: string;
  messageId: number;
  isDiscussionComment: boolean;
}

export function parseTelegramTargetInput(rawInput: string): ParsedTelegramTargetInput {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Укажите ссылку на сообщение в Telegram или его числовой ID.');
  }

  if (/^\d{1,12}$/.test(trimmed)) {
    return {
      messageId: Number(trimmed),
      isDiscussionComment: false,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректная ссылка Telegram. Пример: https://t.me/channel/123?comment=456');
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 't.me' && host !== 'telegram.me') {
    throw new Error('Разрешены только ссылки с домена t.me.');
  }

  const commentParam = parsed.searchParams.get('comment');
  const parts = parsed.pathname.split('/').filter(Boolean);

  // Format: https://t.me/c/<internalId>/<messageId>[?comment=<commentMsgId>]
  if (parts[0] === 'c' && parts.length >= 3 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
    if (commentParam && /^\d+$/.test(commentParam)) {
      return {
        messageId: Number(commentParam),
        isDiscussionComment: true,
      };
    }
    return {
      chatId: `-100${parts[1]}`,
      messageId: Number(parts[2]),
      isDiscussionComment: false,
    };
  }

  // Format: https://t.me/<username>/<messageId>[?comment=<commentMsgId>]
  if (parts.length >= 2 && /^[A-Za-z0-9_]{3,}$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    if (commentParam && /^\d+$/.test(commentParam)) {
      return {
        messageId: Number(commentParam),
        isDiscussionComment: true,
      };
    }
    return {
      chatId: `@${parts[0]}`,
      messageId: Number(parts[1]),
      isDiscussionComment: false,
    };
  }

  throw new Error('Не удалось распознать ID сообщения из ссылки Telegram.');
}

async function safeEditMessageCaption(
  token: string,
  chatId: string,
  messageId: number,
  caption: string,
): Promise<boolean> {
  try {
    await telegramRequest(token, 'editMessageCaption', {
      chat_id: chatId,
      message_id: messageId,
      caption: caption.slice(0, 1024),
      parse_mode: 'HTML',
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes('message is not modified')) {
      return false;
    }
    // If it's a plain text message, Telegram requires editMessageText instead of editMessageCaption
    if (msg.toLowerCase().includes("message can't be edited")) {
      try {
        await telegramRequest(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: caption,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
        return true;
      } catch (textErr) {
        const textMsg = textErr instanceof Error ? textErr.message : String(textErr);
        if (textMsg.toLowerCase().includes('message is not modified')) {
          return false;
        }
      }
    }
    throw err;
  }
}

async function safeEditMessageText(
  token: string,
  chatId: string,
  messageId: number,
  text: string,
): Promise<boolean> {
  try {
    await telegramRequest(token, 'editMessageText', {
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
      return false;
    }
    // If it's a media message with caption (photo or audio), Telegram requires editMessageCaption
    if (msg.toLowerCase().includes("message can't be edited")) {
      try {
        await telegramRequest(token, 'editMessageCaption', {
          chat_id: chatId,
          message_id: messageId,
          caption: text.slice(0, 1024),
          parse_mode: 'HTML',
        });
        return true;
      } catch (captionErr) {
        const captionMsg = captionErr instanceof Error ? captionErr.message : String(captionErr);
        if (captionMsg.toLowerCase().includes('message is not modified')) {
          return false;
        }
      }
    }
    if (
      msg.toLowerCase().includes('bot is not a member of the supergroup chat') ||
      msg.toLowerCase().includes('bot is not a member of the chat')
    ) {
      throw new Error(
        'Бот не добавлен в группу комментариев (чат обсуждений) канала. Добавьте бота администратором в группу обсуждений вашего канала, либо выберите размещение «В аннотации к аудио».',
      );
    }
    throw err;
  }
}

export async function updatePublishedTelegramPost(params: {
  token: string;
  channelId: string;
  record: PublishedRecord;
  headerHtml: string;
  tracklistHtml: string;
  fullCaptionHtml: string;
  updateHeader: boolean;
  newCoverJpegBuffer?: Buffer;
  targetPlacement?: 'audio_caption' | 'messages';
  deleteOldCommentsWhenMoved?: boolean;
  overrideTargetInput?: string;
  overrideTargetKind?: 'tracklist_message' | 'audio_caption' | 'photo_caption';
}): Promise<{
  channelId: string;
  photoMessageId?: number;
  audioMessageId?: number;
  tracklistTarget?: TelegramTracklistTarget;
  deletedCommentCount?: number;
}> {
  let numericChannelId = params.record.telegramChannelId || params.channelId;
  let linkedChatId: string | undefined;
  try {
    const chatInfo = await telegramRequest<{ id: number; linked_chat_id?: number }>(
      params.token,
      'getChat',
      { chat_id: params.channelId },
    );
    numericChannelId = String(chatInfo.id);
    if (chatInfo.linked_chat_id) {
      linkedChatId = String(chatInfo.linked_chat_id);
    }
  } catch {
    // fallback to saved channelId
  }

  let photoMessageId =
    params.record.telegramPhotoMessageId ??
    (params.record.publishMode === 'photo_then_audio' ? params.record.telegramMessageId : undefined);
  let audioMessageId = params.record.telegramAudioMessageId;
  let tracklistTarget = params.record.telegramTracklistTarget
    ? {
        ...params.record.telegramTracklistTarget,
        messageIds: [...params.record.telegramTracklistTarget.messageIds],
      }
    : undefined;

  const replacePhotoCover = async (targetChatId: string, targetPhotoMsgId: number): Promise<void> => {
    if (!params.newCoverJpegBuffer) return;
    const mediaPayload: Record<string, unknown> = {
      type: 'photo',
      media: 'attach://photo',
    };
    if (params.headerHtml) {
      mediaPayload.caption = params.headerHtml.slice(0, 1024);
      mediaPayload.parse_mode = 'HTML';
    }
    await telegramMultipartUpload(params.token, 'editMessageMedia', [
      { type: 'field', name: 'chat_id', value: targetChatId },
      { type: 'field', name: 'message_id', value: String(targetPhotoMsgId) },
      { type: 'field', name: 'media', value: JSON.stringify(mediaPayload) },
      {
        type: 'file',
        fieldName: 'photo',
        filename: 'cover.jpg',
        contentType: 'image/jpeg',
        buffer: params.newCoverJpegBuffer,
      },
    ]);
  };

  if (params.overrideTargetInput?.trim()) {
    const parsed = parseTelegramTargetInput(params.overrideTargetInput);
    const kind = params.overrideTargetKind || 'tracklist_message';
    let targetChatId = parsed.chatId || numericChannelId;
    if (parsed.isDiscussionComment) {
      if (!linkedChatId) {
        throw new Error(
          'У канала не найдена привязанная группа комментариев. Убедитесь, что бот добавлен администратором в группу обсуждений, или вставьте прямую ссылку вида t.me/c/... на сообщение в группе.',
        );
      }
      targetChatId = linkedChatId;
    }

    if (kind === 'photo_caption') {
      photoMessageId = parsed.messageId;
      if (params.newCoverJpegBuffer) {
        await replacePhotoCover(targetChatId, parsed.messageId);
      } else {
        await safeEditMessageCaption(params.token, targetChatId, parsed.messageId, params.headerHtml);
      }
      return {
        channelId: numericChannelId,
        photoMessageId,
        audioMessageId,
        tracklistTarget,
      };
    }

    if (kind === 'audio_caption') {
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

  // 1. Update photo cover and/or header caption if applicable
  if (params.newCoverJpegBuffer) {
    if (!photoMessageId) {
      throw new Error(
        'Замена обложки в Telegram доступна для постов с фото-обложкой. Если у поста есть фотосообщение, укажите ссылку на него вручную («Подпись / фото обложки»).',
      );
    }
    await replacePhotoCover(numericChannelId, photoMessageId);
  } else if (params.updateHeader && photoMessageId && params.headerHtml) {
    await safeEditMessageCaption(params.token, numericChannelId, photoMessageId, params.headerHtml);
  }

  // 2. Resolve or apply tracklist update
  if (!tracklistTarget) {
    if (
      (params.record.publishMode === 'audio_with_tracklist' || params.record.publishMode === 'audio_only') &&
      params.record.telegramMessageId
    ) {
      audioMessageId = params.record.telegramMessageId;
      tracklistTarget = {
        chatId: numericChannelId,
        placement: 'audio_caption',
        messageIds: [params.record.telegramMessageId],
      };
    } else if (params.targetPlacement === 'audio_caption' && audioMessageId) {
      tracklistTarget = {
        chatId: numericChannelId,
        placement: 'audio_caption',
        messageIds: [audioMessageId],
      };
    } else if (params.targetPlacement === 'messages' && linkedChatId) {
      tracklistTarget = {
        chatId: linkedChatId,
        placement: 'messages',
        messageIds: [],
      };
    } else if (
      params.record.telegramMessageId &&
      params.updateHeader &&
      !params.tracklistHtml
    ) {
      await safeEditMessageCaption(
        params.token,
        numericChannelId,
        params.record.telegramMessageId,
        params.headerHtml,
      );
      return {
        channelId: numericChannelId,
        photoMessageId: params.record.telegramMessageId,
        audioMessageId,
        tracklistTarget,
      };
    } else {
      throw new Error(
        'Для этого поста (опубликованного до обновления) не сохранён ID сообщения с треклистом. Укажите ссылку на комментарий/пост с треклистом в Telegram ниже.',
      );
    }
  }

  let deletedCommentCount = 0;
  const desiredPlacement =
    params.targetPlacement ||
    (params.overrideTargetKind === 'audio_caption'
      ? 'audio_caption'
      : params.overrideTargetKind === 'tracklist_message'
        ? 'messages'
        : tracklistTarget.placement);

  if (desiredPlacement === 'audio_caption') {
    const targetAudioMsgId =
      audioMessageId ||
      params.record.telegramAudioMessageId ||
      (tracklistTarget.placement === 'audio_caption' ? tracklistTarget.messageIds[0] : undefined) ||
      params.record.telegramMessageId;
    if (!targetAudioMsgId) {
      throw new Error('Не найден ID аудиосообщения для размещения треклиста в аннотации.');
    }

    const useFullCaption = params.record.publishMode !== 'photo_then_audio';
    const captionToSet = useFullCaption ? params.fullCaptionHtml : params.tracklistHtml;
    let finalCaption = captionToSet;

    if (finalCaption.length > 1024) {
      const compacted = compactTracksText(finalCaption, 1010);
      if (compacted.compactedText.length <= 1024) {
        finalCaption = compacted.compactedText;
      } else {
        throw new Error(
          `Длина треклиста (${captionToSet.length} симв.) превышает лимит подписи в Telegram (1024 символа). Сократите лишний текст кнопкой «Сократить автоматически» или переключите размещение в комментарии.`,
        );
      }
    }

    // If moving from comments ('messages') to 'audio_caption', clean up previous comments
    if (
      tracklistTarget.placement === 'messages' &&
      params.deleteOldCommentsWhenMoved !== false &&
      tracklistTarget.messageIds.length > 0
    ) {
      for (const oldMsgId of tracklistTarget.messageIds) {
        try {
          await telegramRequest(params.token, 'deleteMessage', {
            chat_id: tracklistTarget.chatId,
            message_id: oldMsgId,
          });
          deletedCommentCount++;
        } catch {
          // ignore already deleted
        }
      }
    }

    await safeEditMessageCaption(params.token, numericChannelId, targetAudioMsgId, finalCaption);
    tracklistTarget = {
      chatId: numericChannelId,
      placement: 'audio_caption',
      messageIds: [targetAudioMsgId],
    };
    audioMessageId = targetAudioMsgId;
  } else {
    // Placement is 'messages' (in comments)
    if (!params.tracklistHtml) {
      throw new Error('Треклист не может быть пустым при размещении в комментариях.');
    }

    const targetAudioMsgId = audioMessageId || params.record.telegramAudioMessageId || params.record.telegramMessageId;

    // If moving from 'audio_caption' to 'messages', clear the audio caption
    if (tracklistTarget.placement === 'audio_caption' && targetAudioMsgId) {
      try {
        await safeEditMessageCaption(params.token, numericChannelId, targetAudioMsgId, '');
      } catch {
        // ignore
      }
    }

    const replyChatId =
      tracklistTarget.placement === 'messages' && tracklistTarget.chatId !== numericChannelId
        ? tracklistTarget.chatId
        : linkedChatId || tracklistTarget.chatId || numericChannelId;

    const chunks = splitTelegramChunks(params.tracklistHtml);
    const oldIds = tracklistTarget.placement === 'messages' ? tracklistTarget.messageIds : [];
    const newIds: number[] = [];

    for (let i = 0; i < chunks.length; i++) {
      if (i < oldIds.length) {
        let edited = false;
        try {
          edited = await safeEditMessageText(params.token, replyChatId, oldIds[i], chunks[i]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isUneditable =
            msg.toLowerCase().includes("message can't be edited") ||
            msg.toLowerCase().includes('message to edit not found');
          if (isUneditable) {
            // Old message cannot be edited (e.g. channel auto-forward, expired, or media message).
            // Attempt to clean it up, then send a new message below.
            try {
              await telegramRequest(params.token, 'deleteMessage', {
                chat_id: replyChatId,
                message_id: oldIds[i],
              });
            } catch {
              // ignore delete failure
            }
          } else {
            throw err;
          }
        }

        if (edited) {
          newIds.push(oldIds[i]);
          continue;
        }
      }

      try {
        const sent = await telegramRequest<{ message_id: number }>(params.token, 'sendMessage', {
          chat_id: replyChatId,
          text: chunks[i],
          parse_mode: 'HTML',
          ...(tracklistTarget.replyToMessageId
            ? { reply_to_message_id: tracklistTarget.replyToMessageId }
            : {}),
          disable_web_page_preview: true,
        });
        newIds.push(sent.message_id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.toLowerCase().includes('bot is not a member of the supergroup chat') ||
          msg.toLowerCase().includes('bot is not a member of the chat')
        ) {
          throw new Error(
            'Бот не добавлен в группу комментариев (чат обсуждений) канала. Добавьте бота администратором в группу обсуждений вашего канала, либо выберите размещение «В аннотации к аудио».',
          );
        }
        throw err;
      }
    }

    for (let i = chunks.length; i < oldIds.length; i++) {
      await telegramRequest(params.token, 'deleteMessage', {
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

  return {
    channelId: numericChannelId,
    photoMessageId,
    audioMessageId,
    tracklistTarget,
    deletedCommentCount,
  };
}

export async function deletePublishedTelegramPost(params: {
  token: string;
  channelId: string;
  record: PublishedRecord;
}): Promise<{ deletedCount: number; attemptedCount: number }> {
  let numericChannelId = params.record.telegramChannelId || params.channelId;
  try {
    const chatInfo = await telegramRequest<{ id: number }>(
      params.token,
      'getChat',
      { chat_id: params.channelId },
    );
    numericChannelId = String(chatInfo.id);
  } catch {
    // use saved channelId
  }

  const targets: Array<{ chatId: string; messageId: number }> = [];
  const seen = new Set<string>();
  const addTarget = (chatId: string | undefined, messageId: number | undefined) => {
    if (!chatId || !messageId) return;
    const key = `${chatId}:${messageId}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ chatId, messageId });
  };

  addTarget(numericChannelId, params.record.telegramPhotoMessageId);
  addTarget(numericChannelId, params.record.telegramAudioMessageId);
  addTarget(numericChannelId, params.record.telegramMessageId);

  if (params.record.telegramTracklistTarget) {
    for (const msgId of params.record.telegramTracklistTarget.messageIds) {
      addTarget(params.record.telegramTracklistTarget.chatId, msgId);
    }
  }

  let deletedCount = 0;
  for (const t of targets) {
    try {
      await telegramRequest(params.token, 'deleteMessage', {
        chat_id: t.chatId,
        message_id: t.messageId,
      });
      deletedCount++;
    } catch {
      // ignore if message already deleted or older than bot deletion window
    }
  }

  return { deletedCount, attemptedCount: targets.length };
}

interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type?: string;
  title?: string;
  username?: string;
}

interface TgMessageBrief {
  message_id: number;
  from?: TgUser;
  sender_chat?: TgChat;
  chat?: TgChat;
}

interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    is_automatic_forward?: boolean;
    from?: TgUser;
    chat: TgChat & { type: string };
    sender_chat?: TgChat;
    text?: string;
    caption?: string;
    forward_from?: TgUser;
    forward_from_chat?: TgChat;
    forward_from_message_id?: number;
    forward_origin?: {
      type?: string;
      chat?: TgChat;
      sender_chat?: TgChat;
      sender_user?: TgUser;
      sender_user_name?: string;
      message_id?: number;
    };
    reply_to_message?: TgMessageBrief;
  };
  channel_post?: {
    message_id: number;
    chat: TgChat;
    text?: string;
  };
}

interface BotMeInfo {
  id: number;
  username?: string;
  first_name?: string;
}

const botMeCache = new Map<string, BotMeInfo>();

async function getBotMeInfo(token: string): Promise<BotMeInfo | null> {
  const cached = botMeCache.get(token);
  if (cached) return cached;
  try {
    const me = await telegramRequest<BotMeInfo>(token, 'getMe', {});
    botMeCache.set(token, me);
    return me;
  } catch {
    return null;
  }
}

function formatUserLabel(user: TgUser): string {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  const handle = user.username ? `@${user.username}` : '';
  return [fullName, handle].filter(Boolean).join(' ');
}

function formatChatLabel(chat: TgChat): string {
  const handle = chat.username ? `@${chat.username}` : '';
  return [chat.title, handle].filter(Boolean).join(' ');
}

export function startTelegramBotPolling(handlers: {
  getCredentials: () => { token: string; channelId: string };
  onTracklistUrl: (url: string) => { title: string; id: string };
  getLatestList: () => Promise<Array<{ title: string; url: string; hasDownloadableSource: boolean }>>;
  shouldPoll?: () => boolean;
}): () => void {
  let stopped = false;
  let offset = 0;

  const loop = async () => {
    while (!stopped) {
      if (handlers.shouldPoll && !handlers.shouldPoll()) {
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      const { token, channelId } = handlers.getCredentials();
      if (!token) {
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }

      try {
        const json = await telegramRequest<{ result?: TgUpdate[] } | TgUpdate[]>(
          token,
          'getUpdates',
          {
            offset,
            timeout: 20,
            allowed_updates: ['message', 'channel_post'],
          },
          30_000,
        );
        const updates = Array.isArray(json) ? json : json.result;
        if (!Array.isArray(updates)) {
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }

        for (const upd of updates) {
          offset = Math.max(offset, upd.update_id + 1);
          const msg = upd.message;
          if (!msg) continue;
          const chatId = msg.chat.id;
          const text = (msg.text || msg.caption || '').trim();

          // Detect automatic channel forward into linked discussion group
          if (msg.is_automatic_forward) {
            const originChatId =
              msg.forward_origin?.chat?.id ??
              msg.forward_from_chat?.id ??
              msg.sender_chat?.id;
            const originMsgId =
              msg.forward_origin?.message_id ?? msg.forward_from_message_id;
            if (originChatId && originMsgId) {
              recordIncomingForward(originChatId, originMsgId, chatId, msg.message_id);
            }
            continue;
          }

          // Ignore non-private group messages unless they are commands
          if (msg.chat.type !== 'private' && !text.startsWith('/')) {
            continue;
          }

          const hasForward = Boolean(
            msg.forward_origin || msg.forward_from_chat || msg.forward_from,
          );
          if (hasForward && msg.chat.type === 'private') {
            const botInfo = await getBotMeInfo(token);
            const lines: string[] = ['<b>Определённые ID (пересланное сообщение):</b>'];

            const forwardedChat =
              msg.forward_origin?.chat ||
              msg.forward_origin?.sender_chat ||
              msg.forward_from_chat;
            const forwardedMsgId =
              msg.forward_origin?.message_id ?? msg.forward_from_message_id;
            const forwardedUser =
              msg.forward_origin?.sender_user || msg.forward_from;

            if (forwardedChat) {
              const label = formatChatLabel(forwardedChat);
              lines.push(
                `ID канала/чата: <code>${forwardedChat.id}</code>${label ? ` (${escapeHtml(label)})` : ''}`,
              );
              try {
                const chatMeta = await telegramRequest<{ linked_chat_id?: number }>(
                  token,
                  'getChat',
                  { chat_id: forwardedChat.id },
                );
                if (chatMeta.linked_chat_id) {
                  lines.push(`ID группы комментариев: <code>${chatMeta.linked_chat_id}</code>`);
                }
              } catch {
                // bot may not be admin in that channel
              }
            }

            if (forwardedMsgId) {
              lines.push(`ID сообщения в источнике: <code>${forwardedMsgId}</code>`);
            }

            if (forwardedUser) {
              const uLabel = formatUserLabel(forwardedUser);
              const kind = forwardedUser.is_bot ? 'ID пересланного бота' : 'ID пересланного пользователя';
              lines.push(
                `${kind}: <code>${forwardedUser.id}</code>${uLabel ? ` (${escapeHtml(uLabel)})` : ''}`,
              );
            } else if (msg.forward_origin?.type === 'hidden_user' && msg.forward_origin.sender_user_name) {
              lines.push(
                `Отправитель скрыл ID при пересылке (${escapeHtml(msg.forward_origin.sender_user_name)})`,
              );
            }

            lines.push('');
            lines.push(`ID этого сообщения: <code>${msg.message_id}</code>`);
            if (msg.from) {
              const selfLabel = formatUserLabel(msg.from);
              lines.push(
                `ID пользователя (вы): <code>${msg.from.id}</code>${selfLabel ? ` (${escapeHtml(selfLabel)})` : ''}`,
              );
            }
            if (botInfo) {
              lines.push(
                `ID этого бота: <code>${botInfo.id}</code>${botInfo.username ? ` (@${escapeHtml(botInfo.username)})` : ''}`,
              );
            }

            await telegramRequest(token, 'sendMessage', {
              chat_id: chatId,
              text: lines.join('\n'),
              parse_mode: 'HTML',
            }).catch(() => {});
            continue;
          }

          if (text.startsWith('/start') || text.startsWith('/help')) {
            const botInfo = await getBotMeInfo(token);
            const replyLines = [
              '<b>SetCast Bot активен</b>',
              `Текущий канал: <code>${escapeHtml(channelId || 'не задан')}</code>`,
              ...(botInfo
                ? [`ID бота: <code>${botInfo.id}</code>${botInfo.username ? ` (@${escapeHtml(botInfo.username)})` : ''}`]
                : []),
              '',
              'Команды:',
              '/id — показать ID канала, бота, пользователя и сообщения',
              '/latest — последние 5 релизов на 1001Tracklists',
              'Или отправьте ссылку на треклист <code>1001tracklists.com/tracklist/...</code>, чтобы поставить его в очередь публикации.',
              '',
              '<i>Подсказка: перешлите сюда любое сообщение (из канала, группы, от пользователя или бота) или отправьте ссылку t.me/..., чтобы узнать все его ID.</i>',
            ];
            await telegramRequest(token, 'sendMessage', {
              chat_id: chatId,
              text: replyLines.join('\n'),
              parse_mode: 'HTML',
            }).catch(() => {});
          } else if (/^\/id(?:@\w+)?(?:\s|$)/i.test(text)) {
            const botInfo = await getBotMeInfo(token);
            const chatLabel = formatChatLabel(msg.chat);
            const idLines: string[] = [
              '<b>Идентификаторы Telegram:</b>',
              `ID чата: <code>${chatId}</code>${chatLabel ? ` (${escapeHtml(chatLabel)})` : ''}`,
              `ID сообщения: <code>${msg.message_id}</code>`,
            ];

            if (msg.from) {
              const userLabel = formatUserLabel(msg.from);
              const role = msg.from.is_bot ? 'ID бота-отправителя' : 'ID пользователя';
              idLines.push(
                `${role}: <code>${msg.from.id}</code>${userLabel ? ` (${escapeHtml(userLabel)})` : ''}`,
              );
            }

            if (botInfo) {
              idLines.push(
                `ID бота: <code>${botInfo.id}</code>${botInfo.username ? ` (@${escapeHtml(botInfo.username)})` : ''}`,
              );
            }

            if (channelId) {
              idLines.push(`ID подключённого канала: <code>${escapeHtml(channelId)}</code>`);
              try {
                const chMeta = await telegramRequest<{ id: number; linked_chat_id?: number }>(
                  token,
                  'getChat',
                  { chat_id: channelId },
                );
                if (String(chMeta.id) !== channelId) {
                  idLines.push(`Числовой ID канала: <code>${chMeta.id}</code>`);
                }
                if (chMeta.linked_chat_id) {
                  idLines.push(`ID группы комментариев: <code>${chMeta.linked_chat_id}</code>`);
                }
              } catch {
                // ignore
              }
            }

            if (msg.reply_to_message) {
              idLines.push('');
              idLines.push('<b>В ответ на сообщение:</b>');
              idLines.push(`ID сообщения: <code>${msg.reply_to_message.message_id}</code>`);
              if (msg.reply_to_message.sender_chat) {
                const scLabel = formatChatLabel(msg.reply_to_message.sender_chat);
                idLines.push(
                  `ID канала/чата: <code>${msg.reply_to_message.sender_chat.id}</code>${scLabel ? ` (${escapeHtml(scLabel)})` : ''}`,
                );
              }
              if (msg.reply_to_message.from) {
                const rUser = msg.reply_to_message.from;
                const rLabel = formatUserLabel(rUser);
                idLines.push(
                  `${rUser.is_bot ? 'ID бота' : 'ID пользователя'}: <code>${rUser.id}</code>${rLabel ? ` (${escapeHtml(rLabel)})` : ''}`,
                );
              }
            }

            await telegramRequest(token, 'sendMessage', {
              chat_id: chatId,
              text: idLines.join('\n'),
              parse_mode: 'HTML',
            }).catch(() => {});
          } else if (text.startsWith('/latest')) {
            try {
              const list = await handlers.getLatestList();
              const audioItems = list.filter((i) => i.hasDownloadableSource).slice(0, 5);
              const body =
                audioItems.length > 0
                  ? audioItems
                      .map((item, idx) => `${idx + 1}. <a href="${escapeHtml(item.url)}">${escapeHtml(item.title)}</a>`)
                      .join('\n')
                  : 'Свежих релизов с доступным аудио пока не найдено.';
              await telegramRequest(token, 'sendMessage', {
                chat_id: chatId,
                text: `<b>Новые сеты на 1001Tracklists:</b>\n\n${body}`,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
              }).catch(() => {});
            } catch {
              // ignore
            }
          } else if (/^https?:\/\/(?:t\.me|telegram\.me)\/\S+$/i.test(text) && msg.chat.type === 'private') {
            try {
              const parsed = parseTelegramTargetInput(text);
              const botInfo = await getBotMeInfo(token);
              const lines: string[] = ['<b>ID из ссылки Telegram:</b>'];
              if (parsed.isDiscussionComment) {
                lines.push(`ID комментария (сообщения): <code>${parsed.messageId}</code>`);
                if (channelId) {
                  try {
                    const chMeta = await telegramRequest<{ id: number; linked_chat_id?: number }>(
                      token,
                      'getChat',
                      { chat_id: channelId },
                    );
                    lines.push(`ID канала: <code>${chMeta.id}</code>`);
                    if (chMeta.linked_chat_id) {
                      lines.push(`ID группы комментариев: <code>${chMeta.linked_chat_id}</code>`);
                    }
                  } catch {
                    // ignore
                  }
                }
              } else {
                if (parsed.chatId) {
                  lines.push(`ID канала/чата: <code>${escapeHtml(parsed.chatId)}</code>`);
                  try {
                    const chMeta = await telegramRequest<{ id: number; title?: string; linked_chat_id?: number }>(
                      token,
                      'getChat',
                      { chat_id: parsed.chatId },
                    );
                    if (String(chMeta.id) !== parsed.chatId) {
                      lines.push(`Числовой ID: <code>${chMeta.id}</code>`);
                    }
                    if (chMeta.linked_chat_id) {
                      lines.push(`ID группы комментариев: <code>${chMeta.linked_chat_id}</code>`);
                    }
                  } catch {
                    // ignore
                  }
                }
                lines.push(`ID сообщения: <code>${parsed.messageId}</code>`);
              }
              if (msg.from) {
                lines.push(`Ваш ID (пользователь): <code>${msg.from.id}</code>`);
              }
              if (botInfo) {
                lines.push(
                  `ID бота: <code>${botInfo.id}</code>${botInfo.username ? ` (@${escapeHtml(botInfo.username)})` : ''}`,
                );
              }
              await telegramRequest(token, 'sendMessage', {
                chat_id: chatId,
                text: lines.join('\n'),
                parse_mode: 'HTML',
              }).catch(() => {});
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : 'Не удалось разобрать ссылку Telegram';
              await telegramRequest(token, 'sendMessage', {
                chat_id: chatId,
                text: `Ошибка: ${escapeHtml(errMsg)}`,
                parse_mode: 'HTML',
              }).catch(() => {});
            }
          } else if (/https?:\/\/(?:www\.)?(?:1001tracklists\.com|1001\.tl)\/\S+/i.test(text)) {
            const match = text.match(/https?:\/\/(?:www\.)?(?:1001tracklists\.com|1001\.tl)\/\S+/i);
            if (match) {
              try {
                const job = handlers.onTracklistUrl(match[0]);
                await telegramRequest(token, 'sendMessage', {
                  chat_id: chatId,
                  text: `Добавлено в очередь обработки (<code>${escapeHtml(job.id)}</code>). После конвертации сет появится в канале.`,
                  parse_mode: 'HTML',
                }).catch(() => {});
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : 'Ошибка ссылки';
                await telegramRequest(token, 'sendMessage', {
                  chat_id: chatId,
                  text: `Ошибка: ${escapeHtml(errMsg)}`,
                  parse_mode: 'HTML',
                }).catch(() => {});
              }
            }
          }
        }
      } catch {
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };

  void loop();
  return () => {
    stopped = true;
  };
}
