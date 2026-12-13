import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { GitHubWorkflowRun, PublishJob } from '../../shared/types.ts';
import { ArtworkImage } from './ArtworkImage.tsx';
import { PaginationBar } from './PaginationBar.tsx';

interface JobsViewProps {
  jobs: PublishJob[];
  githubRuns: GitHubWorkflowRun[];
  githubRepo: string;
  onRefresh: () => void;
  onRetryJob: (job: PublishJob) => Promise<void>;
  onDeleteJob: (jobId: string) => Promise<void>;
  onClearFinished: () => Promise<void>;
  onGoToReleases: () => void;
}

type JobStatusFilter = 'all' | 'active' | 'completed' | 'failed';
type JobTargetFilter = 'all' | 'telegram' | 'download';

const PAGE_SIZE_KEY = 'setcast-jobs-page-size';
const ALLOWED_PAGE_SIZES = [10, 25, 50, 100];

const STATUS_LABELS: Record<PublishJob['status'], string> = {
  queued: 'В очереди',
  scraping: 'Чтение треклиста',
  downloading: 'Скачивание аудио',
  transcoding: 'Конвертация и обложка',
  uploading: 'Отправка в Telegram',
  completed: 'Готово',
  failed: 'Ошибка',
};

function formatBytes(bytes?: number): string {
  if (!bytes) return '—';
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatDuration(seconds?: number): string {
  if (!seconds) return '—';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatTimeRu(iso: string): string {
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function JobsView({
  jobs,
  githubRuns,
  githubRepo,
  onRefresh,
  onRetryJob,
  onDeleteJob,
  onClearFinished,
  onGoToReleases,
}: JobsViewProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<JobStatusFilter>('all');
  const [targetFilter, setTargetFilter] = useState<JobTargetFilter>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
      if (ALLOWED_PAGE_SIZES.includes(saved)) return saved;
    } catch {
      // ignore
    }
    return 25;
  });

  const hasFinished = jobs.some((j) => j.status === 'completed' || j.status === 'failed');

  const counts = useMemo(() => {
    let active = 0;
    let completed = 0;
    let failed = 0;
    for (const j of jobs) {
      if (j.status === 'completed') completed += 1;
      else if (j.status === 'failed') failed += 1;
      else active += 1;
    }
    return { active, completed, failed };
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return jobs.filter((job) => {
      if (statusFilter === 'active' && (job.status === 'completed' || job.status === 'failed')) {
        return false;
      }
      if (statusFilter === 'completed' && job.status !== 'completed') {
        return false;
      }
      if (statusFilter === 'failed' && job.status !== 'failed') {
        return false;
      }
      if (targetFilter === 'telegram' && !job.sendToTelegram) {
        return false;
      }
      if (targetFilter === 'download' && job.sendToTelegram) {
        return false;
      }
      if (q) {
        const hay = `${job.title} ${job.performer} ${job.sourcePlatform || ''} ${job.progressText} ${job.error || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [jobs, query, statusFilter, targetFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredJobs.length / pageSize));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    if (page !== safePage) {
      setPage(safePage);
    }
  }, [page, safePage]);

  const paginatedJobs = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredJobs.slice(start, start + pageSize);
  }, [filteredJobs, safePage, pageSize]);

  const handlePageSizeChange = (nextSize: number) => {
    setPageSize(nextSize);
    setPage(1);
    try {
      window.localStorage.setItem(PAGE_SIZE_KEY, String(nextSize));
    } catch {
      // ignore
    }
  };

  const hasActiveFilters = Boolean(query.trim()) || statusFilter !== 'all' || targetFilter !== 'all';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Очередь Cloudflare D1 и GitHub Actions</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            GitHub Actions скачивает аудио (до 320 kbps / 2 ГБ через MTProto), публикует пост в Telegram и записывает прогресс напрямую в Cloudflare D1.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {hasFinished && (
            <button
              type="button"
              onClick={() => void onClearFinished()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-[#121721] dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 transition-colors whitespace-nowrap"
            >
              Очистить завершённые
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-[#121721] dark:hover:bg-white/5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Обновить
          </button>
        </div>
      </div>

      {/* Live GitHub Actions Workflow Runs */}
      {githubRuns.length > 0 && (
        <div className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
            <span className="inline-flex items-center gap-1.5">
              <GitBranch className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
              Последние запуски GitHub Actions ({githubRepo})
            </span>
            <a
              href={`https://github.com/${githubRepo}/actions`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sky-600 dark:text-sky-400 hover:underline inline-flex items-center gap-1"
            >
              Открыть все логи
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
            {githubRuns.slice(0, 6).map((run) => {
              const isRunning = run.status !== 'completed';
              const isOk = run.conclusion === 'success';
              const isFail = run.conclusion === 'failure' || run.conclusion === 'cancelled' || run.conclusion === 'timed_out';
              return (
                <a
                  key={run.id}
                  href={run.htmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0B0E14] border border-slate-200 dark:border-white/10 hover:border-sky-400/50 transition-colors flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-800 dark:text-slate-200 truncate">
                      {run.name}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                      {formatTimeRu(run.createdAt)}
                    </div>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-medium shrink-0 ${
                      isRunning
                        ? 'text-sky-600 dark:text-sky-400'
                        : isOk
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : isFail
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {isRunning && <Loader2 className="w-3 h-3 animate-spin" />}
                    {!isRunning && isOk && <CheckCircle2 className="w-3 h-3" />}
                    {!isRunning && isFail && <AlertCircle className="w-3 h-3" />}
                    {isRunning
                      ? run.status === 'in_progress'
                        ? 'Выполняется'
                        : 'В очереди'
                      : isOk
                        ? 'Готово'
                        : run.conclusion || 'Завершён'}
                  </span>
                </a>
              );
            })}
          </div>
        </div>
      )}

      {jobs.length > 0 && (
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as JobStatusFilter);
                setPage(1);
              }}
              aria-label="Фильтр по статусу задач"
              className="h-9 px-3 text-xs bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-500"
            >
              <option value="all">Все статусы ({jobs.length})</option>
              <option value="active">В работе ({counts.active})</option>
              <option value="completed">Готово ({counts.completed})</option>
              <option value="failed">Ошибки ({counts.failed})</option>
            </select>

            <select
              value={targetFilter}
              onChange={(e) => {
                setTargetFilter(e.target.value as JobTargetFilter);
                setPage(1);
              }}
              aria-label="Фильтр по типу задачи"
              className="h-9 px-3 text-xs bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-500"
            >
              <option value="all">Все задачи</option>
              <option value="telegram">Публикация в Telegram</option>
              <option value="download">Только файл</option>
            </select>
          </div>

          <div className="relative w-full lg:w-72">
            <Search className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Поиск по названию, источнику, ошибке..."
              className="w-full h-9 pl-9 pr-3 text-xs bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
            />
          </div>
        </div>
      )}

      {jobs.length === 0 ? (
        <div className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-10 text-center">
          <p className="text-sm text-slate-700 dark:text-slate-300 font-medium">Очередь пока пуста</p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 max-w-md mx-auto">
            Выберите любой треклист в ленте релизов или вставьте ссылку на сет, чтобы отправить задачу в GitHub Actions.
          </p>
          <button
            type="button"
            onClick={onGoToReleases}
            className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 text-white transition-colors"
          >
            Перейти к релизам
          </button>
        </div>
      ) : filteredJobs.length === 0 ? (
        <div className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl p-10 text-center">
          <p className="text-sm text-slate-700 dark:text-slate-300 font-medium">
            Задач по выбранному фильтру не найдено
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setStatusFilter('all');
                setTargetFilter('all');
                setPage(1);
              }}
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-white/5 hover:bg-slate-200 dark:hover:bg-white/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 transition-colors"
            >
              Сбросить фильтры
            </button>
          )}
        </div>
      ) : (
        <div className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-white/10 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-4">Сет</th>
                  <th className="py-3 px-4">Статус и прогресс</th>
                  <th className="py-3 px-4">Параметры</th>
                  <th className="py-3 px-4 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {paginatedJobs.map((job) => {
                  const isActive = job.status !== 'completed' && job.status !== 'failed';

                  return (
                    <tr key={job.id} className="hover:bg-slate-50 dark:hover:bg-white/[0.02]">
                      <td className="py-3 px-4 align-top">
                        <div className="flex items-start gap-3 min-w-[230px]">
                          <ArtworkImage src={job.artworkUrl} alt={job.title} className="w-11 h-11 shrink-0" />
                          <div className="min-w-0">
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-xs">
                              {job.title}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                              {job.sendToTelegram ? 'В Telegram' : 'Только файл'}
                              {job.sourcePlatform && (
                                <>
                                  <span aria-hidden="true"> · </span>
                                  <span className="capitalize">{job.sourcePlatform}</span>
                                </>
                              )}
                            </div>
                            {job.error && (
                              <div className="text-[11px] text-red-600 dark:text-red-400 mt-1 max-w-md leading-snug">
                                {job.error}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="py-3 px-4 align-top">
                        <div
                          className={`inline-flex items-center gap-1.5 font-medium whitespace-nowrap ${
                            job.status === 'completed'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : job.status === 'failed'
                                ? 'text-red-600 dark:text-red-400'
                                : 'text-sky-600 dark:text-sky-400'
                          }`}
                        >
                          {isActive && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                          {job.status === 'completed' && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />}
                          {job.status === 'failed' && <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
                          <span>{STATUS_LABELS[job.status]}</span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 max-w-xs">
                          {job.progressText}
                        </div>
                      </td>

                      <td className="py-3 px-4 align-top font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        <span>{job.format.toUpperCase()}</span>
                        {job.bitrateKbps ? ` · ${job.bitrateKbps}k` : ''}
                        {job.fileSizeBytes ? ` · ${formatBytes(job.fileSizeBytes)}` : ''}
                        {job.durationSeconds ? ` · ${formatDuration(job.durationSeconds)}` : ''}
                      </td>

                      <td className="py-3 px-4 align-top text-right whitespace-nowrap">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {job.telegramMessageUrl && (
                            <a
                              href={job.telegramMessageUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-sky-50 hover:bg-sky-100 dark:bg-sky-500/15 dark:hover:bg-sky-500/25 border border-sky-200 dark:border-sky-500/30 text-sky-700 dark:text-sky-300 transition-colors whitespace-nowrap"
                            >
                              Пост в Telegram
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                          {job.status === 'failed' && (
                            <button
                              type="button"
                              onClick={() => void onRetryJob(job)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-slate-100 hover:bg-slate-200/80 dark:bg-white/5 dark:hover:bg-white/10 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              Повторить
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void onDeleteJob(job.id)}
                            className="p-1.5 rounded-md text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                            title="Убрать из очереди"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <PaginationBar
            totalItems={filteredJobs.length}
            page={safePage}
            pageSize={pageSize}
            onPageChange={setPage}
            onPageSizeChange={handlePageSizeChange}
          />
        </div>
      )}
    </div>
  );
}
