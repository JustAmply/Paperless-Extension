import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const dist = new URL('../../dist/', import.meta.url);

test('the packaged extension runs local code and blocks embedded frames and objects', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('manifest.json', dist), 'utf8'),
  );
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');
  const directives = Object.fromEntries(
    manifest.content_security_policy.extension_pages
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]) => [name, sources]),
  );
  assert.deepEqual(directives['script-src'], ["'self'"]);
  assert.deepEqual(directives['style-src'], ["'self'"]);
  assert.deepEqual(directives['frame-src'], ["'none'"]);
  assert.deepEqual(directives['object-src'], ["'none'"]);
});
