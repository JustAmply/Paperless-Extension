import type { CapturedPdf } from './sources.js';

let database: Promise<IDBDatabase> | undefined;

export function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('paperless-upload', 6);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      const tx = request.transaction!;
      if (event.oldVersion < 1) {
        db.createObjectStore('jobs', { keyPath: 'id' });
        db.createObjectStore('files');
      }
      db.createObjectStore('stagedCaptures').createIndex('bodyKey', 'bodyKey');
      // Version 2 used an inline tabId key. Keep those numeric keys in the
      // replacement store, which also accepts document IDs.
      const legacy =
        event.oldVersion === 2 ? tx.objectStore('sources') : undefined;
      if (legacy) legacy.name = 'legacySources';
      const store =
        event.oldVersion < 3
          ? db.createObjectStore('sources')
          : tx.objectStore('sources');
      if (event.oldVersion < 3) store.createIndex('tabId', 'tabId');
      if (event.oldVersion < 5) store.createIndex('viewerUrl', 'viewerUrl');
      if (event.oldVersion >= 4) return;
      store.createIndex('fileSize', 'fileSize');
      const files = db.createObjectStore('sourceFiles');
      if (event.oldVersion < 2) return;
      const migration = (legacy ?? store).openCursor();
      migration.onsuccess = () => {
        const cursor = migration.result;
        if (!cursor) {
          if (legacy) db.deleteObjectStore(legacy.name);
          return;
        }
        const { file, ...metadata } = cursor.value as CapturedPdf;
        const record = file ? { ...metadata, fileSize: file.size } : metadata;
        if (file) files.put(file, cursor.primaryKey);
        if (legacy) store.put(record, cursor.primaryKey);
        else if (file) cursor.update(record);
        cursor.continue();
      };
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}
