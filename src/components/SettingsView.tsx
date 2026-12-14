import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Cpu,
  Database,
  FileKey2,
  GitBranch,
  Globe,
  Play,
  RefreshCw,
  Save,
  Send,
  Server,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkThreeContoursHealth,
  fetchAiStudioBackendStatus,
  saveAiStudioTelegram,
  type AiStudioBackendStatus,
  type ThreeContoursHealth,
} from '../api.ts';
import type {
  AppSettings,
  AudioFormat,
  CloudDbStatus,
  GenreOption,
  GitHubConfigStatus,
  MixcloudCookiesStatus,
  PublishMode,
  ScraperProxyStatus,
  TelegramConfigStatus,
  YouTubeCookiesStatus,
} from '../../shared/types.ts';

interface SettingsViewProps {
  settings: AppSettings;
  genres: GenreOption[];
  telegramConfig: TelegramConfigStatus;
  proxyStatus: ScraperProxyStatus;
  youtubeCookiesStatus: YouTubeCookiesStatus;
  mixcloudCookiesStatus: MixcloudCookiesStatus;
  cloudStatus: CloudDbStatus;
  githubConfig: GitHubConfigStatus;
  autoPollStatus: {
    lastPollAt: string | null;
    lastPollResult: { scanned: number; enqueued: number } | null;
  };
  onSaveTelegram: (payload: { channelId: string }) => Promise<{
    botUsername: string;
    channelTitle: string;
  }>;
  onSaveGitHub: (payload: {
    repo: string;
    branch?: string;
    workflowFile?: string;
    pat?: string;
    clearPat?: boolean;
  }) => Promise<GitHubConfigStatus>;
  onSaveProxy: (proxyUrl: string) => Promise<{ proxy: ScraperProxyStatus; testedCount: number }>;
  onSaveYouTubeCookies: (content: string) => Promise<YouTubeCookiesStatus>;
  onDeleteYouTubeCookies: () => Promise<YouTubeCookiesStatus>;
  onSaveMixcloudCookies: (content: string) => Promise<MixcloudCookiesStatus>;
  onDeleteMixcloudCookies: () => Promise<MixcloudCookiesStatus>;
  onConnectCloudDb: (payload: { url: string; secret?: string }) => Promise<CloudDbStatus>;
  onSyncCloudDb: () => Promise<CloudDbStatus>;
  onDisconnectCloudDb: () => Promise<CloudDbStatus>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onTriggerPollNow: () => Promise<{ dispatchedVia: 'github' | 'cloudflare' | 'aistudio' }>;
}

export function SettingsView({
  settings,
  genres,
  telegramConfig,
  proxyStatus,
  youtubeCookiesStatus,
  mixcloudCookiesStatus,
  cloudStatus,
  githubConfig,
  autoPollStatus,
  onSaveTelegram,
  onSaveGitHub,
  onSaveProxy,
  onSaveYouTubeCookies,
  onDeleteYouTubeCookies,
  onSaveMixcloudCookies,
  onDeleteMixcloudCookies,
  onConnectCloudDb,
  onSyncCloudDb,
  onDisconnectCloudDb,
  onSaveSettings,
  onTriggerPollNow,
}: SettingsViewProps) {
  const [channelId, setChannelId] = useState(telegramConfig.channelId || '');
  const [tgSaving, setTgSaving] = useState(false);
  const [tgMessage, setTgMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [ghRepo, setGhRepo] = useState(githubConfig.repo || 'onsmot/setcast');
  const [ghBranch, setGhBranch] = useState(githubConfig.branch || 'main');
  const [ghWorkflow, setGhWorkflow] = useState(githubConfig.workflowFile || 'setcast-worker.yml');
  const [ghPat, setGhPat] = useState('');
  const [ghSaving, setGhSaving] = useState(false);
  const [ghMessage, setGhMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [proxyInput, setProxyInput] = useState('');
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyMessage, setProxyMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [cookiesInput, setCookiesInput] = useState('');
  const [cookiesSaving, setCookiesSaving] = useState(false);
  const [cookiesMessage, setCookiesMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const cookiesFileInputRef = useRef<HTMLInputElement | null>(null);

  const [mcCookiesInput, setMcCookiesInput] = useState('');
  const [mcCookiesSaving, setMcCookiesSaving] = useState(false);
  const [mcCookiesMessage, setMcCookiesMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const mcCookiesFileInputRef = useRef<HTMLInputElement | null>(null);

  const [cloudUrlInput, setCloudUrlInput] = useState(cloudStatus.url || '');
  const [cloudSecretInput, setCloudSecretInput] = useState('');
  const [cloudSaving, setCloudSaving] = useState(false);
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const [cloudMessage, setCloudMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [aiStudioBotToken, setAiStudioBotToken] = useState('');
  const [aiStudioTgSaving, setAiStudioTgSaving] = useState(false);
  const [aiStudioTgMessage, setAiStudioTgMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [aiStudioBackendStatus, setAiStudioBackendStatus] = useState<AiStudioBackendStatus | null>(null);

  const refreshAiStudioStatus = useCallback(() => {
    fetchAiStudioBackendStatus().then(setAiStudioBackendStatus).catch(() => {});
  }, []);

  const [draft, setDraft] = useState<AppSettings>(settings);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsSavedMsg, setSettingsSavedMsg] = useState<string | null>(null);
  const [pollRunning, setPollRunning] = useState(false);
  const [pollFeedback, setPollFeedback] = useState<string | null>(null);
  const [healthReport, setHealthReport] = useState<ThreeContoursHealth | null>(null);
  const [healthChecking, setHealthChecking] = useState(false);

  const runHealthDiagnostics = useCallback(async () => {
    setHealthChecking(true);
    try {
      const report = await checkThreeContoursHealth();
      setHealthReport(report);
    } finally {
      setHealthChecking(false);
    }
  }, []);

  useEffect(() => {
    void runHealthDiagnostics();
    refreshAiStudioStatus();
  }, [runHealthDiagnostics, refreshAiStudioStatus, cloudStatus.connected, telegramConfig.configured, telegramConfig.channelId]);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  useEffect(() => {
    if (telegramConfig.channelId) {
      setChannelId((prev) => prev || telegramConfig.channelId);
    }
  }, [telegramConfig.channelId]);

  useEffect(() => {
    if (cloudStatus.url) {
      setCloudUrlInput((prev) => prev || cloudStatus.url);
    }
  }, [cloudStatus.url]);

  useEffect(() => {
    setGhRepo(githubConfig.repo || 'onsmot/setcast');
    setGhBranch(githubConfig.branch || 'main');
    setGhWorkflow(githubConfig.workflowFile || 'setcast-worker.yml');
  }, [githubConfig.repo, githubConfig.branch, githubConfig.workflowFile]);

  const canDispatch = draft.executionBackend === 'aistudio' || cloudStatus.configured || githubConfig.hasPat;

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
          ? 'Cloudflare Worker и база D1 подключены напрямую из браузера.'
          : 'Worker доступен, но binding D1 (DB) не привязан в Cloudflare Dashboard.',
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
        text: 'Данные обновлены напрямую из Cloudflare D1.',
      });
    } catch (err) {
      setCloudMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось загрузить данные из Cloudflare D1',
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
        text: 'Подключение к Cloudflare Worker очищено в браузере.',
      });
    } catch (err) {
      setCloudMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Ошибка отключения',
      });
    } finally {
      setCloudSaving(false);
    }
  };

  const handleSaveGitHub = async (e: React.FormEvent, clearPat = false) => {
    e.preventDefault();
    setGhSaving(true);
    setGhMessage(null);
    try {
      const next = await onSaveGitHub({
        repo: ghRepo.trim(),
        branch: ghBranch.trim() || 'main',
        workflowFile: ghWorkflow.trim() || 'setcast-worker.yml',
        pat: clearPat ? undefined : ghPat.trim() || undefined,
        clearPat,
      });
      setGhPat('');
      setGhMessage({
        type: 'ok',
        text: clearPat
          ? `Токен удалён. Репозиторий ${next.repo} будет запускаться через Cloudflare Worker.`
          : next.hasPat
            ? `GitHub подключён напрямую (${next.repo}, ветка ${next.branch}). Запуски идут прямо в GitHub API.`
            : `Параметры репозитория сохранены (${next.repo}). Запуск через Cloudflare Worker.`,
      });
    } catch (err) {
      setGhMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Ошибка проверки GitHub',
      });
    } finally {
      setGhSaving(false);
    }
  };

  const handleVerifyTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgSaving(true);
    setTgMessage(null);
    try {
      const verified = await onSaveTelegram({
        channelId: channelId.trim(),
      });
      setTgMessage({
        type: 'ok',
        text: `Подключено через Cloudflare: бот @${verified.botUsername} → канал «${verified.channelTitle}»`,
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

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSettingsSaving(true);
    setSettingsSavedMsg(null);
    try {
      await onSaveSettings(draft);
      setSettingsSavedMsg('Сохранено в Cloudflare D1');
      setTimeout(() => setSettingsSavedMsg(null), 3000);
    } catch (err) {
      setSettingsSavedMsg(err instanceof Error ? err.message : 'Ошибка сохранения');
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
      setPollFeedback(
        res.dispatchedVia === 'aistudio'
          ? 'Автопроверка запущена и выполняется в бэкенде AI Studio.'
          : res.dispatchedVia === 'github'
            ? 'Workflow автопроверки запущен напрямую в GitHub Actions.'
            : 'Workflow автопроверки запущен в GitHub Actions через Cloudflare Worker.',
      );
    } catch (err) {
      setPollFeedback(err instanceof Error ? err.message : 'Ошибка запуска');
    } finally {
      setPollRunning(false);
    }
  };

  const handleSaveAiStudioTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiStudioBotToken.trim()) return;
    setAiStudioTgSaving(true);
    setAiStudioTgMessage(null);
    try {
      const res = await saveAiStudioTelegram({
        token: aiStudioBotToken.trim(),
        channelId: channelId.trim() || undefined,
      });
      setAiStudioBotToken('');
      setAiStudioTgMessage({
        type: 'ok',
        text: res.telegram.botUsername
          ? `Токен сохранён в AI Studio: бот @${res.telegram.botUsername}`
          : 'Токен Telegram сохранён в локальном бэкенде AI Studio.',
      });
      refreshAiStudioStatus();
    } catch (err) {
      setAiStudioTgMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось проверить токен бота',
      });
    } finally {
      setAiStudioTgSaving(false);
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
        text: `Файл ${file.name} загружен в Cloudflare D1 (${saved.lineCount} строк cookies).`,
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
        text: `Cookies сохранены в Cloudflare D1 (${saved.lineCount} строк).`,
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
        text: 'Cookies для YouTube удалены из Cloudflare D1.',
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

  const handleMixcloudCookiesFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setMcCookiesSaving(true);
    setMcCookiesMessage(null);
    try {
      const text = await file.text();
      const saved = await onSaveMixcloudCookies(text);
      setMcCookiesInput('');
      setMcCookiesMessage({
        type: 'ok',
        text: `Файл ${file.name} для Mixcloud загружен в Cloudflare D1 (${saved.lineCount} строк cookies).`,
      });
    } catch (err) {
      setMcCookiesMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось загрузить mixcloud cookies.txt',
      });
    } finally {
      setMcCookiesSaving(false);
    }
  };

  const handleSaveMixcloudCookies = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcCookiesInput.trim()) return;
    setMcCookiesSaving(true);
    setMcCookiesMessage(null);
    try {
      const saved = await onSaveMixcloudCookies(mcCookiesInput);
      setMcCookiesInput('');
      setMcCookiesMessage({
        type: 'ok',
        text: `Mixcloud cookies сохранены в Cloudflare D1 (${saved.lineCount} строк).`,
      });
    } catch (err) {
      setMcCookiesMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось сохранить mixcloud cookies.txt',
      });
    } finally {
      setMcCookiesSaving(false);
    }
  };

  const handleDeleteMixcloudCookies = async () => {
    setMcCookiesSaving(true);
    setMcCookiesMessage(null);
    try {
      await onDeleteMixcloudCookies();
      setMcCookiesInput('');
      setMcCookiesMessage({
        type: 'ok',
        text: 'Cookies для Mixcloud удалены из Cloudflare D1.',
      });
    } catch (err) {
      setMcCookiesMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Не удалось удалить Mixcloud cookies',
      });
    } finally {
      setMcCookiesSaving(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-6">
      {/* 3-Contour Health Diagnostics */}
      <div className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Activity className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              Состояние 3 контуров системы
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Проверка связи с локальным прокси 1001TL, Cloudflare Worker + D1 и Telegram-ботом.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void runHealthDiagnostics()}
            disabled={healthChecking}
            className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-slate-200 dark:border-white/10 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 disabled:opacity-60 transition cursor-pointer self-start sm:self-auto"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${healthChecking ? 'animate-spin' : ''}`} />
            {healthChecking ? 'Проверка...' : 'Проверить 3 контура'}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {[
            {
              key: 'proxy',
              title: '1. Прокси 1001TL',
              icon: Server,
              item: healthReport?.proxy,
            },
            {
              key: 'cloudflare',
              title: '2. Cloudflare + D1',
              icon: Database,
              item: healthReport?.cloudflare,
            },
            {
              key: 'telegram',
              title: '3. Telegram-бот',
              icon: Send,
              item: healthReport?.telegram,
            },
          ].map(({ key, title, icon: Icon, item }) => {
            const ok = item?.ok ?? false;
            const configured = item?.configured ?? false;
            return (
              <div
                key={key}
                className={`rounded-lg border p-3.5 space-y-1.5 ${
                  !item
                    ? 'border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-[#0B0E14]/60'
                    : ok
                      ? 'border-emerald-200 dark:border-emerald-500/25 bg-emerald-50/50 dark:bg-emerald-500/5'
                      : configured
                        ? 'border-rose-200 dark:border-rose-500/25 bg-rose-50/50 dark:bg-rose-500/5'
                        : 'border-amber-200 dark:border-amber-500/25 bg-amber-50/50 dark:bg-amber-500/5'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                    <Icon className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                    {title}
                  </span>
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium">
                    {!item ? (
                      <span className="text-slate-400">...</span>
                    ) : ok ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {item.latencyMs !== null ? `${item.latencyMs} мс` : 'OK'}
                      </span>
                    ) : (
                      <span
                        className={`inline-flex items-center gap-1 ${
                          configured
                            ? 'text-rose-600 dark:text-rose-400'
                            : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {configured ? 'Ошибка' : 'Не настроен'}
                      </span>
                    )}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-400 break-words">
                  {item ? item.detail : 'Выполняется проверка...'}
                </p>
              </div>
            );
          })}
        </div>
      </div>

      {/* Section 1: Direct Cloudflare Worker & D1 Connection */}
      <form
        onSubmit={(e) => void handleConnectCloud(e)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Database className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              Cloudflare Worker и база D1
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Фронтенд обращается к вашему Cloudflare Worker напрямую из браузера — без промежуточного веб-бэкенда.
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
                  : 'D1 подключена напрямую'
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
              placeholder="https://setcast.onsmot.workers.dev"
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
              Сохраняется только в вашем браузере (localStorage) для прямых запросов к Worker.
            </p>
          </div>
        </div>

        {(cloudStatus.lastSyncAt || cloudStatus.lastError) && (
          <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-3 font-mono tabular-nums">
            {cloudStatus.lastSyncAt && (
              <span>Последнее обновление: {new Date(cloudStatus.lastSyncAt).toLocaleString('ru-RU')}</span>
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
              <>
                <button
                  type="button"
                  disabled={cloudSyncing || cloudSaving}
                  onClick={() => void handleSyncCloudNow()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 disabled:opacity-50 text-slate-800 dark:text-slate-200 transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${cloudSyncing ? 'animate-spin' : ''}`} />
                  {cloudSyncing ? 'Загрузка...' : 'Обновить из D1'}
                </button>
                <button
                  type="button"
                  disabled={cloudSaving || cloudSyncing}
                  onClick={() => void handleDisconnectCloud()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Отключить
                </button>
              </>
            )}
          </div>

          <button
            type="submit"
            disabled={cloudSaving || cloudSyncing || !cloudUrlInput.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Cloud className="w-3.5 h-3.5" />
            {cloudSaving ? 'Подключение...' : 'Подключить Cloudflare Worker'}
          </button>
        </div>
      </form>

      {/* Section 2: Direct GitHub Actions Integration */}
      <form
        onSubmit={(e) => void handleSaveGitHub(e, false)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              GitHub Actions (запуск воркера)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Укажите GitHub Personal Access Token (с правом Actions: Write) для прямых запросов из браузера в GitHub API, либо оставьте пустым — тогда запуск пойдёт через Cloudflare Worker.
            </p>
          </div>
          {(githubConfig.hasPat || githubConfig.viaWorkerConfigured) && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
              <CheckCircle2 className="w-4 h-4" />
              {githubConfig.hasPat ? 'Прямой GitHub API' : 'Через Cloudflare Worker'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Репозиторий (owner/repo)
            </label>
            <input
              type="text"
              value={ghRepo}
              onChange={(e) => setGhRepo(e.target.value)}
              placeholder="onsmot/setcast"
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-sky-500"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Ветка
            </label>
            <input
              type="text"
              value={ghBranch}
              onChange={(e) => setGhBranch(e.target.value)}
              placeholder="main"
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-sky-500"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Файл workflow
            </label>
            <input
              type="text"
              value={ghWorkflow}
              onChange={(e) => setGhWorkflow(e.target.value)}
              placeholder="setcast-worker.yml"
              className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-sky-500"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
            GitHub Token (PAT, опционально для прямого API)
          </label>
          <input
            type="password"
            value={ghPat}
            onChange={(e) => setGhPat(e.target.value)}
            placeholder={
              githubConfig.hasPat
                ? `Активен (${githubConfig.maskedPat}) — введите новый для замены`
                : 'github_pat_... (необязательно, если подключён Cloudflare Worker)'
            }
            className="w-full h-10 px-3 text-sm bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-sky-500"
          />
          <p className="text-[11px] text-slate-500 mt-1">
            MTProto загрузка до 2 ГБ (API ID / API Hash) и скачивание аудио работают внутри GitHub Actions через GitHub Secrets.
          </p>
        </div>

        {ghMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              ghMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {ghMessage.text}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {githubConfig.hasPat && (
            <button
              type="button"
              disabled={ghSaving}
              onClick={(e) => void handleSaveGitHub(e, true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Удалить PAT
            </button>
          )}
          <button
            type="submit"
            disabled={ghSaving || !ghRepo.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {ghSaving ? 'Проверка GitHub...' : 'Сохранить настройки GitHub'}
          </button>
        </div>
      </form>

      {/* Section 3: Telegram Bot Status via Cloudflare Worker */}
      <form
        onSubmit={handleVerifyTelegram}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Telegram-бот и канал (через Cloudflare)</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Токен бота хранится в секрете <span className="font-mono">TELEGRAM_BOT_TOKEN</span> на Cloudflare и GitHub. Здесь проверяется канал для редактирования и удаления постов из истории.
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
              ? 'Комментарии в канале включены: треклист с кликабельными таймкодами публикуется и редактируется в ветке комментариев под аудиофайлом.'
              : 'Группа обсуждения (комментарии) у канала не привязана — треклист добавляется в подпись/ответ к аудио.'}
          </div>
        )}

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
            disabled={tgSaving || !cloudStatus.configured || !channelId.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {tgSaving ? 'Проверка через Cloudflare...' : 'Проверить канал через Cloudflare'}
          </button>
        </div>
      </form>

      {/* Section 4: Audio Format, Formatting & Auto-Poll (stored in Cloudflare D1) */}
      <form
        onSubmit={handleSaveSettings}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-5"
      >
        <div className="pb-4 border-b border-slate-200 dark:border-white/10">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Аудио, оформление и автопостинг</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Параметры сохраняются напрямую в Cloudflare D1 и сразу подхватываются выбранным бэкендом исполнения.
          </p>
        </div>

        {/* Backend Execution Switcher */}
        <div className="bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Cpu className="w-4 h-4 text-sky-500" />
                Бэкенд выполнения задач (скачивание и публикация)
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Значение хранится в Cloudflare D1 и синхронизируется между всеми сессиями.
              </p>
            </div>
            <span className="text-xs font-mono font-medium px-2 py-0.5 rounded border border-sky-300 dark:border-sky-500/30 text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-500/10 self-start sm:self-auto">
              {draft.executionBackend === 'aistudio' ? 'Бэкенд: AI Studio' : 'Бэкенд: GitHub Actions'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <label
              className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                draft.executionBackend !== 'aistudio'
                  ? 'border-sky-500 bg-sky-50/50 dark:bg-sky-500/10'
                  : 'border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5'
              }`}
            >
              <input
                type="radio"
                name="executionBackend"
                value="github"
                checked={draft.executionBackend !== 'aistudio'}
                onChange={() => setDraft({ ...draft, executionBackend: 'github' })}
                className="mt-0.5 text-sky-500 focus:ring-sky-500 cursor-pointer"
              />
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <GitBranch className="w-3.5 h-3.5 text-slate-500" />
                  GitHub Actions (GHA)
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Работает 24/7 в облаке по расписанию, даже если браузер закрыт. Выполняется на раннерах Azure.
                </p>
              </div>
            </label>

            <label
              className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                draft.executionBackend === 'aistudio'
                  ? 'border-sky-500 bg-sky-50/50 dark:bg-sky-500/10'
                  : 'border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5'
              }`}
            >
              <input
                type="radio"
                name="executionBackend"
                value="aistudio"
                checked={draft.executionBackend === 'aistudio'}
                onChange={() => setDraft({ ...draft, executionBackend: 'aistudio' })}
                className="mt-0.5 text-sky-500 focus:ring-sky-500 cursor-pointer"
              />
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5 text-sky-500" />
                  AI Studio (локальный Node.js)
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Мгновенный старт без очереди GHA. Другие IP-адреса (Google Cloud) для обхода блокировок Azure.
                </p>
              </div>
            </label>
          </div>

          {draft.executionBackend === 'aistudio' && (
            <div className="space-y-2 pt-1 border-t border-slate-200 dark:border-white/10">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-[11px]">
                <span className="text-slate-600 dark:text-slate-400">
                  Состояние контура AI Studio:
                </span>
                <span className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
                  {aiStudioBackendStatus?.telegramConfigured
                    ? `Telegram настроен (${aiStudioBackendStatus.telegram.botUsername ? '@' + aiStudioBackendStatus.telegram.botUsername : 'бот активен'})`
                    : 'Требуется указать токен Telegram-бота для публикации'}
                </span>
              </div>

              {!aiStudioBackendStatus?.telegramConfigured && (
                <div className="p-3 rounded-lg bg-sky-50/80 dark:bg-sky-500/10 border border-sky-200 dark:border-sky-500/20 space-y-2">
                  <p className="text-[11px] text-sky-800 dark:text-sky-200">
                    В GitHub Actions токен берётся из Secrets репозитория. Чтобы AI Studio мог скачивать и отправлять треклисты в Telegram напрямую, укажите токен бота здесь (он сохранится в защищённую локальную базу):
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={aiStudioBotToken}
                      onChange={(e) => setAiStudioBotToken(e.target.value)}
                      placeholder="123456789:AAFg..."
                      className="flex-1 h-8 px-2.5 text-xs bg-white dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded text-slate-900 dark:text-slate-100 placeholder:text-slate-400 font-mono"
                    />
                    <button
                      type="button"
                      disabled={aiStudioTgSaving || !aiStudioBotToken.trim()}
                      onClick={(e) => void handleSaveAiStudioTelegram(e)}
                      className="px-3 h-8 rounded text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
                    >
                      {aiStudioTgSaving ? 'Сохранение...' : 'Сохранить для AI Studio'}
                    </button>
                  </div>
                  {aiStudioTgMessage && (
                    <div
                      className={`text-[11px] p-2 rounded ${
                        aiStudioTgMessage.type === 'ok'
                          ? 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300'
                          : 'bg-red-100 dark:bg-red-500/20 text-red-800 dark:text-red-300'
                      }`}
                    >
                      {aiStudioTgMessage.text}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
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
              <span>Расписание крона (мин):</span>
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
              Жанры для автопубликации (если ничего не выбрано — все выходящие сеты Last Added):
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
                `Последняя проверка (${draft.executionBackend === 'aistudio' ? 'AI Studio' : 'GH Actions'}): ${new Date(autoPollStatus.lastPollAt!).toLocaleString('ru-RU')} (проверено ${autoPollStatus.lastPollResult?.scanned ?? 0}, добавлено ${autoPollStatus.lastPollResult?.enqueued ?? 0})`}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <button
            type="button"
            disabled={pollRunning || !canDispatch}
            onClick={handleRunPoll}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 disabled:opacity-40 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            {pollRunning
              ? draft.executionBackend === 'aistudio'
                ? 'Проверка в AI Studio...'
                : 'Отправка в GitHub Actions...'
              : 'Запустить автопроверку сейчас'}
          </button>

          <div className="flex items-center gap-3">
            {settingsSavedMsg && (
              <span className="text-xs text-emerald-600 dark:text-emerald-400">{settingsSavedMsg}</span>
            )}
            <button
              type="submit"
              disabled={settingsSaving || !cloudStatus.configured}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              {settingsSaving ? 'Сохранение в D1...' : 'Сохранить параметры'}
            </button>
          </div>
        </div>
      </form>

      {/* Section 5: YouTube cookies.txt (stored directly in Cloudflare D1) */}
      <form
        onSubmit={(e) => void handleSaveCookies(e)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <FileKey2 className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              YouTube cookies.txt (в Cloudflare D1 для GitHub Actions)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              1) Откройте окно Инкогнито и войдите в аккаунт YouTube. 2) Перейдите на{' '}
              <span className="font-mono">youtube.com/robots.txt</span>, экспортируйте файл через
              «Get cookies.txt LOCALLY» и <b>сразу закройте окно Инкогнито</b> (чтобы Google не сбросил сессию).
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
            disabled={cookiesSaving || !cloudStatus.configured}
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
                ? `Cookies уже сохранены в D1 (${youtubeCookiesStatus.lineCount} строк) — вставьте новые или выберите файл для замены`
                : '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t...'
            }
            className="w-full p-3 text-xs bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
          />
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
              disabled={cookiesSaving || !cloudStatus.configured}
              onClick={() => void handleDeleteCookies()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Удалить cookies
            </button>
          )}
          <button
            type="submit"
            disabled={cookiesSaving || !cookiesInput.trim() || !cloudStatus.configured}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {cookiesSaving ? 'Сохранение в D1...' : 'Сохранить cookies'}
          </button>
        </div>
      </form>

      {/* Section 5b: Mixcloud cookies.txt (stored directly in Cloudflare D1) */}
      <form
        onSubmit={(e) => void handleSaveMixcloudCookies(e)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <FileKey2 className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              Mixcloud cookies.txt (в Cloudflare D1 для GitHub Actions)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Опционально: для скачивания миксов с <span className="font-mono">mixcloud.com</span> (при
              ограничениях доступа или авторизации). Откройте mixcloud.com, войдите в аккаунт и
              экспортируйте Netscape cookies через «Get cookies.txt LOCALLY».
            </p>
          </div>
          {mixcloudCookiesStatus.configured && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
              <CheckCircle2 className="w-4 h-4" />
              Активны ({mixcloudCookiesStatus.lineCount} строк)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={mcCookiesFileInputRef}
            type="file"
            accept=".txt,text/plain"
            onChange={(e) => void handleMixcloudCookiesFileChange(e)}
            className="hidden"
          />
          <button
            type="button"
            disabled={mcCookiesSaving || !cloudStatus.configured}
            onClick={() => mcCookiesFileInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 disabled:opacity-50 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            Выбрать файл cookies.txt
          </button>
          {mixcloudCookiesStatus.updatedAt && (
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Обновлены: {new Date(mixcloudCookiesStatus.updatedAt).toLocaleString('ru-RU')}
            </span>
          )}
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
            Или вставьте содержимое mixcloud cookies.txt вручную
          </label>
          <textarea
            rows={4}
            value={mcCookiesInput}
            onChange={(e) => setMcCookiesInput(e.target.value)}
            placeholder={
              mixcloudCookiesStatus.configured
                ? `Mixcloud cookies уже сохранены в D1 (${mixcloudCookiesStatus.lineCount} строк) — вставьте новые или выберите файл для замены`
                : '# Netscape HTTP Cookie File\n.mixcloud.com\tTRUE\t/\tTRUE\t...'
            }
            className="w-full p-3 text-xs bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 font-mono"
          />
        </div>

        {mcCookiesMessage && (
          <div
            className={`text-xs px-3.5 py-2.5 rounded-lg border ${
              mcCookiesMessage.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {mcCookiesMessage.text}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {mixcloudCookiesStatus.configured && (
            <button
              type="button"
              disabled={mcCookiesSaving || !cloudStatus.configured}
              onClick={() => void handleDeleteMixcloudCookies()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#0B0E14] hover:bg-red-50 dark:hover:bg-red-500/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Удалить cookies
            </button>
          )}
          <button
            type="submit"
            disabled={mcCookiesSaving || !mcCookiesInput.trim() || !cloudStatus.configured}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {mcCookiesSaving ? 'Сохранение в D1...' : 'Сохранить cookies'}
          </button>
        </div>
      </form>

      {/* Section 6: Optional HTTP/HTTPS Proxy for 1001Tracklists Feed Reader */}
      <form
        onSubmit={(e) => void handleSaveProxy(e, false)}
        className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-white/10">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Globe className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              Прокси для чтения ленты 1001Tracklists
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Опционально: если 1001Tracklists временно ограничивает просмотр ленты, укажите HTTP/HTTPS-прокси.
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
    </div>
  );
}
