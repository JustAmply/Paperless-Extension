# Paperless Upload

MV3 extension for PDF upload to the user's Paperless-ngx server. Use strict TypeScript, native ES modules and browser APIs. Keep runtime code packaged and dependency-free.

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for upload, permissions, or lifecycle changes.
- Store PDF blobs temporarily in IndexedDB. Chrome JSON messages carry control data only.
- Store the Paperless token only in `chrome.storage.local` and restrict access to trusted extension contexts. Keep it out of job records, source requests, logs, screenshots and tests. Use fake credentials for tests.
- Send each upload POST only once automatically. The server may have accepted it even if the response is ambiguous. UI copy and tests must distinguish acceptance for processing from completed import or archival.
- Update every supported Chrome message catalog under `_locales/` together. English is the fallback and the language for source, documentation and identifiers.
- Regenerate `dist/` from source with `npm run build` and keep it untracked. Run `npm run check` before handoff. After dependency changes, run `npm ci` and `npx playwright install chromium`.
- Keep package and manifest versions in sync. Use `npm run package` for a loadable ZIP. Preserve upstream logo attribution and GPL license files.
