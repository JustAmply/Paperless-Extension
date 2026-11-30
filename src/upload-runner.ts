import { message } from './shared/i18n.js';
import {
  errorMessage,
  UserError,
  type Job,
  type Settings,
  type ImportResult,
} from './shared/model.js';
import {
  hasBadgeFailure,
  hasImportWork,
  importDeadline,
  nextImportCheck,
} from './shared/job-state.js';

const MAX_CONCURRENT_IMPORT_CHECKS = 4;
const MAX_PREPARED_UPLOADS = 3;

interface PreparedPdf {
  file: Blob;
  name: string;
}

export function createUploadRunner(effects: {
  getJobs(): Promise<Job[]>;
  getFile(id: string, captured: boolean): Promise<Blob | undefined>;
  putJob(job: Job): Promise<void>;
  finishJob(job: Job): Promise<void>;
  updateImportResult(job: Job, result: ImportResult): Promise<void>;
  getSettings(): Promise<Settings | undefined>;
  validatePdf(file: Blob): Promise<void>;
  downloadPdf(url: string): Promise<PreparedPdf | undefined>;
  uploadPdf(
    settings: Settings,
    file: Blob,
    name: string,
  ): Promise<{ status: 'accepted'; taskId: string } | { status: 'uncertain' }>;
  checkImport(settings: Settings, taskId: string): Promise<ImportResult>;
  changed(): Promise<unknown>;
}): { run(): Promise<void> } {
  const {
    getJobs,
    getFile,
    putJob,
    finishJob,
    updateImportResult,
    getSettings,
    validatePdf,
    downloadPdf,
    uploadPdf,
    checkImport,
  } = effects;

  async function notify(): Promise<void> {
    // The toolbar is advisory; durable job state drives the queue.
    await effects.changed().catch(() => undefined);
  }

  async function recover(): Promise<void> {
    const interrupted = (await getJobs()).filter(
      (job) => job.status === 'uploading' || job.status === 'downloading',
    );
    for (const job of interrupted) {
      const uploading = job.status === 'uploading';
      await finishJob({
        ...job,
        status: uploading ? 'uncertain' : 'failed',
        message: uploading
          ? message('uploadUncertain')
          : message('downloadInterrupted'),
      });
    }
    if (interrupted.length) await notify();
  }

  async function jobSettings(job: Job): Promise<Settings> {
    const settings = await getSettings();
    if (!settings) throw new UserError(message('setupServer'));
    if (job.serverUrl !== settings.url)
      throw new UserError(message('destinationChanged'));
    return settings;
  }

  async function prepare(job: Job): Promise<PreparedPdf | undefined> {
    const captured = job.source?.fingerprint !== undefined;
    const file = await getFile(job.id, captured);
    if (file) {
      await validatePdf(file);
      return { file, name: job.name };
    }
    if (captured) throw new UserError(message('cacheUnavailable'));
    if (!job.source) throw new UserError(message('fileUnavailable'));
    await jobSettings(job);
    await putJob({
      ...job,
      status: 'downloading',
      message: message('fetchingOpenPdf'),
    });
    const pdf = await downloadPdf(job.source.url);
    if (pdf) await validatePdf(pdf.file);
    return pdf;
  }

  async function transfer(job: Job, file: Blob): Promise<Job> {
    const settings = await jobSettings(job);
    await putJob({
      ...job,
      status: 'uploading',
      message: message('sendingToPaperless'),
    });
    const outcome = await uploadPdf(settings, file, job.name);
    return {
      ...job,
      status: outcome.status,
      completedAt: Date.now(),
      message: message(
        outcome.status === 'accepted' ? 'uploadAccepted' : 'uploadUncertain',
      ),
      ...(outcome.status === 'accepted'
        ? {
            importTask: {
              taskId: outcome.taskId,
              serverUrl: settings.url,
              startedAt: Date.now(),
            },
          }
        : {}),
    };
  }

  async function processJob(
    job: Job,
    prepared: Promise<PreparedPdf | undefined>,
  ): Promise<Job> {
    let result: Job;
    try {
      const pdf = await prepared;
      if (pdf) {
        job = { ...job, name: pdf.name };
        result = await transfer(job, pdf.file);
      } else {
        result = {
          ...job,
          status: 'skipped',
          message: message('sourceNotPdf'),
        };
      }
    } catch (error) {
      result = { ...job, status: 'failed', message: errorMessage(error) };
    }
    try {
      await finishJob(result);
    } catch {
      // Retry only the atomic state write, never the upload POST.
      await finishJob(result);
    }
    return result;
  }

  async function processBatch(queued: Job[], failed: boolean): Promise<void> {
    // Keep at most three PDFs in preparation, including the current upload.
    // Only the upload loop sends POSTs and commits terminal results in order.
    const prepared: Promise<PreparedPdf | undefined>[] = [];
    let next = 0;
    try {
      for (const [index, job] of queued.entries()) {
        while (prepared.length < MAX_PREPARED_UPLOADS && next < queued.length) {
          const pdf = prepare(queued[next++]!);
          // A later preparation can fail before the loop reaches its job.
          void pdf.catch(() => undefined);
          prepared.push(pdf);
        }
        const result = await processJob(job, prepared.shift()!);
        const firstFailure = !failed && hasBadgeFailure(result);
        failed ||= firstFailure;
        if (firstFailure || index === queued.length - 1) await notify();
      }
    } finally {
      // Do not recover started downloads while they still belong to this runner.
      await Promise.allSettled(prepared);
    }
  }

  let running: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  let requestCount = 0;

  async function processImport(job: Job): Promise<void> {
    const task = job.importTask;
    if (!task) return;
    let result: ImportResult;
    // A long upload queue can use the time window before the first lookup.
    // Still check once; completed imports should not be reported as unknown.
    if (task.checkedAt !== undefined && Date.now() >= importDeadline(job)) {
      result = {
        status: 'unavailable',
        message: message('importTakingLonger'),
      };
    } else {
      const settings = await getSettings();
      result =
        settings?.url === task.serverUrl
          ? await checkImport(settings, task.taskId)
          : { status: 'unavailable', message: message('uploadOtherServer') };
    }
    await updateImportResult(job, result);
    if (
      !job.dismissed &&
      (task.result?.status === 'failure') !== (result.status === 'failure')
    )
      await notify();
  }

  async function checkDueImports(
    imports: Job[],
    now: number,
    requestAtRead: number,
  ): Promise<void> {
    let next = 0;
    let failed = false;
    async function checkNext(): Promise<void> {
      while (!failed && requestCount === requestAtRead) {
        const job = imports[next];
        if (!job || nextImportCheck(job) > now) return;
        next++;
        try {
          await processImport(job);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }
    // Keep ownership of every started GET until its result is persisted.
    const checks = await Promise.allSettled(
      Array.from(
        { length: Math.min(MAX_CONCURRENT_IMPORT_CHECKS, imports.length) },
        checkNext,
      ),
    );
    const rejection = checks.find((check) => check.status === 'rejected');
    if (rejection) throw rejection.reason;
  }

  async function waitForCheck(check: Promise<void>): Promise<boolean> {
    const interrupted = new Promise<boolean>((resolve) => {
      wake = () => resolve(false);
    });
    try {
      return await Promise.race([check.then(() => true), interrupted]);
    } finally {
      wake = undefined;
    }
  }

  async function drain(): Promise<number> {
    await recover();
    let checking: Promise<void> | undefined;
    try {
      while (true) {
        const requestAtRead = requestCount;
        const jobs = await getJobs();
        const queued = jobs.filter((job) => job.status === 'queued');
        if (queued.length) {
          // Staging and dismissal cannot replace jobs while this batch is active.
          await processBatch(queued, jobs.some(hasBadgeFailure));
          continue;
        }
        if (requestCount !== requestAtRead) continue;
        if (!checking) {
          const imports = jobs
            .filter(hasImportWork)
            .sort((a, b) => nextImportCheck(a) - nextImportCheck(b));
          const pending = imports[0];
          if (!pending) return requestAtRead;
          const now = Date.now();
          const delay = nextImportCheck(pending) - now;
          if (delay > 0) {
            await new Promise<void>((resolve) => {
              const finish = () => {
                clearTimeout(timer);
                wake = undefined;
                resolve();
              };
              const timer = setTimeout(finish, delay);
              wake = finish;
            });
            continue;
          }
          checking = checkDueImports(imports, now, requestAtRead);
        }
        // A start signal wakes uploads while the current GETs finish.
        if (await waitForCheck(checking)) checking = undefined;
      }
    } finally {
      // Keep ownership of any in-flight check even if processing fails.
      await checking?.catch(() => undefined);
    }
  }

  return {
    run() {
      requestCount++;
      wake?.();
      running ??= (async () => {
        try {
          let handled: number;
          do {
            handled = await drain();
          } while (handled !== requestCount);
        } finally {
          running = undefined;
        }
      })();
      return running;
    },
  };
}
