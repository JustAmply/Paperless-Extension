import { cp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const [manifest, pkg, lock] = await Promise.all(
  ['manifest.json', 'package.json', 'package-lock.json'].map(async (name) =>
    JSON.parse(await readFile(path.join(root, name), 'utf8')),
  ),
);
if (
  manifest.version !== pkg.version ||
  lock.version !== pkg.version ||
  lock.packages?.['']?.version !== pkg.version
) {
  throw new Error('Manifest, package and lockfile versions must match.');
}
for (const field of [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
]) {
  if (Object.keys(pkg[field] ?? {}).length)
    throw new Error(`The extension cannot declare runtime ${field}.`);
}

const staging = path.join(root, '.build');
await rm(staging, { recursive: true, force: true });
const result = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules/typescript/bin/tsc'), '--outDir', '.build'],
  { cwd: root, stdio: 'inherit' },
);
if (result.status !== 0) process.exit(result.status ?? 1);

await cp(path.join(root, '_locales'), path.join(staging, '_locales'), {
  recursive: true,
});
for (const name of ['manifest.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  await cp(path.join(root, name), path.join(staging, name));
}
for (const name of await readdir(path.join(root, 'src'))) {
  if (/\.(html|css)$/.test(name))
    await cp(path.join(root, 'src', name), path.join(staging, name));
}
await cp(path.join(root, 'assets'), path.join(staging, 'assets'), {
  recursive: true,
  filter: (source) => path.basename(source) !== 'icon-source.png',
});
const entryPoints = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.mime_types_handler).map(
    ({ handler_url }) => handler_url,
  ),
  'offscreen.html',
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  'assets/PAPERLESS-LICENSE',
  'assets/paperless.svg',
];
for (const file of new Set(entryPoints))
  await readFile(path.join(staging, file));

// Keep the previous build until the staged extension passes every check.
const dist = path.join(root, 'dist');
await rm(dist, { recursive: true, force: true });
await rename(staging, dist);
console.log(`Built Paperless Upload ${manifest.version} in dist/`);
