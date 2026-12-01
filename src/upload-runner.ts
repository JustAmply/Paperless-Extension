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
  updateImportResult(job: Job, result: ImportResult): Promise<Job | undefined>;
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
    // The source service checks the PDF signature and size while reading.
    return downloadPdf(job.source.url);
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

  async function processBatch(
    queued: Job[],
    failed: boolean,
    onFinished: (job: Job) => void,
  ): Promise<void> {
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
        onFinished(result);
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

  async function processImport(job: Job): Promise<Job | undefined> {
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
    const updated = await updateImportResult(job, result);
    if (
      updated &&
      !updated.dismissed &&
      (task.result?.status === 'failure') !== (result.status === 'failure')
    )
      await notify();
    return updated;
  }

  function waitForWork(nextCheck: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
      if (Number.isFinite(nextCheck))
        timer = setTimeout(wake, Math.max(0, nextCheck - Date.now()));
    });
  }

  async function drain(): Promise<number> {
    await recover();
    const imports = new Map<string, Job>();
    const checks = new Map<string, Promise<void>>();
    let batch: Promise<void> | undefined;
    let readQueue = true;
    let requestAtRead = requestCount;
    let failure: { error: unknown } | undefined;

    function track(job: Job | undefined): void {
      if (!job || !hasImportWork(job)) return;
      imports.set(job.id, job);
      wake?.();
    }

    async function sendBatch(queued: Job[], failed: boolean): Promise<void> {
      try {
        await processBatch(queued, failed, track);
      } catch (error) {
        failure ??= { error };
      } finally {
        batch = undefined;
        readQueue = true;
        wake?.();
      }
    }

    async function check(job: Job): Promise<void> {
      try {
        track(await processImport(job));
      } catch (error) {
        failure ??= { error };
      } finally {
        checks.delete(job.id);
        wake?.();
      }
    }

    function startDueChecks(): number {
      while (checks.size < MAX_CONCURRENT_IMPORT_CHECKS) {
        let next: Job | undefined;
        let due = Infinity;
        for (const job of imports.values()) {
          const time = nextImportCheck(job);
          if (time >= due) continue;
          next = job;
          due = time;
          if (due === 0) break;
        }
        if (!next || due > Date.now()) return due;
        imports.delete(next.id);
        checks.set(next.id, check(next));
      }
      return Infinity;
    }

    try {
      while (true) {
        if (failure) throw failure.error;
        if (!batch && (readQueue || requestAtRead !== requestCount)) {
          requestAtRead = requestCount;
          // A check may persist a newer result while this snapshot is read.
          const checking = new Set(checks.keys());
          const jobs = await getJobs();
          if (failure || requestAtRead !== requestCount) continue;
          readQueue = false;
          for (const id of imports.keys())
            if (!checking.has(id)) imports.delete(id);
          for (const job of jobs) if (!checking.has(job.id)) track(job);
          const queued = jobs.filter((job) => job.status === 'queued');
          if (queued.length)
            batch = sendBatch(queued, jobs.some(hasBadgeFailure));
        }
        const nextCheck = startDueChecks();
        if (!batch && !checks.size && !imports.size) return requestAtRead;
        await waitForWork(nextCheck);
      }
    } finally {
      // Leave durable state to the next runner only after our requests settle.
      await Promise.allSettled([batch, ...checks.values()]);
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
