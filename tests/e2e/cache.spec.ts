import { expect, test } from '@playwright/test';
import path from 'node:path';

test.use({ channel: 'chromium' });

for (const version of [2, 3, 4]) {
  test(`migrates version ${version} captures and stages the original bytes`, async ({
    page,
  }) => {
    await page.route('http://localhost/**', (route) => {
      const { pathname } = new URL(route.request().url());
      return pathname === '/'
        ? route.fulfill({
            contentType: 'text/html',
            body: '<title>Cache</title>',
          })
        : route.fulfill({
            contentType: 'text/javascript',
            path: path.resolve('dist', `.${pathname}`),
          });
    });
    await page.goto('http://localhost/');
    const result = await page.evaluate(async (version) => {
      const source = {
        tabId: 7,
        url: 'https://fixture.invalid/original.pdf',
        fingerprint: 'original',
        ...(version >= 3 ? { documentId: 'original-document' } : {}),
      };
      const key = source.documentId ?? source.tabId;
      const original = '%PDF-1.7\nOriginal bytes';
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('paperless-upload', version);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('jobs', { keyPath: 'id' });
          db.createObjectStore('files');
          const sources = db.createObjectStore(
            'sources',
            version === 2 ? { keyPath: 'tabId' } : undefined,
          );
          if (version >= 3) sources.createIndex('tabId', 'tabId');
          const record = {
            ...source,
            name: 'Original.pdf',
            createdAt: 1,
          };
          const file = new Blob([original]);
          if (version === 4) {
            sources.createIndex('fileSize', 'fileSize');
            db.createObjectStore('sourceFiles').put(file, key);
            sources.put({ ...record, fileSize: file.size }, key);
          } else {
            sources.put({ ...record, file }, version === 2 ? undefined : key);
          }
          if (version >= 3) {
            sources.put({ ...record, tabId: 8, documentId: 'other' }, 'other');
            sources.put(
              {
                ...record,
                tabId: 9,
                documentId: 'shared',
                viewerUrl:
                  'filesystem:chrome-extension://fixture/persistent/shared.pdf',
              },
              'shared',
            );
          }
        };
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
        request.onerror = () => reject(request.error);
      });
      const { capturedSources, clearCapturedPdf, getCapturedFile } =
        (await import(
          `${location.origin}/data/sources.js`
        )) as typeof import('../../src/data/sources.js');
      const { enqueue, getFile, getJobs } = (await import(
        `${location.origin}/data/jobs.js`
      )) as typeof import('../../src/data/jobs.js');
      const [capture] = await capturedSources(source.tabId);
      if (!capture) throw new Error('Missing migrated capture');
      const scoped = await capturedSources(source.tabId, {
        includeShared: true,
      });
      const shared = await capturedSources(9, { includeShared: true });
      const saved = await getCapturedFile(capture);
      const stale = await getCapturedFile({ ...capture, fingerprint: 'stale' });
      await enqueue(capture, 'https://paperless.invalid/');
      const [job] = await getJobs();
      if (!job) throw new Error('Missing staged job');
      await clearCapturedPdf(source.tabId);
      return {
        source: capture,
        saved: await saved?.file.text(),
        stale: stale !== undefined,
        staged: await (await getFile(job.id))?.text(),
        name: job.name,
        status: job.status,
        cleared: (await capturedSources(source.tabId)).length,
        scoped: scoped.map(({ tabId }) => tabId),
        shared: shared.map(({ tabId }) => tabId),
      };
    }, version);
    expect(result).toEqual({
      source: {
        tabId: 7,
        url: 'https://fixture.invalid/original.pdf',
        fingerprint: 'original',
        availability: 'ready',
        ...(version >= 3 ? { documentId: 'original-document' } : {}),
      },
      saved: '%PDF-1.7\nOriginal bytes',
      stale: false,
      staged: '%PDF-1.7\nOriginal bytes',
      name: 'Original.pdf',
      status: 'queued',
      cleared: 0,
      scoped: version >= 3 ? [7, 9] : [7],
      shared: version >= 3 ? [9] : [],
    });
  });
}
