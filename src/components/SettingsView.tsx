import { CheckCircle2, Cloud, Database, FileKey2, Globe, Play, RefreshCw, Save, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  AppSettings,
  AudioFormat,
  CloudDbStatus,
  GenreOption,
  MtprotoConfigStatus,
  PublishMode,
  ScraperProxyStatus,
  TelegramConfigStatus,
  YouTubeCookiesStatus,
} from '../../shared/types.ts';

interface SettingsViewProps {
  settings: AppSettings;
  genres: GenreOption[];
  telegramConfig: TelegramConfigStatus;
  mtprotoConfig: MtprotoConfigStatus;
  proxyStatus: ScraperProxyStatus;
  youtubeCookiesStatus: YouTubeCookiesStatus;
  cloudStatus: CloudDbStatus;
  autoPollStatus: {
    lastPollAt: string | null;
    lastPollResult: { scanned: number; enqueued: number } | null;
  };
  onSaveTelegram: (payload: { botToken?: string; channelId: string }) => Promise<{
    botUsername: string;
    channelTitle: string;
  }>;
  onSaveMtproto: (payload: { apiId?: string; apiHash?: string }) => Promise<{
    botUsername: string;
    hasSession: boolean;
  }>;
  onDeleteMtproto: () => Promise<void>;
  onSaveProxy: (proxyUrl: string) => Promise<{ proxy: ScraperProxyStatus; testedCount: number }>;
  onSaveYouTubeCookies: (content: string) => Promise<YouTubeCookiesStatus>;
  onDeleteYouTubeCookies: () => Promise<YouTubeCookiesStatus>;
  onConnectCloudDb: (payload: { url: string; secret?: string }) => Promise<CloudDbStatus>;
  onSyncCloudDb: () => Promise<CloudDbStatus>;
  onDisconnectCloudDb: () => Promise<CloudDbStatus>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onTriggerPollNow: () => Promise<{ scanned: number; enqueued: number }>;
}

export function SettingsView({
  settings,
  genres,
  telegramConfig,
  mtprotoConfig,
  proxyStatus,
  youtubeCookiesStatus,
  cloudStatus,
  autoPollStatus,
  onSaveTelegram,
  onSaveMtproto,
  onDeleteMtproto,
  onSaveProxy,
  onSaveYouTubeCookies,
  onDeleteYouTubeCookies,
  onConnectCloudDb,
  onSyncCloudDb,
  onDisconnectCloudDb,
  onSaveSettings,
  onTriggerPollNow,
}: SettingsViewProps) {
  const [botToken, setBotToken] = useState('');
  const [channelId, setChannelId] = useState(telegramConfig.channelId || '');
  const [tgSaving, setTgSaving] = useState(false);
  const [tgMessage, setTgMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [apiIdInput, setApiIdInput] = useState('');
  const [apiHashInput, setApiHashInput] = useState('');
  const [mtSaving, setMtSaving] = useState(false);
  const [mtMessage, setMtMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [proxyInput, setProxyInput] = useState('');
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyMessage, setProxyMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [cookiesInput, setCookiesInput] = useState('');
  const [cookiesSaving, setCookiesSaving] = useState(false);
  const [cookiesMessage, setCookiesMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const cookiesFileInputRef = useRef<HTMLInputElement | null>(null);

  const [cloudUrlInput, setCloudUrlInput] = useState(cloudStatus.url || '');
  const [cloudSecretInput, setCloudSecretInput] = useState('');
  const [cloudSaving, setCloudSaving] = useState(false);
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const [cloudMessage, setCloudMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [draft, setDraft] = useState<AppSettings>(settings);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsSavedMsg, setSettingsSavedMsg] = useState<string | null>(null);
  const [pollRunning, setPollRunning] = useState(false);
  const [pollFeedback, setPollFeedback] = useState<string | null>(null);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  useEffect(() => {
    if (cloudStatus.url) {
      setCloudUrlInput((prev) => prev || cloudStatus.url);
    }
  }, [cloudStatus.url]);

  const handleVerifyTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgSaving(true);
    setTgMessage(null);
    try {
      const verified = await onSaveTelegram({
        botToken: botToken.trim() || undefined,
        channelId: channelId.trim(),
      });
      setBotToken('');
      setTgMessage({
        type: 'ok',
        text: `Подключено: бот @${verified.botUsername} → канал «${verified.channelTitle}»`,
      });
    } catch (err) {
      setTgMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Ошибка проверки Telegram бота',
      });
    } finally {
      setTgSaving(false);
    }
  };

  const handleVerifyMtproto = async (e: React.FormEvent) => {
    e.preventDefault();
    setMtSaving(true);
    setMtMessage(null);
    try {
      const verified = await onSaveMtproto({
        apiId: apiIdInput.trim() || undefined,
        apiHash: apiHashInput.trim() || undefined,
      });
      setApiIdInput('');
      setApiHashInput('');
      setMtMessage({
        type: 'ok',
        text: `MTProto подключён${verified.botUsername ? ` (@${verified.botUsername})` : ''} — теперь файлы больше 50 МБ (до 2 ГБ) загружаются в высоком качестве без сжатия.`,
      });
    } catch (err) {
      setMtMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Ошибка подключения MTProto',
      });
    } finally {
      setMtSaving(false);
    }
  };

  const handleDeleteMtproto = async () => {
    setMtSaving(true);
    setMtMessage(null);
    try {
      await onDeleteMtproto();
      setApiIdInput('');
      setApiHashInput('');
      setMtMessage({
        type: 'ok',
        text: 'MTProto отключён. Возврат к стандартному лимиту Telegram Bot API (до 50 МБ).',
      });
    } catch (err) {
      setMtMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось отключить MTProto',
      });
    } finally {
      setMtSaving(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSettingsSaving(true);
    setSettingsSavedMsg(null);
    try {
      await onSaveSettings(draft);
      setSettingsSavedMsg('Настройки сохранены');
      setTimeout(() => setSettingsSavedMsg(null), 3000);
    } finally {
      setSettingsSaving(false);
    }
  };

  const toggleGenre = (slug: string) => {
    if (!slug) return;
    setDraft((prev) => {
      const exists = prev.autoPublishGenres.includes(slug);
      return {
        ...prev,
        autoPublishGenres: exists
          ? prev.autoPublishGenres.filter((g) => g !== slug)
          : [...prev.autoPublishGenres, slug],
      };
    });
  };

  const handleRunPoll = async () => {
    setPollRunning(true);
    setPollFeedback(null);
    try {
      const res = await onTriggerPollNow();
      setPollFeedback(`Проверено релизов: ${res.scanned}. Добавлено в очередь: ${res.enqueued}.`);
    } catch (err) {
      setPollFeedback(err instanceof Error ? err.message : 'Ошибка проверки');
    } finally {
      setPollRunning(false);
    }
  };

  const handleSaveProxy = async (e: React.FormEvent, clear = false) => {
    e.preventDefault();
    setProxySaving(true);
    setProxyMessage(null);
    try {
      const target = clear ? '' : proxyInput.trim();
      const res = await onSaveProxy(target);
      setProxyInput('');
      setProxyMessage({
        type: 'ok',
        text: clear
          ? 'Прокси отключён'
          : `Прокси подключён (${res.proxy.maskedUrl}) — загружено ${res.testedCount} релизов без блокировки`,
      });
    } catch (err) {
      setProxyMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Ошибка проверки прокси',
      });
    } finally {
      setProxySaving(false);
    }
  };

  const handleCookiesFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setCookiesSaving(true);
    setCookiesMessage(null);
    try {
      const text = await file.text();
      const saved = await onSaveYouTubeCookies(text);
      setCookiesInput('');
      setCookiesMessage({
        type: 'ok',
        text: `Файл ${file.name} загружен и сохранён (${saved.lineCount} строк cookies).`,
      });
    } catch (err) {
      setCookiesMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось загрузить cookies.txt',
      });
    } finally {
      setCookiesSaving(false);
    }
  };

  const handleSaveCookies = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cookiesInput.trim()) return;
    setCookiesSaving(true);
    setCookiesMessage(null);
    try {
      const saved = await onSaveYouTubeCookies(cookiesInput);
      setCookiesInput('');
      setCookiesMessage({
        type: 'ok',
        text: `Cookies для YouTube сохранены (${saved.lineCount} строк).`,
      });
    } catch (err) {
      setCookiesMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось сохранить cookies.txt',
      });
    } finally {
      setCookiesSaving(false);
    }
  };

  const handleDeleteCookies = async () => {
    setCookiesSaving(true);
    setCookiesMessage(null);
    try {
      await onDeleteYouTubeCookies();
      setCookiesInput('');
      setCookiesMessage({
        type: 'ok',
        text: 'Cookies для YouTube удалены.',
      });
    } catch (err) {
      setCookiesMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось удалить cookies',
      });
    } finally {
      setCookiesSaving(false);
    }
  };

  const handleConnectCloud = async (e: React.FormEvent) => {
    e.preventDefault();
    setCloudSaving(true);
    setCloudMessage(null);
    try {
      const status = await onConnectCloudDb({
        url: cloudUrlInput.trim(),
        secret: cloudSecretInput.trim() || undefined,
      });
      setCloudSecretInput('');
      setCloudMessage({
        type: 'ok',
        text: status.d1Ready
          ? 'Cloudflare D1 подключена и синхронизирована. Все изменения в вебе и GitHub Actions теперь используют общую базу.'
          : 'Worker доступен, но binding D1 (DB) ещё не привязан в Cloudflare Dashboard.',
      });
    } catch (err) {
      setCloudMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось подключиться к Cloudflare Worker',
      });
    } finally {
      setCloudSaving(false);
    }
  };

  const handleSyncCloudNow = async () => {
    setCloudSyncing(true);
    setCloudMessage(null);
    try {
      await onSyncCloudDb();
      setCloudMessage({
        type: 'ok',
        text: 'Данные успешно синхронизированы с Cloudflare D1.',
      });
    } catch (err) {
      setCloudMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось синхронизироваться с Cloudflare D1',
      });
    } finally {
      setCloudSyncing(false);
    }
  };

  const handleDisconnectCloud = async () => {
    setCloudSaving(true);
    setCloudMessage(null);
    try {
      await onDisconnectCloudDb();
      setCloudSecretInput('');
      setCloudMessage({
        type: 'ok',
        text: 'Общая база Cloudflare D1 отключена (используется только локальная SQLite этого сервера).',
      });
    } catch (err) {
      setCloudMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось отключить Cloudflare D1',
      });
    } finally {
      setCloudSaving(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-6">
      {/* Section 1: Telegram Bot Connection */}
      <form
        onSubmit={handleVerifyTelegram}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Подключение Telegram-бота</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Создайте бота у @BotFather, добавьте его администратором в ваш канал и укажите токен и ID канала.
            </p>
          </div>
          {telegramConfig.configured && !telegramConfig.connectionError && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
              <CheckCircle2 className="w-4 h-4" />
              {telegramConfig.botUsername
                ? `@${telegramConfig.botUsername} → ${telegramConfig.channelTitle || telegramConfig.channelId}`
                : 'Подключен'}
            </span>
          )}
        </div>

        {telegramConfig.connectionError && !tgMessage && (
          <div className="text-xs px-3.5 py-2.5 rounded-lg border bg-amber-50 dark:bg-amber-500/10 border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-300">
            {telegramConfig.connectionError}
          </div>
        )}

        {telegramConfig.configured && !telegramConfig.connectionError && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              telegramConfig.linkedChatId
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/25 text-emerald-800 dark:text-emerald-300'
                : 'bg-slate-50 dark:bg-white/5 border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300'
            }`}
          >
            {telegramConfig.linkedChatId
              ? 'Комментарии в канале включены: треклист с кликабельными таймкодами будет публиковаться прямо в комментарии под аудиофайлом (добавьте бота также в группу обсуждения канала).'
              : 'Группа обсуждения (комментарии) у канала не привязана — треклист с кликабельными таймкодами будет добавлен в подпись/ответ к аудиофайлу.'}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Bot Token
            </label>
            <input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={
                telegramConfig.maskedToken
                  ? `Активен (${telegramConfig.maskedToken}) — введите новый для замены`
                  : '123456789:ABCdefGHIjklmNOP...'
              }
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              {telegramConfig.fromEnv
                ? 'Загружен из переменных окружения сервера.'
                : 'Хранится только в оперативной памяти сервера (для постоянной работы задайте TELEGRAM_BOT_TOKEN в Secrets).'}
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              ID или @username канала
            </label>
            <input
              type="text"
              value={channelId}
              onChange={(e) => setChannelId(e.target.value)}
              placeholder="@my_dj_channel или -1001234567890"
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Для приватного канала укажите числовой ID вида -100...
            </p>
          </div>
        </div>

        {tgMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              tgMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {tgMessage.text}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={tgSaving}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {tgSaving ? 'Проверка подключения...' : 'Проверить и сохранить бота'}
          </button>
        </div>
      </form>

      {/* Section 1b: MTProto for large files (>50 MB up to 2 GB) */}
      <form
        onSubmit={handleVerifyMtproto}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              MTProto для файлов больше 50 МБ (до 2 ГБ)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Стандартный Bot API ограничивает файлы 50 МБ. Укажите{' '}
              <span className="font-mono">API ID</span> и <span className="font-mono">API Hash</span> с{' '}
              <span className="font-mono">my.telegram.org</span>, чтобы бот загружал длинные миксы до 2 ГБ в 320 kbps / AAC без сжатия.
            </p>
          </div>
          {mtprotoConfig.configured && !mtprotoConfig.connectionError && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
              <CheckCircle2 className="w-4 h-4" />
              {mtprotoConfig.hasSession ? 'Сессия активна · до 2 ГБ' : 'Настроен · до 2 ГБ'}
            </span>
          )}
        </div>

        {mtprotoConfig.connectionError && !mtMessage && (
          <div className="text-xs px-3.5 py-2.5 rounded-lg border bg-amber-50 dark:bg-amber-500/10 border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-300">
            {mtprotoConfig.connectionError}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              API ID (my.telegram.org)
            </label>
            <input
              type="text"
              inputMode="numeric"
              value={apiIdInput}
              onChange={(e) => setApiIdInput(e.target.value)}
              placeholder={
                mtprotoConfig.maskedApiId
                  ? `Активен (${mtprotoConfig.maskedApiId}) — введите новый для замены`
                  : 'Например: 12345678'
              }
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              API Hash (my.telegram.org)
            </label>
            <input
              type="password"
              value={apiHashInput}
              onChange={(e) => setApiHashInput(e.target.value)}
              placeholder={
                mtprotoConfig.maskedApiHash
                  ? `Активен (${mtprotoConfig.maskedApiHash}) — введите новый для замены`
                  : '32 символа (a1b2c3d4...)'
              }
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              {mtprotoConfig.fromEnv
                ? 'Загружен из переменных окружения TELEGRAM_API_ID / TELEGRAM_API_HASH.'
                : 'Использует уже подключённого бота без входа по номеру телефона. Сессия кэшируется в БД сервера.'}
            </p>
          </div>
        </div>

        {mtMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              mtMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {mtMessage.text}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {mtprotoConfig.configured && !mtprotoConfig.fromEnv && (
            <button
              type="button"
              disabled={mtSaving}
              onClick={() => void handleDeleteMtproto()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Отключить MTProto
            </button>
          )}
          <button
            type="submit"
            disabled={mtSaving || !telegramConfig.configured}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {mtSaving ? 'Авторизация MTProto...' : 'Проверить и включить MTProto'}
          </button>
        </div>
      </form>

      {/* Section 2: Audio Format, Formatting & Auto-Poll */}
      <form
        onSubmit={handleSaveSettings}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="pb-4 border-b border-slate-200 dark:border-white/10">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Аудио, оформление и автопостинг</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {mtprotoConfig.configured
              ? 'MTProto активен: аудио скачивается в высоком качестве (до 320 kbps / оригинал AAC) и отправляется одним целым файлом до 2 ГБ.'
              : 'Сеты всегда сохраняются и отправляются одним целым файлом (битрейт автоматически подбирается под лимит Bot API 50 МБ; подключите MTProto выше для загрузки до 2 ГБ).'}
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Формат аудио по умолчанию
            </label>
            <select
              value={draft.audioFormat}
              onChange={(e) => setDraft({ ...draft, audioFormat: e.target.value as AudioFormat })}
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-sky-500"
            >
              <option value="mp3">MP3 (универсальный с вшитой обложкой ID3)</option>
              <option value="m4a">M4A / AAC (компактнее для длинных сетов)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Режим публикации в Telegram
            </label>
            <select
              value={draft.publishMode}
              onChange={(e) => setDraft({ ...draft, publishMode: e.target.value as PublishMode })}
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-sky-500"
            >
              <option value="photo_then_audio">Обложка → Аудио → Треклист с таймкодами в комментариях</option>
              <option value="audio_with_tracklist">Аудиофайл с подписью и треклистом</option>
              <option value="audio_only">Только аудиофайл с краткой подписью</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
          <label className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.includeGenresHashtags}
              onChange={(e) => setDraft({ ...draft, includeGenresHashtags: e.target.checked })}
              className="mt-0.5 rounded border-slate-300 dark:border-white/20 bg-transparent text-sky-500"
            />
            <span className="text-xs text-slate-700 dark:text-slate-300">
              Добавлять хештеги жанров в описание поста
            </span>
          </label>

          <label className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.includeSourceLink}
              onChange={(e) => setDraft({ ...draft, includeSourceLink: e.target.checked })}
              className="mt-0.5 rounded border-slate-300 dark:border-white/20 bg-transparent text-sky-500"
            />
            <span className="text-xs text-slate-700 dark:text-slate-300">
              Указывать ссылку на источник 1001Tracklists
            </span>
          </label>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
            Подпись в конце поста (опционально)
          </label>
          <input
            type="text"
            value={draft.customFooter}
            onChange={(e) => setDraft({ ...draft, customFooter: e.target.value })}
            placeholder="Например: Подписывайтесь на @my_channel"
            className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
          />
        </div>

        {/* Auto-poll settings */}
        <div className="pt-4 border-t border-slate-200 dark:border-white/10 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.autoPollEnabled}
                onChange={(e) => setDraft({ ...draft, autoPollEnabled: e.target.checked })}
                className="rounded border-slate-300 dark:border-white/20 bg-transparent text-sky-500"
              />
              <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Автоматически отслеживать и публиковать новые сеты
              </span>
            </label>

            <div className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <span>Интервал (мин):</span>
              <input
                type="number"
                min={5}
                max={360}
                value={draft.autoPollIntervalMinutes}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    autoPollIntervalMinutes: Number(e.target.value) || 30,
                  })
                }
                className="w-20 h-8 px-2 text-xs bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          <div>
            <div className="text-xs font-medium text-slate-700 dark:text-slate-300 mb-2">
              Жанры для автопубликации (если ничего не выбрано — все выходящие сеты с аудио):
            </div>
            <div className="flex flex-wrap gap-1.5">
              {genres
                .filter((g) => g.slug !== '')
                .map((g) => {
                  const selected = draft.autoPublishGenres.includes(g.slug);
                  return (
                    <button
                      key={g.slug}
                      type="button"
                      onClick={() => toggleGenre(g.slug)}
                      className={`px-2.5 py-1 rounded-md text-xs transition-colors border ${
                        selected
                          ? 'bg-sky-50 dark:bg-sky-500/20 border-sky-300 dark:border-sky-500/40 text-sky-700 dark:text-sky-300'
                          : 'bg-slate-50 dark:bg-[#0B0E14] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {g.label}
                    </button>
                  );
                })}
            </div>
          </div>

          {(autoPollStatus.lastPollAt || pollFeedback) && (
            <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              {pollFeedback ||
                `Последняя проверка: ${new Date(autoPollStatus.lastPollAt!).toLocaleString('ru-RU')} (проверено ${autoPollStatus.lastPollResult?.scanned ?? 0}, добавлено ${autoPollStatus.lastPollResult?.enqueued ?? 0})`}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <button
            type="button"
            disabled={pollRunning || !telegramConfig.configured}
            onClick={handleRunPoll}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 disabled:opacity-40 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            {pollRunning ? 'Сканирование...' : 'Запустить автопроверку сейчас'}
          </button>

          <div className="flex items-center gap-3">
            {settingsSavedMsg && (
              <span className="text-xs text-emerald-600 dark:text-emerald-400">{settingsSavedMsg}</span>
            )}
            <button
              type="submit"
              disabled={settingsSaving}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              {settingsSaving ? 'Сохранение...' : 'Сохранить параметры'}
            </button>
          </div>
        </div>
      </form>

      {/* Section 3: Optional HTTP/HTTPS Proxy for 1001Tracklists */}
      <form
        onSubmit={(e) => void handleSaveProxy(e, false)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Globe className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              Прокси для 1001Tracklists (обход блокировки IP)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Если 1001Tracklists временно ограничивает запросы с общего IP облака, укажите ваш HTTP/HTTPS-прокси (например, резидентский или личный VPS). Можно также задать переменную TRACKLISTS_PROXY_URL в Secrets.
            </p>
          </div>
          {proxyStatus.configured && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap font-mono">
              {proxyStatus.maskedUrl}
            </span>
          )}
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
            HTTP/HTTPS Proxy URL
          </label>
          <input
            type="password"
            value={proxyInput}
            onChange={(e) => setProxyInput(e.target.value)}
            placeholder={
              proxyStatus.configured
                ? `Активен (${proxyStatus.maskedUrl}) — введите новый для замены`
                : 'http://login:password@1.2.3.4:8080'
            }
            className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
          />
          <p className="text-[11px] text-slate-500 mt-1">
            Хранится только в оперативной памяти сервера и не записывается на диск.
          </p>
        </div>

        {proxyMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              proxyMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {proxyMessage.text}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {proxyStatus.configured && (
            <button
              type="button"
              disabled={proxySaving}
              onClick={(e) => void handleSaveProxy(e, true)}
              className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 transition-colors"
            >
              Отключить прокси
            </button>
          )}
          <button
            type="submit"
            disabled={proxySaving || !proxyInput.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {proxySaving ? 'Проверка прокси...' : 'Проверить и применить прокси'}
          </button>
        </div>
      </form>

      {/* Section 4: YouTube cookies.txt */}
      <form
        onSubmit={(e) => void handleSaveCookies(e)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <FileKey2 className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              YouTube cookies.txt (обход проверки на бота)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Экспортируйте cookies со страницы youtube.com в формате Netscape (расширением «Get cookies.txt LOCALLY» в режиме инкогнито) и загрузите файл или вставьте текст ниже.
            </p>
          </div>
          {youtubeCookiesStatus.configured && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
              <CheckCircle2 className="w-4 h-4" />
              Активны ({youtubeCookiesStatus.lineCount} строк)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={cookiesFileInputRef}
            type="file"
            accept=".txt,text/plain"
            onChange={(e) => void handleCookiesFileChange(e)}
            className="hidden"
          />
          <button
            type="button"
            disabled={cookiesSaving}
            onClick={() => cookiesFileInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 disabled:opacity-50 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            Выбрать файл cookies.txt
          </button>
          {youtubeCookiesStatus.updatedAt && (
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Обновлены: {new Date(youtubeCookiesStatus.updatedAt).toLocaleString('ru-RU')}
            </span>
          )}
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
            Или вставьте содержимое cookies.txt вручную
          </label>
          <textarea
            rows={4}
            value={cookiesInput}
            onChange={(e) => setCookiesInput(e.target.value)}
            placeholder={
              youtubeCookiesStatus.configured
                ? `Cookies уже сохранены (${youtubeCookiesStatus.lineCount} строк) — вставьте новые или выберите файл для замены`
                : '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t...'
            }
            className="w-full p-3 text-xs bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
          />
          <p className="text-[11px] text-slate-500 mt-1">
            Передаются в yt-dlp только при загрузке ссылок YouTube и хранятся в базе сервера.
          </p>
        </div>

        {cookiesMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              cookiesMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {cookiesMessage.text}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {youtubeCookiesStatus.configured && (
            <button
              type="button"
              disabled={cookiesSaving}
              onClick={() => void handleDeleteCookies()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Удалить cookies
            </button>
          )}
          <button
            type="submit"
            disabled={cookiesSaving || !cookiesInput.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {cookiesSaving ? 'Сохранение...' : 'Сохранить cookies'}
          </button>
        </div>
      </form>

      {/* Section 5: Shared Cloudflare D1 Database & Serverless Worker */}
      <form
        onSubmit={(e) => void handleConnectCloud(e)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Database className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              Общая база Cloudflare D1 (Web + GitHub Actions)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Подключите ваш Cloudflare Worker с привязанной SQL-базой D1 (<code className="font-mono">DB</code>), чтобы веб-интерфейс и GitHub Actions использовали единые историю постов, очередь, настройки и статус недостающих треклистов/аудио.
            </p>
          </div>
          {cloudStatus.configured && (
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${
                cloudStatus.connected && cloudStatus.d1Ready !== false
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              <CheckCircle2 className="w-4 h-4" />
              {cloudStatus.connected
                ? cloudStatus.d1Ready === false
                  ? 'Worker подключён · нет D1 (DB)'
                  : 'D1 синхронизирована'
                : 'Настроено (проверка...)'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              URL Cloudflare Worker
            </label>
            <input
              type="url"
              value={cloudUrlInput}
              onChange={(e) => setCloudUrlInput(e.target.value)}
              placeholder="https://setcast.your-subdomain.workers.dev"
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Тот же URL, который задан в GitHub Secret <span className="font-mono">CF_STATE_URL</span>.
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              STATE_SECRET (Bearer-ключ базы)
            </label>
            <input
              type="password"
              value={cloudSecretInput}
              onChange={(e) => setCloudSecretInput(e.target.value)}
              placeholder={
                cloudStatus.maskedSecret
                  ? `Активен (${cloudStatus.maskedSecret}) — введите новый для замены`
                  : 'Секрет STATE_SECRET из Cloudflare Worker'
              }
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              {cloudStatus.fromEnv
                ? 'Параметры также переданы через CF_STATE_URL / CF_STATE_SECRET.'
                : 'Сохраняется локально для автоматической двусторонней синхронизации.'}
            </p>
          </div>
        </div>

        {(cloudStatus.lastSyncAt || cloudStatus.lastError) && (
          <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-3 font-mono tabular-nums">
            {cloudStatus.lastSyncAt && (
              <span>Последняя синхронизация: {new Date(cloudStatus.lastSyncAt).toLocaleString('ru-RU')}</span>
            )}
            {cloudStatus.lastError && !cloudMessage && (
              <span className="text-amber-600 dark:text-amber-400 font-sans">
                {cloudStatus.lastError}
              </span>
            )}
          </div>
        )}

        {cloudMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              cloudMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {cloudMessage.text}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {cloudStatus.configured && (
              <button
                type="button"
                disabled={cloudSyncing || cloudSaving}
                onClick={() => void handleSyncCloudNow()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 disabled:opacity-50 text-slate-800 dark:text-slate-200 transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${cloudSyncing ? 'animate-spin' : ''}`} />
                {cloudSyncing ? 'Синхронизация...' : 'Синхронизировать сейчас'}
              </button>
            )}
            {cloudStatus.configured && !cloudStatus.fromEnv && (
              <button
                type="button"
                disabled={cloudSaving || cloudSyncing}
                onClick={() => void handleDisconnectCloud()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Отключить D1
              </button>
            )}
          </div>

          <button
            type="submit"
            disabled={cloudSaving || cloudSyncing || !cloudUrlInput.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Cloud className="w-3.5 h-3.5" />
            {cloudSaving ? 'Подключение...' : 'Подключить и синхронизировать'}
          </button>
        </div>

        <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 text-xs text-slate-600 dark:text-slate-400 space-y-1">
          <div className="font-medium text-slate-900 dark:text-slate-200">
            Архитектура: Cloudflare Worker + D1 + GitHub Actions + MTProto
          </div>
          <p>
            Когда D1 подключена, локальный polling Telegram в веб-приложении автоматически ставится на паузу (чтобы не конфликтовать с webhook Cloudflare), а история постов, треклисты, таймкоды, статус недостающих аудио/таймкодов и редактирование публикаций синхронизируются между вебом и воркером.
          </p>
        </div>
      </form>
    </div>
  );
}
