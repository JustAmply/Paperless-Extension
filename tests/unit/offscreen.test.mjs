import assert from 'node:assert/strict';
import test from 'node:test';
import { UserError } from '../../dist/shared/model.js';
import { hasImportWork } from '../../dist/shared/job-state.js';
import { createUploadRunner } from '../../dist/upload-runner.js';

const destination = 'https://fixture.invalid/';

function fixture({
  outcome = 'accepted',
  failNotification = false,
  beforeImport = async () => {},
  downloadPdf = async () => undefined,
} = {}) {
  const jobs = new Map();
  const files = new Set();
  const uploads = [];
  const downloads = [];
  let importRequests = 0;
  let queueReads = 0;
  let badgeUpdates = 0;
  let serverUrl = destination;
  let failedWrites = 0;
  let holdRead;
  function queue(id) {
    jobs.set(id, {
      id,
      name: id + '.pdf',
      status: 'queued',
      message: '',
      createdAt: 0,
      serverUrl: destination,
    });
    files.add(id);
  }
  queue('first');
  const runner = createUploadRunner({
    getJobs: async () => {
      queueReads++;
      const snapshot = [...jobs.values()].map((job) => structuredClone(job));
      if (holdRead) {
        const { wait, entered } = holdRead;
        holdRead = undefined;
        entered();
        await wait;
      }
      return snapshot;
    },
    getFile: async (id) => (files.has(id) ? new Blob(['%PDF-1.7']) : undefined),
    putJob: async (job) => {
      jobs.set(job.id, job);
    },
    finishJob: async (job) => {
      if (failedWrites > 0) {
        failedWrites--;
        throw new Error('Write failed');
      }
      jobs.set(job.id, job);
      files.delete(job.id);
    },
    getSettings: async () => ({ url: serverUrl, token: 'fixture' }),
    validatePdf: async () => {},
    uploadPdf: async (settings, _file, name) => {
      uploads.push({ url: settings.url, name });
      if (outcome instanceof Error) throw outcome;
      return outcome === 'accepted'
        ? { status: outcome, taskId: 'fixture-task' }
        : { status: outcome };
    },
    downloadPdf: async (url) => {
      downloads.push(url);
      return downloadPdf(url);
    },
    changed: async () => {
      badgeUpdates++;
      if (
        failNotification &&
        [...jobs.values()].some((job) => job.status === outcome)
      )
        throw new Error('Notification failed');
    },
    checkImport: async () => {
      importRequests++;
      await beforeImport();
      return { status: 'success', message: 'Imported', documentId: 42 };
    },
    updateImportResult: async (job, result) => {
      const updated = {
        ...jobs.get(job.id),
        importTask: { ...job.importTask, result, checkedAt: Date.now() },
      };
      jobs.set(job.id, updated);
      return updated;
    },
  });
  return {
    run: runner.run,
    jobs,
    files,
    uploads,
    downloads,
    queue,
    setServer(url) {
      serverUrl = url;
    },
    failWrites(count) {
      failedWrites = count;
    },
    importRequests: () => importRequests,
    queueReads: () => queueReads,
    badgeUpdates: () => badgeUpdates,
    holdQueueRead() {
      const { promise: wait, resolve: release } = Promise.withResolvers();
      const { promise: reached, resolve: entered } = Promise.withResolvers();
      holdRead = { wait, entered };
      return { reached, release };
    },
  };
}

for (const outcome of ['accepted', 'uncertain']) {
  test(`a badge failure after ${outcome} cannot stop the remaining batch`, async () => {
    const f = fixture({ outcome, failNotification: true });
    f.queue('second');
    await f.run();
    assert.deepEqual(
      [...f.jobs.values()].map((job) => job.status),
      [outcome, outcome],
    );
    assert.deepEqual(
      f.uploads.map((upload) => upload.name),
      ['first.pdf', 'second.pdf'],
    );
    assert.equal(f.files.size, 0);
  });

  test(`a batch of ${outcome} uploads keeps full queue reads and badge updates bounded`, async () => {
    const names = [
      'first',
      ...Array.from({ length: 299 }, (_, i) => `job-${i}`),
    ];
    const f = fixture({ outcome });
    for (const name of names.slice(1)) f.queue(name);
    await f.run();
    assert.deepEqual(
      f.uploads.map((upload) => upload.name),
      names.map((name) => `${name}.pdf`),
    );
    assert.equal(f.importRequests(), outcome === 'accepted' ? names.length : 0);
    assert.ok(f.queueReads() <= 4, `${f.queueReads()} reads`);
    assert.ok(f.badgeUpdates() <= 2, `${f.badgeUpdates()} badge updates`);
    assert.equal(f.files.size, 0);
  });
}

test('a failed terminal write is retried without repeating the POST', async () => {
  const f = fixture();
  f.failWrites(1);
  await f.run();
  assert.equal(f.jobs.get('first').status, 'accepted');
  assert.equal(f.uploads.length, 1);
  assert.equal(f.files.size, 0);
});

test('the same runner recovers a failed terminal transaction on its next run', async () => {
  const f = fixture();
  f.failWrites(2);
  await assert.rejects(f.run(), /Write failed/);
  assert.equal(f.jobs.get('first').status, 'uploading');
  assert.equal(f.files.has('first'), true);
  await f.run();
  assert.equal(f.jobs.get('first').status, 'uncertain');
  assert.equal(f.files.size, 0);
  assert.equal(f.uploads.length, 1);
});

test('a start signal arriving during an empty queue read is not lost', async () => {
  const f = fixture();
  f.jobs.clear();
  const { reached, release } = f.holdQueueRead();
  const running = f.run();
  await reached;
  f.queue('second');
  const next = f.run();
  release();
  await Promise.all([running, next]);
  assert.deepEqual(
    f.uploads.map((upload) => upload.name),
    ['second.pdf'],
  );
  assert.equal(f.jobs.get('second').status, 'accepted');
});

test('an explicit API rejection remains a failed upload with its explanation', async () => {
  const f = fixture({ outcome: new UserError({ key: 'apiDenied' }) });
  await f.run();
  assert.equal(f.jobs.get('first').status, 'failed');
  assert.deepEqual(f.jobs.get('first').message, { key: 'apiDenied' });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.files.size, 0);
});

test('queued files cannot be sent to a different Paperless server', async () => {
  const f = fixture();
  f.setServer('https://other-fixture.invalid/');
  await f.run();
  assert.equal(f.uploads.length, 0);
  assert.equal(f.jobs.get('first').status, 'failed');
  assert.deepEqual(f.jobs.get('first').message, { key: 'destinationChanged' });
});

test('a missing staged capture fails without retrieving its source URL', async () => {
  const f = fixture();
  f.jobs.get('first').source = {
    url: 'https://fixture.invalid/one-use.pdf',
    tabId: 7,
    fingerprint: 'captured',
  };
  f.files.delete('first');
  await f.run();
  assert.equal(f.downloads.length, 0);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.jobs.get('first').status, 'failed');
  assert.deepEqual(f.jobs.get('first').message, { key: 'cacheUnavailable' });
});

test('prepares at most three sources and sends their POSTs in selection order', async () => {
  const names = ['first', 'second', 'third', 'fourth'];
  const urls = names.map((name) => `https://source.invalid/${name}.pdf`);
  const gates = urls.map(() => Promise.withResolvers());
  const f = fixture({
    outcome: 'uncertain',
    downloadPdf: (url) => gates[urls.indexOf(url)].promise,
  });
  for (const [index, name] of names.entries()) {
    f.queue(name);
    f.files.delete(name);
    f.jobs.get(name).source = { url: urls[index], tabId: index };
  }
  const ready = (index) =>
    gates[index].resolve({
      file: new Blob(['%PDF-1.7']),
      name: `${names[index]}.pdf`,
    });
  const running = f.run();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.downloads, urls.slice(0, 3));
    assert.deepEqual(
      [...f.jobs.values()].map(({ status }) => status),
      ['downloading', 'downloading', 'downloading', 'queued'],
    );
    ready(2);
    ready(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.uploads.length, 0);
    assert.equal(f.downloads.length, 3);
  } finally {
    for (const index of [0, 1, 2, 3]) ready(index);
    await running;
  }
  assert.deepEqual(f.downloads, urls);
  assert.deepEqual(
    f.uploads.map(({ name }) => name),
    names.map((name) => `${name}.pdf`),
  );
});

test('a source prepared for the old destination is never uploaded after settings change', async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ downloadPdf: () => gate.promise });
  f.files.delete('first');
  f.jobs.get('first').source = {
    url: 'https://source.invalid/one-use.pdf',
    tabId: 7,
  };
  const running = f.run();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.downloads.length, 1);
    f.setServer('https://replacement.invalid/');
  } finally {
    gate.resolve({ file: new Blob(['%PDF-1.7']), name: 'Source.pdf' });
    await running;
  }
  assert.equal(f.uploads.length, 0);
  assert.deepEqual(f.jobs.get('first').message, { key: 'destinationChanged' });
});

test('the runner automatically confirms an accepted upload', async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.uploads.length, 1);
  assert.equal(f.importRequests(), 1);
  assert.equal(f.jobs.get('first').importTask.result.status, 'success');
  assert.equal(f.jobs.get('first').status, 'accepted');
});

test('import checks fill a bounded number of slots without blocking the uploads', async () => {
  const { promise: wait, resolve: release } = Promise.withResolvers();
  const f = fixture({ beforeImport: () => wait });
  for (let index = 1; index < 12; index++) f.queue(String(index));
  const running = f.run();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.uploads.length, 12);
    assert.equal(f.importRequests(), 4);
  } finally {
    release();
    await running;
  }
  assert.equal(f.importRequests(), 12);
  assert.ok(
    [...f.jobs.values()].every(
      (job) => job.importTask.result.status === 'success',
    ),
  );
});

test('a queue snapshot in flight cannot reschedule a check that has just completed', async () => {
  const check = Promise.withResolvers();
  const f = fixture({ beforeImport: () => check.promise });
  const job = f.jobs.get('first');
  job.status = 'accepted';
  job.importTask = {
    taskId: 'old',
    serverUrl: destination,
    startedAt: Date.now(),
  };
  const running = f.run();
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await tick();
  const read = f.holdQueueRead();
  const resumed = f.run();
  try {
    await read.reached;
    check.resolve();
    await tick();
    assert.equal(f.jobs.get('first').importTask.result.status, 'success');
  } finally {
    check.resolve();
    read.release();
    await Promise.all([running, resumed]);
  }
  assert.equal(f.importRequests(), 1);
});

test('expired automatic checks terminate without a GET or duplicate POST', async () => {
  const f = fixture();
  const job = f.jobs.get('first');
  job.status = 'accepted';
  job.importTask = {
    serverUrl: destination,
    taskId: 'old',
    startedAt: 0,
    checkedAt: 1,
    result: { status: 'pending', message: 'Processing' },
  };
  await f.run();
  assert.equal(f.uploads.length, 0);
  assert.equal(f.importRequests(), 0);
  assert.equal(f.jobs.get('first').importTask.result.status, 'unavailable');
  assert.equal(hasImportWork(f.jobs.get('first')), false);
});

test('automatic checks never use a changed server to look up an older upload', async () => {
  const f = fixture();
  const job = f.jobs.get('first');
  job.status = 'accepted';
  job.importTask = {
    serverUrl: destination,
    taskId: 'old',
    startedAt: Date.now(),
  };
  f.setServer('https://other-fixture.invalid/');
  await f.run();
  assert.equal(f.uploads.length, 0);
  assert.equal(f.importRequests(), 0);
  assert.equal(f.jobs.get('first').importTask.result.status, 'unavailable');
  assert.equal(hasImportWork(f.jobs.get('first')), false);
});
