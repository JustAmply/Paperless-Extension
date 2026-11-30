import type { Job } from './model.js';

export const IMPORT_CHECK_WINDOW_MS = 120_000;
export const SUCCESS_DISPLAY_SECONDS = [0, 8, 15, 30] as const;
export const DEFAULT_SUCCESS_DISPLAY_SECONDS = 8;
const IMPORT_CHECK_INTERVAL_MS = 5_000;
const FIRST_PENDING_RECHECK_MS = 500;

export function successDisplaySeconds(value: unknown): number {
  return (
    SUCCESS_DISPLAY_SECONDS.find((seconds) => seconds === value) ??
    DEFAULT_SUCCESS_DISPLAY_SECONDS
  );
}

export function hasImportWork(job: Job): boolean {
  if (job.status !== 'accepted' || !job.importTask) return false;
  const result = job.importTask.result;
  return !result || result.status === 'pending' || result.retryable === true;
}

export function hasBadgeFailure(job: Job): boolean {
  return (
    !job.dismissed &&
    (job.status === 'failed' ||
      job.status === 'uncertain' ||
      job.importTask?.result?.status === 'failure')
  );
}

export function importDeadline(job: Job): number {
  return (
    (job.importTask?.startedAt ?? job.completedAt ?? job.createdAt) +
    IMPORT_CHECK_WINDOW_MS
  );
}

export function nextImportCheck(job: Job): number {
  const task = job.importTask;
  if (!task?.checkedAt) return 0;
  const deadline = importDeadline(job);
  if (task.result?.retryable)
    return Math.min(deadline, task.checkedAt + 15_000);
  const first = task.firstCheckedAt;
  if (task.result?.status === 'pending' && first !== undefined) {
    if (task.checkedAt === first)
      return Math.min(deadline, first + FIRST_PENDING_RECHECK_MS);
    // Keep the original cadence when the early check also finds a pending task.
    if (task.checkedAt < first + IMPORT_CHECK_INTERVAL_MS)
      return Math.min(deadline, first + IMPORT_CHECK_INTERVAL_MS);
  }
  return Math.min(deadline, task.checkedAt + IMPORT_CHECK_INTERVAL_MS);
}

export function canDismissJob(job: Job): boolean {
  if (job.dismissed) return false;
  if (job.status === 'failed' || job.status === 'skipped') return true;
  return job.status === 'accepted' && !hasImportWork(job);
}

export function canRetryImport(job: Job, serverUrl: string): boolean {
  return (
    job.status === 'accepted' &&
    !job.dismissed &&
    job.importTask?.serverUrl === serverUrl &&
    job.importTask.result?.status === 'unavailable' &&
    !hasImportWork(job)
  );
}

export function isPreviousUpload(job: Job, serverUrl: string): boolean {
  if (job.status !== 'accepted' && job.status !== 'uncertain') return false;
  const previousServer = job.serverUrl ?? job.importTask?.serverUrl;
  // Keep duplicate protection for older records whose destination is unknown.
  return previousServer === undefined || previousServer === serverUrl;
}

export function isJobVisible(
  job: Job,
  now: number,
  displaySeconds: number,
  engaged = false,
): boolean {
  return (
    !job.dismissed && (engaged || now < jobVisibleUntil(job, displaySeconds))
  );
}

export function jobVisibleUntil(job: Job, displaySeconds: number): number {
  if (job.status !== 'accepted' || displaySeconds === 0) return Infinity;
  const task = job.importTask;
  if (
    task &&
    task.result?.status !== 'success' &&
    task.result?.status !== 'duplicate'
  )
    return Infinity;
  const finishedAt = task?.checkedAt ?? job.completedAt ?? job.createdAt;
  return finishedAt + displaySeconds * 1000;
}
