import {
  Check,
  History,
  Link2,
  ListMusic,
  Loader2,
  Menu,
  Moon,
  Radio,
  RefreshCw,
  Send,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppSettings,
  AudioFormat,
  CloudDbStatus,
  GenreOption,
  GitHubConfigStatus,
  GitHubWorkflowRun,
  MixcloudCookiesStatus,
  PublishedRecord,
  PublishJob,
  PublishMode,
  ScraperProxyStatus,
  TelegramConfigStatus,
  TracklistDetails,
  TracklistScrollCursor,
  TracklistSummary,
  YouTubeCookiesStatus,
} from '../shared/types.ts';
import {
  clearFinishedJobsApi,
  clearHistoryApi,
  connectCloudDb,
  createJob,
  deleteHistoryRecord,
  deleteJob,
  deleteMixcloudCookies,
  deleteYouTubeCookies,
  disconnectCloudDbApi,
  extractTracklistToAudioCaption,
  fetchCloudDbConfig,
  fetchGenres,
  fetchGitHubWorkflowRuns,
  fetchHistory,
  fetchJobs,
  fetchMixcloudCookies,
  fetchScraperProxy,
  fetchSettings,
  fetchTelegramConfig,
  fetchTracklists,
  fetchYouTubeCookies,
  getGitHubConfigStatus,
  importTracklistHtml,
  inspectTracklist,
  loadMoreTracklistsApi,
  saveAndVerifyTelegramConfig,
  saveGitHubConfig,
  saveMixcloudCookies,
  saveScraperProxy,
  saveSettings,
  saveYouTubeCookies,
  syncCloudDbNow,
  triggerAutoPollNow,
} from './api.ts';
import { ArtworkImage } from './components/ArtworkImage.tsx';
import { EditPublishedPostModal } from './components/EditPublishedPostModal.tsx';
import { HistoryView } from './components/HistoryView.tsx';
import { JobsView } from './components/JobsView.tsx';
import { ReleaseInspector } from './components/ReleaseInspector.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { useLockBodyScroll } from './utils/useLockBodyScroll.ts';

type NavTab = 'releases' | 'jobs' | 'history' | 'settings';
type ThemeMode = 'dark' | 'light';

const THEME_STORAGE_KEY = 'setcast-theme';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Radio }> = [
  { id: 'releases', label: 'Новые релизы', icon: Radio },
  { id: 'jobs', label: 'Очередь и загрузка', icon: ListMusic },
  { id: 'history', label: 'История канала', icon: History },
  { id: 'settings', label: 'Настройки бота', icon: Settings },
];

const DEFAULT_SETTINGS: AppSettings = {
  audioFormat: 'mp3',
  publishMode: 'photo_then_audio',
  splitLongSets: false,
  autoPollEnabled: true,
  autoPollIntervalMinutes: 30,
  autoPublishGenres: [],
  includeGenresHashtags: true,
  includeSourceLink: true,
  customFooter: '',
  executionBackend: 'github',
};

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('releases');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(() => {
    if (typeof window !== 'undefined' && window.localStorage.getItem(THEME_STORAGE_KEY) === 'light') {
      return 'light';
    }
    return 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  // Feed state
  const [genres, setGenres] = useState<GenreOption[]>([]);
  const [selectedGenre, setSelectedGenre] = useState('');
  const [onlyAudio, setOnlyAudio] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(25);
  const [scrollCursor, setScrollCursor] = useState<TracklistScrollCursor | null>(null);
  const [hasMoreFromSite, setHasMoreFromSite] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [releases, setReleases] = useState<TracklistSummary[]>([]);
  const [feedLoading, setFeedLoading] = useState(true);
  const [feedError, setFeedError] = useState<string | null>(null);
  const feedSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingMoreRef = useRef(false);
  const feedRequestKeyRef = useRef(0);

  // Selected tracklist inspector state
  const [urlInput, setUrlInput] = useState('');
  const [requestedUrl, setRequestedUrl] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectedDetails, setInspectedDetails] = useState<TracklistDetails | null>(null);
  const [inspectedPublished, setInspectedPublished] = useState(false);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);

  // Jobs, history, settings, telegram config
  const [jobs, setJobs] = useState<PublishJob[]>([]);
  const [history, setHistory] = useState<PublishedRecord[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [autoPollStatus, setAutoPollStatus] = useState<{
    lastPollAt: string | null;
    lastPollResult: { scanned: number; enqueued: number } | null;
  }>({ lastPollAt: null, lastPollResult: null });
  const [telegramConfig, setTelegramConfig] = useState<TelegramConfigStatus>({
    configured: false,
    fromEnv: false,
    maskedToken: '',
    channelId: '',
  });
  const [proxyStatus, setProxyStatus] = useState<ScraperProxyStatus>({
    configured: false,
    fromEnv: false,
    maskedUrl: '',
  });
  const [youtubeCookiesStatus, setYoutubeCookiesStatus] = useState<YouTubeCookiesStatus>({
    configured: false,
    lineCount: 0,
  });
  const [mixcloudCookiesStatus, setMixcloudCookiesStatus] = useState<MixcloudCookiesStatus>({
    configured: false,
    lineCount: 0,
  });
  const [cloudConfig, setCloudConfig] = useState<CloudDbStatus>({
    configured: false,
    fromEnv: false,
    url: '',
    maskedSecret: '',
  });
  const [githubConfig, setGithubConfig] = useState<GitHubConfigStatus>(() => getGitHubConfigStatus());
  const [githubRuns, setGithubRuns] = useState<GitHubWorkflowRun[]>([]);
  const [editingPost, setEditingPost] = useState<{
    record: PublishedRecord;
    details?: TracklistDetails | null;
    initialPlacement?: 'audio_caption' | 'messages';
  } | null>(null);
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);

  const showToast = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4000);
  }, []);

  const loadFeed = useCallback(async (genre: string, audioFilter: boolean) => {
    const reqKey = ++feedRequestKeyRef.current;
    loadingMoreRef.current = false;
    setFeedLoading(true);
    setFeedError(null);
    setLoadMoreError(null);
    setLoadingMore(false);
    setScrollCursor(null);
    setHasMoreFromSite(true);
    setVisibleCount(25);
    try {
      const data = await fetchTracklists({
        genre,
        onlyAudio: audioFilter,
      });
      if (reqKey !== feedRequestKeyRef.current) return;
      setReleases(data.items);
      setScrollCursor(data.cursor ?? null);
      setHasMoreFromSite(data.hasMore ?? true);
    } catch (err) {
      if (reqKey !== feedRequestKeyRef.current) return;
      setFeedError(err instanceof Error ? err.message : 'Не удалось загрузить ленту 1001tracklists');
    } finally {
      if (reqKey === feedRequestKeyRef.current) {
        setFeedLoading(false);
      }
    }
  }, []);

  const refreshSidebarData = useCallback(async () => {
    setGithubConfig(getGitHubConfigStatus());
    const [jobsRes, histRes, setRes, tgRes, proxyRes, ytCookiesRes, mcCookiesRes, cloudRes, ghRunsRes] =
      await Promise.allSettled([
        fetchJobs(),
        fetchHistory(),
        fetchSettings(),
        fetchTelegramConfig(),
        fetchScraperProxy(),
        fetchYouTubeCookies(),
        fetchMixcloudCookies(),
        fetchCloudDbConfig(),
        fetchGitHubWorkflowRuns(),
      ]);

    if (jobsRes.status === 'fulfilled') setJobs(jobsRes.value.jobs);
    if (histRes.status === 'fulfilled') {
      setHistory(histRes.value.history);
      setHistoryLoaded(true);
    }
    if (setRes.status === 'fulfilled') {
      setSettings(setRes.value.settings);
      setAutoPollStatus(setRes.value.autoPollStatus);
    }
    if (tgRes.status === 'fulfilled') setTelegramConfig(tgRes.value.config);
    if (proxyRes.status === 'fulfilled') setProxyStatus(proxyRes.value.proxy);
    if (ytCookiesRes.status === 'fulfilled') setYoutubeCookiesStatus(ytCookiesRes.value.cookies);
    if (mcCookiesRes.status === 'fulfilled') setMixcloudCookiesStatus(mcCookiesRes.value.cookies);
    if (cloudRes.status === 'fulfilled') setCloudConfig(cloudRes.value.cloud);
    if (ghRunsRes.status === 'fulfilled') setGithubRuns(ghRunsRes.value.runs);
  }, []);

  useEffect(() => {
    fetchGenres()
      .then((res) => setGenres(res.genres))
      .catch(() => {});
    void refreshSidebarData();
  }, [refreshSidebarData]);

  useEffect(() => {
    void loadFeed(selectedGenre, onlyAudio);
  }, [selectedGenre, onlyAudio, loadFeed]);

  // Poll jobs & GitHub Actions runs while active jobs/runs exist or when viewing Jobs tab
  const hasActiveJobs = useMemo(
    () => jobs.some((j) => j.status !== 'completed' && j.status !== 'failed'),
    [jobs],
  );
  const hasActiveRuns = useMemo(
    () => githubRuns.some((r) => r.status !== 'completed'),
    [githubRuns],
  );

  useEffect(() => {
    if (activeTab === 'history') {
      fetchHistory()
        .then((res) => {
          setHistory(res.history);
          setHistoryLoaded(true);
        })
        .catch(() => {});
    }
    if (activeTab === 'jobs') {
      fetchGitHubWorkflowRuns()
        .then((res) => setGithubRuns(res.runs))
        .catch(() => {});
    }
  }, [activeTab]);

  useEffect(() => {
    if (!hasActiveJobs && !hasActiveRuns && activeTab !== 'jobs') return;
    const timer = setInterval(() => {
      fetchJobs()
        .then((res) => setJobs(res.jobs))
        .catch(() => {});
      fetchGitHubWorkflowRuns()
        .then((res) => setGithubRuns(res.runs))
        .catch(() => {});
      if (hasActiveJobs || hasActiveRuns) {
        fetchHistory()
          .then((res) => {
            setHistory(res.history);
            setHistoryLoaded(true);
          })
          .catch(() => {});
      }
    }, 4000);
    return () => clearInterval(timer);
  }, [hasActiveJobs, hasActiveRuns, activeTab]);

  useLockBodyScroll(inspectorOpen || Boolean(editingPost) || mobileMenuOpen);

  useEffect(() => {
    if (!inspectorOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setInspectorOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [inspectorOpen]);

  const handleInspectUrl = useCallback(
    async (url: string, idHint?: string, summary?: TracklistSummary) => {
      setRequestedUrl(url);
      setSelectedId(idHint || null);
      setInspectLoading(true);
      setInspectError(null);
      setInspectorOpen(true);
      setActiveTab('releases');
      try {
        const res = await inspectTracklist(url, summary);
        setInspectedDetails(res.details);
        setInspectedPublished(history.some((h) => h.tracklistId === res.details.id));
        setSelectedId(res.details.id);
        const platforms = Array.from(new Set(res.details.mediaSources.map((s) => s.platform)));
        const hasDownload = res.details.mediaSources.some((s) => s.downloadable);
        setReleases((prev) =>
          prev.map((r) =>
            r.id === res.details.id
              ? {
                  ...r,
                  artworkUrl: res.details.artworkUrl || r.artworkUrl,
                  platforms,
                  hasDownloadableSource: hasDownload,
                  audioStatus: hasDownload ? 'available' : 'none',
                }
              : r,
          ),
        );
      } catch (err) {
        setInspectError(err instanceof Error ? err.message : 'Ошибка загрузки треклиста');
      } finally {
        setInspectLoading(false);
      }
    },
    [history],
  );

  const handleDirectUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    void handleInspectUrl(urlInput.trim());
  };

  const handleImportHtml = useCallback(
    async (html: string, urlHint?: string) => {
      const res = await importTracklistHtml(html, urlHint);
      setInspectError(null);
      setInspectedDetails(res.details);
      setInspectedPublished(history.some((h) => h.tracklistId === res.details.id));
      setSelectedId(res.details.id);
      const platforms = Array.from(new Set(res.details.mediaSources.map((s) => s.platform)));
      const hasDownload = res.details.mediaSources.some((s) => s.downloadable);
      setReleases((prev) =>
        prev.map((r) =>
          r.id === res.details.id
            ? {
                ...r,
                artworkUrl: res.details.artworkUrl || r.artworkUrl,
                platforms,
                hasDownloadableSource: hasDownload,
                audioStatus: hasDownload ? 'available' : 'none',
              }
            : r,
        ),
      );
      const cueCount = res.details.tracks.filter((t) => Boolean(t.cueFormatted)).length;
      showToast(
        cueCount > 0
          ? `Загружено из HTML: ${res.details.tracks.length} треков (${cueCount} с таймкодами)`
          : `Загружено из HTML: ${res.details.tracks.length} треков (на странице без таймкодов)`,
      );
    },
    [history, showToast],
  );

  const handleLoadMoreFromSite = useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreFromSite || feedLoading) return;
    const reqKey = feedRequestKeyRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await loadMoreTracklistsApi({
        genre: selectedGenre,
        onlyAudio,
        cursor: scrollCursor,
      });
      if (reqKey !== feedRequestKeyRef.current) return;
      setReleases((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const additions = res.newItems.filter((item) => !seen.has(item.id));
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
      setVisibleCount((c) => c + Math.max(25, res.newItems.length));
      setScrollCursor(res.cursor);
      setHasMoreFromSite(res.hasMore);
    } catch (err) {
      if (reqKey !== feedRequestKeyRef.current) return;
      setLoadMoreError(err instanceof Error ? err.message : 'Не удалось подгрузить следующие релизы');
    } finally {
      if (reqKey === feedRequestKeyRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [selectedGenre, onlyAudio, scrollCursor, hasMoreFromSite, feedLoading]);

  const handleStartJobFromInspector = async (params: {
    format: AudioFormat;
    publishMode: PublishMode;
    sendToTelegram: boolean;
    customAudioUrl?: string;
    customArtworkUrl?: string;
  }) => {
    if (!inspectedDetails) return;
    try {
      const res = await createJob({
        tracklistId: inspectedDetails.id,
        tracklistUrl: inspectedDetails.url,
        title: inspectedDetails.title,
        performer: inspectedDetails.performer,
        artworkUrl: params.customArtworkUrl || inspectedDetails.artworkUrl,
        format: params.format,
        publishMode: params.publishMode,
        sendToTelegram: params.sendToTelegram,
        customAudioUrl: params.customAudioUrl,
        customArtworkUrl: params.customArtworkUrl,
      });
      setJobs((prev) => [res.job, ...prev]);
      showToast(
        res.dispatchedVia === 'aistudio'
          ? 'Задача запущена в бэкенде AI Studio'
          : res.dispatchedVia === 'github'
            ? 'Задача запущена напрямую в GitHub Actions'
            : 'Задача отправлена в GitHub Actions через Cloudflare',
      );
      setInspectorOpen(false);
      setActiveTab('jobs');
      if (res.dispatchedVia !== 'aistudio') {
        fetchGitHubWorkflowRuns()
          .then((r) => setGithubRuns(r.runs))
          .catch(() => {});
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка запуска', true);
    }
  };

  const handleQuickPublish = async (item: TracklistSummary, e: React.MouseEvent) => {
    e.stopPropagation();
    if (settings.executionBackend !== 'aistudio' && !cloudConfig.configured && !githubConfig.hasPat) {
      showToast('Подключите Cloudflare Worker или GitHub PAT во вкладке «Настройки бота»', true);
      setActiveTab('settings');
      return;
    }
    try {
      const res = await createJob({
        tracklistId: item.id,
        tracklistUrl: item.url,
        title: item.title,
        artworkUrl: item.artworkUrl,
        format: settings.audioFormat,
        publishMode: settings.publishMode,
        sendToTelegram: true,
      });
      setJobs((prev) => [res.job, ...prev]);
      showToast(
        res.dispatchedVia === 'aistudio'
          ? `«${item.title}» запущен в бэкенде AI Studio`
          : res.dispatchedVia === 'github'
            ? `«${item.title}» запущен напрямую в GitHub Actions`
            : `«${item.title}» отправлен в GitHub Actions через Cloudflare`,
      );
      if (res.dispatchedVia !== 'aistudio') {
        fetchGitHubWorkflowRuns()
          .then((r) => setGithubRuns(r.runs))
          .catch(() => {});
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка запуска GitHub Actions', true);
    }
  };

  const filteredReleases = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return releases;
    return releases.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.genres.toLowerCase().includes(q),
    );
  }, [releases, searchQuery]);

  useEffect(() => {
    if (activeTab !== 'releases' || feedLoading || feedError || filteredReleases.length === 0) {
      return;
    }
    const sentinel = feedSentinelRef.current;
    if (!sentinel) return;

    const hasBufferedItems = visibleCount < filteredReleases.length;
    const canFetchMore = !searchQuery.trim() && hasMoreFromSite && !loadMoreError && !loadingMore;
    if (!hasBufferedItems && !canFetchMore) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (visibleCount < filteredReleases.length) {
          setVisibleCount((c) => c + 25);
        } else if (!searchQuery.trim() && hasMoreFromSite && !loadMoreError && !loadingMoreRef.current) {
          void handleLoadMoreFromSite();
        }
      },
      { rootMargin: '320px 0px' },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    activeTab,
    feedLoading,
    feedError,
    filteredReleases.length,
    visibleCount,
    searchQuery,
    hasMoreFromSite,
    loadMoreError,
    loadingMore,
    handleLoadMoreFromSite,
  ]);

  const activeJobsCount = useMemo(
    () => jobs.filter((j) => j.status !== 'completed' && j.status !== 'failed').length,
    [jobs],
  );

  const tabTitle: Record<NavTab, string> = {
    releases: 'Новые релизы',
    jobs: 'Очередь и загрузка',
    history: 'История канала',
    settings: 'Настройки бота',
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#0B0E14] text-slate-900 dark:text-slate-100 flex transition-colors duration-150">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 border-r border-slate-200 dark:border-white/10 bg-white dark:bg-[#0F131C]">
        <div className="h-16 px-6 flex items-center border-b border-slate-200 dark:border-white/10">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('releases');
            }}
            className="text-xl font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0 font-display"
          >
            SetCast
          </a>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-white/5'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </span>
                {item.id === 'jobs' && activeJobsCount > 0 && (
                  <span className="font-mono tabular-nums text-xs text-sky-600 dark:text-sky-400">
                    {activeJobsCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 dark:border-white/10 space-y-3 text-xs">
          <div className="space-y-2">
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400">
              <span>Telegram-бот</span>
              <span
                className={
                  telegramConfig.connectionError
                    ? 'text-red-600 dark:text-red-400'
                    : telegramConfig.configured
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                }
                title={telegramConfig.connectionError || telegramConfig.channelTitle || ''}
              >
                {telegramConfig.connectionError
                  ? 'Ошибка канала'
                  : telegramConfig.botUsername
                    ? `@${telegramConfig.botUsername}`
                    : telegramConfig.configured
                      ? 'Настроен'
                      : 'Не задан'}
              </span>
            </div>
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400">
              <span>Автомониторинг</span>
              <span className={settings.autoPollEnabled ? 'text-sky-600 dark:text-sky-400' : 'text-slate-400 dark:text-slate-500'}>
                {settings.autoPollEnabled ? `Раз в ${settings.autoPollIntervalMinutes} мин` : 'Выключен'}
              </span>
            </div>
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400">
              <span>Опубликовано</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-slate-200">{history.length}</span>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-white/10">
            <div
              role="group"
              aria-label="Выбор темы интерфейса"
              className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg"
            >
              <button
                type="button"
                onClick={() => setTheme('light')}
                aria-pressed={theme === 'light'}
                className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  theme === 'light'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Sun className="w-3.5 h-3.5 shrink-0" />
                Светлая
              </button>
              <button
                type="button"
                onClick={() => setTheme('dark')}
                aria-pressed={theme === 'dark'}
                className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  theme === 'dark'
                    ? 'bg-[#1A2130] text-slate-100'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Moon className="w-3.5 h-3.5 shrink-0" />
                Тёмная
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/40 dark:bg-black/70"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-white dark:bg-[#0F131C] border-r border-slate-200 dark:border-white/10 flex flex-col z-10">
            <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200 dark:border-white/10">
              <span className="text-xl font-bold tracking-tight text-slate-900 dark:text-white font-display">
                SetCast
              </span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium ${
                      isActive
                        ? 'bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200 dark:border-white/10">
              <div
                role="group"
                aria-label="Выбор темы интерфейса"
                className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 rounded-lg"
              >
                <button
                  type="button"
                  onClick={() => setTheme('light')}
                  aria-pressed={theme === 'light'}
                  className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                    theme === 'light'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  <Sun className="w-3.5 h-3.5 shrink-0" />
                  Светлая
                </button>
                <button
                  type="button"
                  onClick={() => setTheme('dark')}
                  aria-pressed={theme === 'dark'}
                  className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                    theme === 'dark'
                      ? 'bg-[#1A2130] text-slate-100'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  <Moon className="w-3.5 h-3.5 shrink-0" />
                  Тёмная
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb / URL import / Primary CTA */}
        <header className="h-16 px-4 sm:px-6 border-b border-slate-200 dark:border-white/10 bg-white dark:bg-[#0B0E14] flex items-center justify-between gap-4 sm:gap-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              aria-label="Открыть меню"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-slate-400 dark:text-slate-500 hidden sm:inline">1001Tracklists</span>
              <span className="text-slate-300 dark:text-slate-600 hidden sm:inline">/</span>
              <h1 className="font-semibold text-slate-900 dark:text-slate-100 truncate">{tabTitle[activeTab]}</h1>
            </div>
          </div>

          <form
            onSubmit={handleDirectUrlSubmit}
            className="hidden md:flex items-center gap-2 flex-1 max-w-md"
          >
            <div className="relative flex-1">
              <Link2 className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="Вставьте ссылку 1001tracklists.com/tracklist/..."
                className="w-full h-9 pl-9 pr-3 text-xs bg-slate-50 dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
              />
            </div>
            <button
              type="submit"
              className="h-9 px-3 rounded-lg text-xs font-medium bg-slate-100 dark:bg-[#121721] hover:bg-slate-200 dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
            >
              Открыть
            </button>
          </form>

          <button
            type="button"
            onClick={() => {
              void loadFeed(selectedGenre, onlyAudio);
              void refreshSidebarData();
            }}
            className="h-9 px-4 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${feedLoading ? 'animate-spin' : ''}`} />
            Обновить ленту
          </button>
        </header>

        {/* Main Content Viewport */}
        <main className="flex-1 p-4 sm:p-6 max-w-[1440px] w-full mx-auto">
          {toast && (
            <div
              className={`mb-4 px-4 py-2.5 rounded-lg border text-xs flex items-center justify-between ${
                toast.isError
                  ? 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
                  : 'bg-sky-50 dark:bg-sky-500/10 border-sky-200 dark:border-sky-500/30 text-sky-800 dark:text-sky-200'
              }`}
            >
              <span>{toast.text}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white ml-4"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {activeTab === 'releases' && (
            <div className="space-y-4">
              {/* Filter Bar */}
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <select
                    value={selectedGenre}
                    onChange={(e) => setSelectedGenre(e.target.value)}
                    className="h-9 px-3 text-xs bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-500"
                  >
                    {genres.map((g) => (
                      <option key={g.slug || 'all'} value={g.slug}>
                        {g.label}
                      </option>
                    ))}
                  </select>

                  <div className="flex items-center gap-1 p-1 bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg">
                    <button
                      type="button"
                      onClick={() => setOnlyAudio(true)}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        onlyAudio
                          ? 'bg-slate-100 dark:bg-white/10 text-slate-900 dark:text-white'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      С доступным аудио
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyAudio(false)}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        !onlyAudio
                          ? 'bg-slate-100 dark:bg-white/10 text-slate-900 dark:text-white'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      Все релизы
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Фильтр по названию или жанру..."
                    className="h-9 px-3 text-xs bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500 w-full sm:w-64"
                  />
                </div>
              </div>

              {/* Release Feed */}
              <div className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl overflow-hidden">
                  {feedLoading ? (
                    <div className="divide-y divide-slate-100 dark:divide-white/5">
                      {Array.from({ length: 8 }).map((_, i) => (
                        <div key={i} className="p-4 flex items-center gap-3.5 animate-pulse">
                          <div className="w-14 h-14 rounded-lg bg-slate-200 dark:bg-white/5 shrink-0" />
                          <div className="flex-1 space-y-2">
                            <div className="h-4 bg-slate-200 dark:bg-white/5 rounded w-3/4" />
                            <div className="h-3 bg-slate-200 dark:bg-white/5 rounded w-1/2" />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : feedError ? (
                    <div className="p-8 text-center space-y-3">
                      <p className="text-sm text-red-600 dark:text-red-400">{feedError}</p>
                      <button
                        type="button"
                        onClick={() => void loadFeed(selectedGenre, onlyAudio)}
                        className="px-4 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-200"
                      >
                        Повторить загрузку
                      </button>
                    </div>
                  ) : filteredReleases.length === 0 ? (
                    <div className="p-8 text-center space-y-2">
                      <p className="text-sm text-slate-700 dark:text-slate-300 font-medium">
                        Релизов по текущему фильтру не найдено
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Попробуйте отключить фильтр «С доступным аудио» или выбрать другой жанр.
                      </p>
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100 dark:divide-white/5">
                      {filteredReleases.slice(0, visibleCount).map((item) => {
                        const isSelected = selectedId === item.id;
                        const isPub = historyLoaded
                          ? history.some((h) => h.tracklistId === item.id)
                          : Boolean(item.published || history.some((h) => h.tracklistId === item.id));

                        return (
                          <div
                            key={item.id}
                            onClick={() => void handleInspectUrl(item.url, item.id, item)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                void handleInspectUrl(item.url, item.id, item);
                              }
                            }}
                            className={`p-4 flex items-center gap-3.5 cursor-pointer transition-colors ${
                              isSelected ? 'bg-sky-50 dark:bg-sky-500/10' : 'hover:bg-slate-50 dark:hover:bg-white/[0.025]'
                            }`}
                          >
                            <ArtworkImage
                              src={item.artworkUrl}
                              alt={item.title}
                              className="w-14 h-14"
                            />

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <h3 className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                                  {item.title}
                                </h3>
                              </div>

                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                                {item.date && (
                                  <span className="font-mono tabular-nums">{item.date}</span>
                                )}
                                {item.duration && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">{item.duration}</span>
                                  </>
                                )}
                                {item.idedRatio && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">
                                      {item.idedRatio} треков
                                    </span>
                                  </>
                                )}
                                {item.genres && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="truncate max-w-[200px]">{item.genres}</span>
                                  </>
                                )}
                              </div>

                              <div className="mt-1 flex items-center gap-2 text-[11px]">
                                <span
                                  className={
                                    item.hasDownloadableSource
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : item.audioStatus === 'unknown'
                                        ? 'text-slate-500 dark:text-slate-400'
                                        : 'text-slate-400 dark:text-slate-500'
                                  }
                                >
                                  {item.platforms.length > 0
                                    ? item.platforms
                                        .map((p) =>
                                          p === 'soundcloud'
                                            ? 'SoundCloud'
                                            : p === 'apple'
                                              ? 'Apple Podcasts'
                                              : p === 'youtube'
                                                ? 'YouTube'
                                                : p === 'hearthis'
                                                  ? 'HearThis'
                                                  : p === 'mixcloud'
                                                    ? 'Mixcloud'
                                                    : p,
                                        )
                                        .join(' · ')
                                    : item.audioStatus === 'unknown'
                                      ? 'Аудио: откройте сет'
                                      : 'Нет аудиоссылки'}
                                </span>
                                {isPub && (
                                  <>
                                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">·</span>
                                    <span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">
                                      <Check className="w-3 h-3" /> В канале
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>

                            {item.hasDownloadableSource && (
                              <button
                                type="button"
                                onClick={(e) => void handleQuickPublish(item, e)}
                                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 text-white inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                                title="Опубликовать в Telegram через GitHub Actions"
                              >
                                <Send className="w-3.5 h-3.5" />
                                <span className="hidden sm:inline">Опубликовать</span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!feedLoading && !feedError && filteredReleases.length > 0 && (
                    <div
                      ref={feedSentinelRef}
                      className="px-4 py-3.5 border-t border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400"
                    >
                      <span className="font-mono tabular-nums">
                        Показано {Math.min(visibleCount, filteredReleases.length)} из {filteredReleases.length}
                      </span>

                      <div className="flex items-center gap-2.5">
                        {loadingMore ? (
                          <span className="inline-flex items-center gap-1.5 text-sky-600 dark:text-sky-400">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Подгружаем следующие релизы с 1001Tracklists...
                          </span>
                        ) : loadMoreError ? (
                          <>
                            <span className="text-red-600 dark:text-red-400">{loadMoreError}</span>
                            <button
                              type="button"
                              onClick={() => void handleLoadMoreFromSite()}
                              className="px-3 py-1.5 rounded-md bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              Повторить
                            </button>
                          </>
                        ) : visibleCount < filteredReleases.length ? (
                          <button
                            type="button"
                            onClick={() => setVisibleCount((c) => c + 25)}
                            className="px-3 py-1.5 rounded-md bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-slate-700 dark:text-slate-200 transition-colors"
                          >
                            Показать ещё ({Math.min(25, filteredReleases.length - visibleCount)})
                          </button>
                        ) : hasMoreFromSite ? (
                          <button
                            type="button"
                            onClick={() => void handleLoadMoreFromSite()}
                            className="px-3 py-1.5 rounded-md bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-slate-700 dark:text-slate-200 transition-colors"
                          >
                            Подгрузить ещё с 1001TL
                          </button>
                        ) : (
                          <span>Достигнут конец ленты</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>

              {inspectorOpen && (
                <div
                  className="fixed inset-0 z-40 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm overflow-hidden overscroll-none"
                  role="dialog"
                  aria-modal="true"
                  onClick={() => setInspectorOpen(false)}
                >
                  <div
                    className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl shadow-2xl overflow-hidden"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <ReleaseInspector
                      details={inspectedDetails}
                      loading={inspectLoading}
                      error={inspectError}
                      requestedUrl={requestedUrl || urlInput.trim() || undefined}
                      published={
                        historyLoaded
                          ? Boolean(inspectedDetails && history.some((h) => h.tracklistId === inspectedDetails.id))
                          : inspectedPublished
                      }
                      publishedRecord={
                        inspectedDetails
                          ? history.find((h) => h.tracklistId === inspectedDetails.id)
                          : undefined
                      }
                      settings={settings}
                      telegramConfigured={cloudConfig.configured || githubConfig.hasPat || telegramConfig.configured}
                      onStartJob={handleStartJobFromInspector}
                      onImportHtml={handleImportHtml}
                      onOpenEditPublished={(record, details) => {
                        setInspectorOpen(false);
                        setEditingPost({ record, details });
                      }}
                      onOpenSettings={() => {
                        setInspectorOpen(false);
                        setActiveTab('settings');
                      }}
                      onClose={() => setInspectorOpen(false)}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'jobs' && (
            <JobsView
              jobs={jobs}
              githubRuns={githubRuns}
              githubRepo={githubConfig.repo}
              onRefresh={() => {
                void fetchJobs().then((res) => setJobs(res.jobs)).catch(() => {});
                void fetchGitHubWorkflowRuns().then((res) => setGithubRuns(res.runs)).catch(() => {});
              }}
              onRetryJob={async (job) => {
                const res = await createJob({
                  tracklistId: job.tracklistId,
                  tracklistUrl: job.tracklistUrl,
                  title: job.title,
                  performer: job.performer,
                  artworkUrl: job.artworkUrl,
                  format: job.format,
                  publishMode: job.publishMode,
                  sendToTelegram: true,
                  customAudioUrl: job.customAudioUrl,
                  customArtworkUrl: job.customArtworkUrl,
                });
                setJobs((prev) => [res.job, ...prev]);
                showToast(
                  res.dispatchedVia === 'aistudio'
                    ? 'Повторный запуск отправлен в бэкенд AI Studio'
                    : res.dispatchedVia === 'github'
                      ? 'Повторный запуск отправлен напрямую в GitHub Actions'
                      : 'Повторный запуск отправлен в GitHub Actions через Cloudflare',
                );
                if (res.dispatchedVia !== 'aistudio') {
                  fetchGitHubWorkflowRuns()
                    .then((r) => setGithubRuns(r.runs))
                    .catch(() => {});
                }
              }}
              onDeleteJob={async (jobId) => {
                const res = await deleteJob(jobId);
                setJobs(res.jobs);
              }}
              onClearFinished={async () => {
                const res = await clearFinishedJobsApi();
                setJobs(res.jobs);
              }}
              onGoToReleases={() => setActiveTab('releases')}
            />
          )}

          {activeTab === 'history' && (
            <HistoryView
              history={history}
              onEditPost={(record, initialPlacement) => setEditingPost({ record, initialPlacement })}
              onExtractToCaption={async (record) => {
                try {
                  const res = await extractTracklistToAudioCaption(record.tracklistId);
                  setHistory(res.history);
                  setHistoryLoaded(true);
                  const delInfo =
                    res.deletedCommentCount && res.deletedCommentCount > 0
                      ? ` (удалено старых комментариев: ${res.deletedCommentCount})`
                      : '';
                  showToast(`Треклист успешно перенесён в аннотацию к аудио!${delInfo}`);
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Не удалось перенести треклист в аннотацию';
                  setEditingPost({ record, initialPlacement: 'audio_caption' });
                  showToast(msg, true);
                }
              }}
              onDelete={async (tracklistId, deleteFromTelegram = false) => {
                const res = await deleteHistoryRecord(tracklistId, deleteFromTelegram);
                setHistory(res.history);
                setHistoryLoaded(true);
                if (res.jobs) {
                  setJobs(res.jobs);
                }
                setReleases((prev) =>
                  prev.map((r) => (r.id === tracklistId ? { ...r, published: false } : r)),
                );
                if (inspectedDetails?.id === tracklistId) {
                  setInspectedPublished(false);
                }
                if (deleteFromTelegram) {
                  if (res.telegramWarning) {
                    showToast(res.telegramWarning);
                  } else if (res.deletedTelegramCount && res.deletedTelegramCount > 0) {
                    showToast(`Запись удалена (удалено сообщений в Telegram: ${res.deletedTelegramCount})`);
                  } else {
                    showToast('Запись удалена из истории');
                  }
                } else {
                  showToast('Запись удалена из истории');
                }
              }}
              onClearAll={async () => {
                const res = await clearHistoryApi();
                setHistory(res.history);
                setHistoryLoaded(true);
                if (res.jobs) {
                  setJobs(res.jobs);
                }
                setReleases((prev) => prev.map((r) => ({ ...r, published: false })));
                setInspectedPublished(false);
                showToast('История публикаций очищена');
              }}
              onGoToReleases={() => setActiveTab('releases')}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              settings={settings}
              genres={genres}
              telegramConfig={telegramConfig}
              proxyStatus={proxyStatus}
              youtubeCookiesStatus={youtubeCookiesStatus}
              mixcloudCookiesStatus={mixcloudCookiesStatus}
              cloudStatus={cloudConfig}
              githubConfig={githubConfig}
              autoPollStatus={autoPollStatus}
              onSaveTelegram={async (payload) => {
                const res = await saveAndVerifyTelegramConfig(payload);
                setTelegramConfig(res.config);
                return res.verified;
              }}
              onSaveGitHub={async (payload) => {
                const res = await saveGitHubConfig(payload);
                setGithubConfig(res.github);
                return res.github;
              }}
              onSaveProxy={async (proxyUrl) => {
                const res = await saveScraperProxy(proxyUrl);
                setProxyStatus(res.proxy);
                return res;
              }}
              onSaveYouTubeCookies={async (content) => {
                const res = await saveYouTubeCookies(content);
                setYoutubeCookiesStatus(res.cookies);
                return res.cookies;
              }}
              onDeleteYouTubeCookies={async () => {
                const res = await deleteYouTubeCookies();
                setYoutubeCookiesStatus(res.cookies);
                return res.cookies;
              }}
              onSaveMixcloudCookies={async (content) => {
                const res = await saveMixcloudCookies(content);
                setMixcloudCookiesStatus(res.cookies);
                return res.cookies;
              }}
              onDeleteMixcloudCookies={async () => {
                const res = await deleteMixcloudCookies();
                setMixcloudCookiesStatus(res.cookies);
                return res.cookies;
              }}
              onConnectCloudDb={async (payload) => {
                const res = await connectCloudDb(payload);
                setCloudConfig(res.cloud);
                setHistory(res.history);
                setHistoryLoaded(true);
                setSettings(res.settings);
                setJobs(res.jobs);
                setAutoPollStatus(res.autoPollStatus);
                if (res.youtubeCookies) {
                  setYoutubeCookiesStatus(res.youtubeCookies);
                }
                if (res.mixcloudCookies) {
                  setMixcloudCookiesStatus(res.mixcloudCookies);
                }
                if (res.telegramConfig) {
                  setTelegramConfig(res.telegramConfig);
                }
                if (res.githubConfig) {
                  setGithubConfig(res.githubConfig);
                }
                fetchGitHubWorkflowRuns()
                  .then((r) => setGithubRuns(r.runs))
                  .catch(() => {});
                return res.cloud;
              }}
              onSyncCloudDb={async () => {
                const res = await syncCloudDbNow();
                setCloudConfig(res.cloud);
                setHistory(res.history);
                setHistoryLoaded(true);
                setSettings(res.settings);
                setJobs(res.jobs);
                setAutoPollStatus(res.autoPollStatus);
                if (res.youtubeCookies) {
                  setYoutubeCookiesStatus(res.youtubeCookies);
                }
                if (res.mixcloudCookies) {
                  setMixcloudCookiesStatus(res.mixcloudCookies);
                }
                if (res.telegramConfig) {
                  setTelegramConfig(res.telegramConfig);
                }
                if (res.githubConfig) {
                  setGithubConfig(res.githubConfig);
                }
                return res.cloud;
              }}
              onDisconnectCloudDb={async () => {
                const res = await disconnectCloudDbApi();
                setCloudConfig(res.cloud);
                return res.cloud;
              }}
              onSaveSettings={async (patch) => {
                const res = await saveSettings(patch);
                setSettings(res.settings);
              }}
              onTriggerPollNow={async () => {
                const res = await triggerAutoPollNow();
                setAutoPollStatus({
                  lastPollAt: res.lastPollAt,
                  lastPollResult: res.lastPollResult,
                });
                fetchJobs()
                  .then((jRes) => setJobs(jRes.jobs))
                  .catch(() => {});
                fetchGitHubWorkflowRuns()
                  .then((r) => setGithubRuns(r.runs))
                  .catch(() => {});
                return { dispatchedVia: res.dispatchedVia };
              }}
            />
          )}
        </main>
      </div>

      {editingPost && (
        <EditPublishedPostModal
          record={editingPost.record}
          initialDetails={editingPost.details}
          initialPlacement={editingPost.initialPlacement}
          settings={settings}
          onClose={() => setEditingPost(null)}
          onUpdated={(updatedHistory) => {
            setHistory(updatedHistory);
            showToast('Изменения сохранены — пост в Telegram обновлён');
          }}
        />
      )}
    </div>
  );
}
