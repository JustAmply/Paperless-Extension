import { expect, test } from '@playwright/test';
import path from 'node:path';

test.use({ channel: 'chromium' });
// Reuse the worker's browser while each schema fixture gets a fresh context.
test.describe.configure({ mode: 'default' });

test.beforeEach(async ({ page }) => {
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
});

for (const version of [2, 3, 4, 5]) {
  test(`migrates version ${version} captures and stages the original bytes`, async ({
    page,
  }) => {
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
          const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
          const staged = db.createObjectStore('files');
          const sources = db.createObjectStore(
            'sources',
            version === 2 ? { keyPath: 'tabId' } : undefined,
          );
          if (version >= 3) sources.createIndex('tabId', 'tabId');
          if (version >= 5) sources.createIndex('viewerUrl', 'viewerUrl');
          const record = {
            ...source,
            name: 'Original.pdf',
            createdAt: 1,
          };
          const file = new Blob([original]);
          if (version >= 4) {
            sources.createIndex('fileSize', 'fileSize');
            db.createObjectStore('sourceFiles').put(file, key);
            sources.put({ ...record, fileSize: file.size }, key);
          } else {
            sources.put({ ...record, file }, version === 2 ? undefined : key);
          }
          if (version === 5) {
            jobs.put({
              id: 'legacy',
              name: 'Staged.pdf',
              status: 'queued',
              message: '',
              createdAt: 0,
              source,
            });
            staged.put(new Blob(['%PDF-1.6\nAlready staged']), 'legacy');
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
      const { capturedSources, deleteCaptures, getCapturedFile } =
        (await import(
          `${location.origin}/data/sources.js`
        )) as typeof import('../../src/data/sources.js');
      const { enqueue, finishJob, getFile, getJobs } = (await import(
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
      const [legacy] = await getJobs();
      const retained = legacy
        ? await (await getFile(legacy.id))?.text()
        : undefined;
      if (legacy) await finishJob({ ...legacy, status: 'accepted' });
      await enqueue(capture, 'https://paperless.invalid/');
      const [job] = await getJobs();
      if (!job) throw new Error('Missing staged job');
      await deleteCaptures(await capturedSources(source.tabId));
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
        retained,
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
      retained: version === 5 ? '%PDF-1.6\nAlready staged' : undefined,
    });
  });
}

test('staged captures retain their exact bytes until the last owner releases them', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { capturePdf, capturedSources, deleteCaptures, getCapturedFile } =
      (await import(
        `${location.origin}/data/sources.js`
      )) as typeof import('../../src/data/sources.js');
    const { enqueue, enqueueWindow, finishJob, getFile, getJobs } =
      (await import(
        `${location.origin}/data/jobs.js`
      )) as typeof import('../../src/data/jobs.js');
    const { openDatabase } = (await import(
      `${location.origin}/data/database.js`
    )) as typeof import('../../src/data/database.js');
    const db = await openDatabase();
    function count(store: string): Promise<number> {
      return new Promise((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    const source = {
      tabId: 7,
      documentId: 'original',
      url: 'https://fixture.invalid/original.pdf',
      fingerprint: 'old',
      name: 'Original.pdf',
      createdAt: 1,
    };
    const server = 'https://paperless.invalid/';
    await capturePdf({ ...source, file: new Blob(['%PDF-1.7\nOld']) });
    await enqueueWindow([source, source], server);
    const copied = await count('files');
    const references = await count('stagedCaptures');
    const [first, second] = await getJobs();
    if (!first || !second) throw new Error('Missing staged jobs');
    await capturePdf({
      ...source,
      fingerprint: 'new',
      file: new Blob(['%PDF-1.7\nNew']),
    });
    const beforeFirst = await (await getFile(first.id))?.text();
    await finishJob({ ...first, status: 'accepted' });
    const beforeLast = await (await getFile(second.id))?.text();
    const both = await count('sourceFiles');
    await finishJob({ ...second, status: 'accepted' });
    const afterLast = await count('sourceFiles');
    const [capture] = await capturedSources(source.tabId);
    if (!capture) throw new Error('Missing new capture');
    await enqueue(capture, server);
    const [newJob] = await getJobs();
    if (!newJob) throw new Error('Missing new job');
    await finishJob({ ...newJob, status: 'accepted' });
    const saved = await (await getCapturedFile(capture))?.file.text();
    await deleteCaptures(await capturedSources(source.tabId));
    return {
      copied,
      references,
      beforeFirst,
      beforeLast,
      both,
      afterLast,
      saved,
      remaining: await count('sourceFiles'),
      remainingReferences: await count('stagedCaptures'),
    };
  });
  expect(result).toEqual({
    copied: 0,
    references: 2,
    beforeFirst: '%PDF-1.7\nOld',
    beforeLast: '%PDF-1.7\nOld',
    both: 2,
    afterLast: 1,
    saved: '%PDF-1.7\nNew',
    remaining: 0,
    remainingReferences: 0,
  });
});

test('a valid local batch can stage more than ten PDFs in selection order', async ({
  page,
}) => {
  const names = Array.from(
    { length: 11 },
    (_, index) => `Local ${index + 1}.pdf`,
  );
  const jobs = await page.evaluate(async (names) => {
    const { enqueue, getJobs } = (await import(
      `${location.origin}/data/jobs.js`
    )) as typeof import('../../src/data/jobs.js');
    const files = names.map(
      (name) => new File(['%PDF-1.7\n'], name, { type: 'application/pdf' }),
    );
    await enqueue(files, 'https://paperless.invalid/');
    return (await getJobs()).map(({ name, status }) => ({ name, status }));
  }, names);
  expect(jobs).toEqual(names.map((name) => ({ name, status: 'queued' })));
});
