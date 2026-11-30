import type { CaptureRecord } from './sources.js';

type CaptureKey = string | number;
export type SourceFileKey = CaptureKey | [CaptureKey, string];
export type StagedCapture = { bodyKey: SourceFileKey };

export function capturedFileKey(record: CaptureRecord): SourceFileKey {
  return record.bodyKey ?? record.documentId ?? record.tabId;
}

export function releaseCapturedFile(
  tx: IDBTransaction,
  bodyKey: SourceFileKey,
): void {
  // Both owners are checked in the transaction removing a reference.
  const staged = tx
    .objectStore('stagedCaptures')
    .index('bodyKey')
    .getKey(bodyKey);
  staged.onsuccess = () => {
    if (staged.result !== undefined) return;
    const capture = tx
      .objectStore('sources')
      .get(Array.isArray(bodyKey) ? bodyKey[0] : bodyKey);
    capture.onsuccess = () => {
      const current = capture.result as CaptureRecord | undefined;
      if (
        current?.fileSize !== undefined &&
        indexedDB.cmp(capturedFileKey(current), bodyKey) === 0
      )
        return;
      tx.objectStore('sourceFiles').delete(bodyKey);
    };
  };
}
