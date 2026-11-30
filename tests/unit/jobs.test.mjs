import assert from 'node:assert/strict';
import test from 'node:test';
import { enqueue } from '../../dist/data/jobs.js';

test('manual selection rejects the total byte limit before reading any PDF', async (t) => {
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const file = new File(['%PDF-1.7', ...Array(48).fill(chunk)], 'Large.pdf');
  const read = t.mock.method(file, 'slice');

  // Eleven files are allowed by count and each is below 50 MiB.
  await assert.rejects(
    enqueue(Array(11).fill(file), 'https://fixture.invalid/'),
    { userMessage: { key: 'batchLimit', substitutions: ['512'] } },
  );
  assert.equal(read.mock.callCount(), 0);
});

test('parallel header checks report the first invalid file in selection order', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => {
    globalThis.chrome = previous;
  });
  globalThis.chrome = {
    i18n: {
      getMessage: (key, substitutions) => [key, ...substitutions].join('/'),
    },
  };
  const first = new File(['invalid'], 'First.pdf');
  const second = new File(['invalid'], 'Second.pdf');
  const slice = first.slice(0, 1024);
  const bytes = await slice.arrayBuffer();
  const { promise: wait, resolve: release } = Promise.withResolvers();
  t.mock.method(first, 'slice', () => slice);
  t.mock.method(slice, 'arrayBuffer', async () => {
    await wait;
    return bytes;
  });
  const laterRead = t.mock.method(second, 'slice');
  const rejected = assert.rejects(
    enqueue([first, second], 'https://fixture.invalid/'),
    {
      userMessage: 'invalidFileDetail/First.pdf/invalidPdf',
    },
  );
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(laterRead.mock.callCount(), 1);
  } finally {
    release();
  }
  await rejected;
});
