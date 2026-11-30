import { message, type LocalizedMessage } from '../shared/i18n.js';
import { UserError, type Source, type SourceInfo } from '../shared/model.js';
import {
  deleteLocalPdf,
  localPdfUrl,
  writeLocalPdf,
} from '../browser/local-pdf.js';
import { openDatabase } from './database.js';
import { notifyChange } from './changes.js';
import {
  capturedFileKey,
  releaseCapturedFile,
  type SourceFileKey,
} from './captured-files.js';

const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_CACHE_FILES = 25;

export interface CaptureRecord extends Source {
  viewerUrl?: string;
  embedded?: boolean;
  fingerprint: string;
  name: string;
  createdAt: number;
  fileSize?: number;
  bodyKey?: SourceFileKey;
  error?: LocalizedMessage | string;
}

export type CapturedPdf = Omit<CaptureRecord, 'fileSize' | 'bodyKey'> & {
  file?: Blob;
};

export function captureKey(source: Source): string | number {
  return source.documentId ?? source.tabId;
}

function matchesCapturedFile(
  pdf: CaptureRecord | undefined,
  source: SourceInfo,
): pdf is CaptureRecord {
  // A standalone tab can share the original viewer's document ID.
  return (
    pdf?.fileSize !== undefined &&
    captureKey(pdf) === captureKey(source) &&
    pdf.url === source.url &&
    pdf.fingerprint === source.fingerprint
  );
}

export async function getCapturedFile(
  source: SourceInfo,
): Promise<{ file: Blob; name: string } | undefined> {
  const capture = await readCapture(source);
  return capture && { file: capture.file, name: capture.record.name };
}

export async function prepareEmbeddedPdfTab(
  source: SourceInfo,
): Promise<string> {
  const id = source.documentId;
  if (!id || !source.embedded) throw new UserError(message('tabPdfChanged'));
  return navigator.locks.request(`paperless-pdf-${id}`, async () => {
    const capture = await readCapture(source);
    if (!capture?.record.embedded)
      throw new UserError(message('tabPdfChanged'));
    const { record: pdf, file } = capture;
    const url = localPdfUrl(id, pdf.name);
    if (pdf.viewerUrl === url) return url;
    try {
      await writeLocalPdf(id, pdf.name, file);
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('sources', 'readwrite');
        const store = tx.objectStore('sources');
        const read = store.get(id);
        let linked = false;
        read.onsuccess = () => {
          const current = read.result as CaptureRecord | undefined;
          if (matchesCapturedFile(current, source) && current.embedded) {
            store.put({ ...current, viewerUrl: url }, id);
            linked = true;
          }
        };
        tx.oncomplete = () =>
          linked ? resolve() : reject(new UserError(message('tabPdfChanged')));
        tx.onabort = () => reject(tx.error);
      });
    } catch (error) {
      await deleteLocalPdf(id);
      throw error;
    }
    return url;
  });
}

async function readCapture(
  source: SourceInfo,
): Promise<{ record: CaptureRecord; file: Blob } | undefined> {
  const db = await openDatabase();
  const key = captureKey(source);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['sources', 'sourceFiles']);
    const request = tx.objectStore('sources').get(key);
    request.onsuccess = () => {
      const record = request.result as CaptureRecord | undefined;
      if (!matchesCapturedFile(record, source)) {
        resolve(undefined);
        return;
      }
      const body = tx.objectStore('sourceFiles').get(capturedFileKey(record));
      body.onsuccess = () => {
        const file = body.result as Blob | undefined;
        resolve(file && { record, file });
      };
    };
    tx.onabort = () => reject(tx.error);
  });
}

const unavailable = message('cacheUnavailable');

export function capturePdf(pdf: CapturedPdf): Promise<boolean> {
  return writeCapture(pdf);
}

export function finishPdfCapture(
  pdf: CapturedPdf,
  loadingFingerprint: string,
): Promise<boolean> {
  return writeCapture(pdf, loadingFingerprint);
}

async function writeCapture(
  pdf: CapturedPdf,
  loadingFingerprint?: string,
): Promise<boolean> {
  const db = await openDatabase();
  const { file, ...metadata } = pdf;
  const key = captureKey(pdf);
  const record: CaptureRecord = file
    ? { ...metadata, fileSize: file.size, bodyKey: [key, crypto.randomUUID()] }
    : metadata;
  return new Promise<boolean>((resolve, reject) => {
    let written = false;
    const tx = db.transaction(
      ['sources', 'sourceFiles', 'stagedCaptures'],
      'readwrite',
    );
    const store = tx.objectStore('sources');
    const files = tx.objectStore('sourceFiles');
    const write = (current: CaptureRecord | undefined) => {
      store.put(record, key);
      if (current?.fileSize !== undefined)
        releaseCapturedFile(tx, capturedFileKey(current));
      written = true;
    };
    const storeCapture = (current: CaptureRecord | undefined) => {
      if (!file) {
        write(current);
        return;
      }
      // Only ready captures have a size. Loading and error records never
      // need to be read when making room for a new body.
      const ready = store.index('fileSize').getAll();
      ready.onsuccess = () => {
        const previous = (
          ready.result as (CaptureRecord & { fileSize: number })[]
        ).filter((item) => captureKey(item) !== key);
        let bytes = previous.reduce(
          (sum, item) => sum + item.fileSize,
          file.size,
        );
        let count = previous.length + 1;
        if (bytes > MAX_CACHE_BYTES || count > MAX_CACHE_FILES) {
          previous.sort(
            (a, b) =>
              a.createdAt - b.createdAt ||
              indexedDB.cmp(captureKey(a), captureKey(b)),
          );
          for (const item of previous) {
            if (bytes <= MAX_CACHE_BYTES && count <= MAX_CACHE_FILES) break;
            bytes -= item.fileSize;
            count--;
            const { fileSize: _size, bodyKey: _key, ...metadata } = item;
            store.put({ ...metadata, error: unavailable }, captureKey(item));
            releaseCapturedFile(tx, capturedFileKey(item));
          }
        }
        files.put(file, capturedFileKey(record));
        write(current);
      };
    };
    // The first write from a new viewer supersedes its version 2 tab entry.
    if (pdf.documentId && loadingFingerprint === undefined)
      removeCapture(tx, pdf.tabId);
    const existing = store.get(key);
    existing.onsuccess = () => {
      const current = existing.result as CaptureRecord | undefined;
      // Navigation or a newer capture may have invalidated the loading record.
      if (
        loadingFingerprint === undefined ||
        (current?.fingerprint === loadingFingerprint &&
          current.fileSize === undefined &&
          !current.error)
      )
        storeCapture(current);
    };
    tx.oncomplete = () => {
      resolve(written);
      if (written) notifyChange('sources');
    };
    tx.onabort = () => reject(tx.error);
  });
}

export async function clearCapturedPdf(tabId?: number): Promise<void> {
  await deleteCaptures(await capturedSources(tabId));
}

export async function capturedSources(
  tabId?: number,
  { includeShared = false } = {},
): Promise<SourceInfo[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('sources');
    const store = tx.objectStore('sources');
    const scoped =
      tabId === undefined ? store.getAll() : store.index('tabId').getAll(tabId);
    const shared =
      tabId !== undefined && includeShared
        ? store.index('viewerUrl').getAll()
        : undefined;
    tx.oncomplete = () => {
      let records = scoped.result as CaptureRecord[];
      if (shared)
        records = records.concat(
          (shared.result as CaptureRecord[]).filter(
            (item) => item.tabId !== tabId && item.viewerUrl,
          ),
        );
      resolve(
        records.map(
          ({
            tabId,
            url,
            fingerprint,
            fileSize,
            error,
            embedded,
            documentId,
            viewerUrl,
          }) => ({
            tabId,
            url,
            fingerprint,
            ...(documentId ? { documentId } : {}),
            ...(viewerUrl ? { viewerUrl } : {}),
            ...(embedded ? { embedded } : {}),
            availability:
              fileSize !== undefined
                ? 'ready'
                : error
                  ? 'unavailable'
                  : 'loading',
            ...(error ? { error } : {}),
          }),
        ),
      );
    };
    tx.onabort = () => reject(tx.error);
  });
}

function removeCapture(tx: IDBTransaction, key: string | number): void {
  const store = tx.objectStore('sources');
  const read = store.get(key);
  store.delete(key);
  read.onsuccess = () => {
    const previous = read.result as CaptureRecord | undefined;
    if (previous?.fileSize !== undefined)
      releaseCapturedFile(tx, capturedFileKey(previous));
  };
}

export async function deleteCaptures(sources: SourceInfo[]): Promise<void> {
  if (!sources.length) return;
  // Remove viewer files before their metadata so an interrupted cleanup can
  // be resumed on the next sweep.
  await Promise.all(
    sources.map((source) =>
      source.viewerUrl && source.documentId
        ? deleteLocalPdf(source.documentId)
        : undefined,
    ),
  );
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(
      ['sources', 'sourceFiles', 'stagedCaptures'],
      'readwrite',
    );
    for (const source of sources) removeCapture(tx, captureKey(source));
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  notifyChange('sources');
}
