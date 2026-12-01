import { message, resolveMessage, t } from '../shared/i18n.js';
import {
  isActive,
  sourceKey,
  MAX_BATCH_BYTES,
  UserError,
  type Job,
  type Source,
  type ImportResult,
} from '../shared/model.js';
import { pdfName, validatePdf } from '../shared/pdf.js';
import { notifyChange } from './changes.js';
import { openDatabase as open } from './database.js';
import type { CaptureRecord } from './sources.js';
import {
  captureKey,
  capturedFileKey,
  releaseCapturedFile,
  type StagedCapture,
} from './captured-files.js';
import {
  canDismissJob,
  canRetryImport,
  hasImportWork,
  isPreviousUpload,
} from '../shared/job-state.js';

const PDF_VALIDATION_BATCH_SIZE = 8;

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('jobs', mode);
    const request = run(tx.objectStore('jobs'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getJobs(): Promise<Job[]> {
  const jobs = await transaction<Job[]>('readonly', (store) => store.getAll());
  return jobs.sort((a, b) => a.createdAt - b.createdAt);
}

export async function getJobsById(ids: ReadonlySet<string>): Promise<Job[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('jobs');
    const store = tx.objectStore('jobs');
    const jobs: Job[] = [];
    for (const id of ids) {
      const read = store.get(id);
      read.onsuccess = () => {
        const job = read.result as Job | undefined;
        if (job) jobs.push(job);
      };
    }
    tx.oncomplete = () => resolve(jobs);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getFile(
  id: string,
  captured = true,
): Promise<Blob | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      captured ? ['stagedCaptures', 'sourceFiles', 'files'] : 'files',
    );
    const readFile = (store: IDBObjectStore, key: IDBValidKey) => {
      const read = store.get(key);
      read.onsuccess = () => resolve(read.result as Blob | undefined);
    };
    if (captured) {
      const read = tx.objectStore('stagedCaptures').get(id);
      read.onsuccess = () => {
        const reference = read.result as StagedCapture | undefined;
        if (reference)
          readFile(tx.objectStore('sourceFiles'), reference.bodyKey);
        else readFile(tx.objectStore('files'), id); // Older extensions staged a second Blob.
      };
    } else readFile(tx.objectStore('files'), id);
    tx.onabort = () => reject(tx.error);
  });
}

export async function finishJob(job: Job): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const captured = job.source?.fingerprint !== undefined;
    const tx = db.transaction(
      captured
        ? ['jobs', 'files', 'sources', 'sourceFiles', 'stagedCaptures']
        : ['jobs', 'files'],
      'readwrite',
    );
    tx.objectStore('jobs').put(job);
    if (captured) {
      const staged = tx.objectStore('stagedCaptures');
      const read = staged.get(job.id);
      staged.delete(job.id);
      read.onsuccess = () => {
        const reference = read.result as StagedCapture | undefined;
        if (reference) releaseCapturedFile(tx, reference.bodyKey);
      };
    }
    tx.objectStore('files').delete(job.id);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  notifyChange({ jobId: job.id });
}

export async function putJob(job: Job): Promise<void> {
  await transaction('readwrite', (store) => store.put(job));
  notifyChange({ jobId: job.id });
}

export async function updateImportResult(
  job: Job,
  result: ImportResult,
): Promise<Job | undefined> {
  let updated: Job | undefined;
  await transaction('readwrite', (store) => {
    const request = store.get(job.id);
    request.onsuccess = () => {
      const current = request.result as Job | undefined;
      // A new upload batch may have replaced this job while the GET was in flight.
      if (
        current?.status === 'accepted' &&
        current.importTask &&
        current.importTask.taskId === job.importTask?.taskId &&
        current.importTask.serverUrl === job.importTask.serverUrl
      ) {
        const checkedAt = Date.now();
        const task = current.importTask;
        updated = {
          ...current,
          importTask: {
            ...task,
            result,
            checkedAt,
            firstCheckedAt: task.firstCheckedAt ?? task.checkedAt ?? checkedAt,
          },
        };
        store.put(updated);
      }
    };
    return request;
  });
  if (updated) notifyChange({ jobId: job.id });
  return updated;
}

export async function retryImport(
  id: string,
  serverUrl: string,
): Promise<void> {
  let scheduled = false;
  await transaction('readwrite', (store) => {
    const request = store.get(id);
    request.onsuccess = () => {
      const job = request.result as Job | undefined;
      if (!job?.importTask || !canRetryImport(job, serverUrl)) return;
      store.put({
        ...job,
        importTask: {
          taskId: job.importTask.taskId,
          serverUrl,
          startedAt: Date.now(),
        },
      });
      scheduled = true;
    };
    return request;
  });
  if (!scheduled) throw new UserError(message('cannotCheckAgain'));
  notifyChange({ jobId: id });
}

export async function dismissResults(): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['jobs', 'files'], 'readwrite');
    const store = tx.objectStore('jobs');
    const request = store.getAll();
    request.onsuccess = () => {
      const jobs: Job[] = request.result;
      // Check and remove in one transaction so a new batch cannot race this action.
      if (jobs.some(isActive)) return;
      for (const job of jobs) {
        if (!canDismissJob(job)) continue;
        if (job.status === 'accepted') store.put({ ...job, dismissed: true });
        else store.delete(job.id);
        tx.objectStore('files').delete(job.id);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  notifyChange('jobs');
}

export async function enqueue(
  input: File[] | Source,
  serverUrl: string,
): Promise<void> {
  if (Array.isArray(input)) {
    if (!input.length) throw new UserError(message('selectPdf'));
    if (input.reduce((bytes, file) => bytes + file.size, 0) > MAX_BATCH_BYTES)
      throw new UserError(
        message('batchLimit', String(MAX_BATCH_BYTES / 1024 ** 2)),
      );
    for (
      let offset = 0;
      offset < input.length;
      offset += PDF_VALIDATION_BATCH_SIZE
    ) {
      const batch = input.slice(offset, offset + PDF_VALIDATION_BATCH_SIZE);
      if (batch.length === 1) {
        const file = batch[0]!;
        try {
          await validatePdf(file);
        } catch (error) {
          invalidSelectedFile(file, error);
        }
        continue;
      }
      const results = await Promise.allSettled(batch.map(validatePdf));
      // Report the first invalid input in selection order even on slow disks.
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected')
          invalidSelectedFile(batch[index]!, result.reason);
      }
    }
  }
  await stage(Array.isArray(input) ? input : [input], serverUrl, false);
}

function invalidSelectedFile(file: File, error: unknown): never {
  if (!(error instanceof UserError)) throw error;
  throw new UserError(
    t('invalidFileDetail', file.name, resolveMessage(error.userMessage)),
  );
}

export async function enqueueWindow(
  sources: Source[],
  serverUrl: string,
): Promise<void> {
  await stage(sources, serverUrl, true);
}

async function stage(
  entries: (File | Source)[],
  serverUrl: string,
  preserveUploads: boolean,
): Promise<void> {
  const db = await open();
  const stores = ['jobs', 'files'];
  if (entries.some((entry) => !(entry instanceof File)))
    stores.push('sources', 'sourceFiles', 'stagedCaptures');
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    const store = tx.objectStore('jobs');
    const current = store.getAll();
    let busy = false;
    current.onsuccess = () => {
      const jobs: Job[] = current.result;
      if (jobs.some(isActive)) {
        busy = true;
        tx.abort();
        return;
      }
      const completed = new Map(
        jobs.flatMap((job) =>
          job.source && isPreviousUpload(job, serverUrl)
            ? [[sourceKey(job.source), job] as const]
            : [],
        ),
      );
      store.clear();
      tx.objectStore('files').clear();
      for (const job of jobs.filter(hasImportWork)) store.put(job);
      if (preserveUploads) {
        for (const job of completed.values()) store.put(job);
      }
      entries.forEach((item, index) => {
        const isFile = item instanceof File;
        const kept =
          !isFile && preserveUploads
            ? completed.get(sourceKey(item))
            : undefined;
        const job: Job =
          !isFile && kept
            ? { ...kept, source: item }
            : {
                id: crypto.randomUUID(),
                name: isFile ? item.name : pdfName(item.url),
                status: 'queued',
                message: message('waitingForTransfer'),
                createdAt: Date.now() + index,
                serverUrl,
                ...(!isFile ? { source: item } : {}),
              };
        store.put(job);
        if (isFile) tx.objectStore('files').put(item, job.id);
        else if (!kept) {
          const key = captureKey(item);
          const captured = tx.objectStore('sources').get(key);
          captured.onsuccess = () => {
            const pdf = captured.result as CaptureRecord | undefined;
            if (
              item.fingerprint &&
              (!pdf ||
                pdf.url !== item.url ||
                pdf.fingerprint !== item.fingerprint)
            ) {
              job.status = 'failed';
              job.message = message('tabPdfChanged');
              store.put(job);
              return;
            }
            if (!pdf || pdf.url !== item.url) return;
            job.name = pdf.name;
            job.source = { ...item, fingerprint: pdf.fingerprint };
            if (pdf.fileSize === undefined) {
              job.status = 'failed';
              job.message = pdf.error ?? message('tabPdfLoading');
              store.put(job);
              return;
            }
            const bodyKey = capturedFileKey(pdf);
            const body = tx.objectStore('sourceFiles').getKey(bodyKey);
            body.onsuccess = () => {
              if (body.result !== undefined)
                tx.objectStore('stagedCaptures').put({ bodyKey }, job.id);
              else {
                job.status = 'failed';
                job.message = message('cacheUnavailable');
              }
              store.put(job);
            };
          };
        }
      });
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(busy ? new UserError(message('waitForTransfer')) : tx.error);
    tx.onerror = () => reject(tx.error);
  });
  notifyChange('jobs');
}
