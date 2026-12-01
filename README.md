# Paperless Upload

A small, unofficial Chrome extension that sends PDFs directly to your own Paperless-ngx server. Configure your server address and API token once in the popup. While a PDF is open, click the pinned extension icon and then **Upload current PDF** to send it. Opening the popup or saving settings never starts a new upload. The same popup accepts PDF files through drag and drop or the file picker, and can send all PDF tabs in the current window.

There are no document-management features, tracking services, accounts, or runtime dependencies.

The extension follows Chrome’s display language. It supports German, English, French, Spanish, Italian, Dutch, Polish, Brazilian Portuguese, Swedish, and Japanese. English is the fallback for other languages.

The current-tab upload button appears only when the active tab is recognized as a PDF. Opening the popup does not fetch the source. If a captured PDF is still loading or is unavailable, the popup explains why the button is disabled.

## Install the local build

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select this project's **`dist`** folder.
3. Pin **Paperless Upload** to the toolbar.
4. Open the popup, enter your Paperless base address and API token, and choose **Connect**. Allow Chrome's one-time access request for HTTP and HTTPS websites. The extension checks the API before saving.

Find the token in Paperless under **My Profile → API Token**. Use the base address, such as `https://paperless.example.com/`, or `https://example.com/paperless/` for a subpath installation. Do not enter an `/api/` endpoint. HTTPS is recommended; HTTP is available for local installations, with a visible warning.

Direct web PDFs open in Chrome's built-in viewer at their original address. Ctrl+P prints the document, Ctrl+S saves it, and Chrome handles search, zoom and navigation. On macOS use Command instead of Ctrl. Open the extension and choose **Upload current PDF** to send the original file to Paperless. With Chrome 157 and newer, this also works for form-generated invoices, single-use links and browser-generated PDFs.

For a PDF embedded in a portal, the browser's print command can target the surrounding page. Choose **Open in a separate PDF tab** in the extension to use the standard shortcuts on the PDF itself, or use the embedded viewer's print button. **Save original PDF** in the extension saves the cached file even when its original download link has expired. These actions use the file as received, before any subsequent edits in the viewer.

File URLs additionally need the permission offered in the popup and Chrome's **Allow access to file URLs** switch in the extension details. Granting access enables the upload button; uploading still requires a separate click. Drag and drop and the file picker work without file-URL access.

Choose **Upload all PDF tabs** to send PDFs open in the current browser window in one step. There is no selection dialog. Chrome's optional access to all HTTP and HTTPS websites is requested once during setup, or on the first window upload for an existing setup. Granted access is reused; it can be revoked in Chrome's extension settings. Ordinary HTML pages are inspected for document type without downloading them again, and other windows are excluded. Captured documents with the same URL and SHA-256 fingerprint are sent once. Confirmed and unconfirmed results are preserved when repeating the action; a different PDF returned from the same POST endpoint remains a separate document.

Uploads continue after the popup closes, while Chrome is running. Reopening the popup shows outstanding results from the latest batch; the current-tab button stays disabled for a matching confirmed or unconfirmed upload. A failed upload requires an explicit retry. New file selections and single-tab uploads replace the previous batch's status; the window action retains matching confirmed or unconfirmed results. Local selections may total up to 512 MiB with no separate file count limit; the window action includes every detected PDF tab. Each uploaded file may be up to 50 MiB. Files are sent sequentially.

The local capture cache holds up to 25 PDFs and 512 MiB in total. Older files are evicted when either limit is reached; navigation, tab closure, and browser startup also clear captured data. If a captured PDF is no longer available, the extension asks you to save it from the viewer and select or drop it into the popup, rather than replaying its original request. PDFs above the upload limit can still be viewed. For a direct browser-generated Blob or a direct file beyond Chrome's 100 MiB handoff buffer, the extension opens a named local copy in a new native viewer tab and keeps the source tab available. For a large embedded file, **Open PDF in Chrome** opens the received file separately. Files already staged for upload remain available independently of the capture cache.

**Sent to Paperless** means the API accepted the PDF for processing. Paperless still performs its import, OCR, duplicate checks, and workflows. If confirmation is lost, check Paperless before manually sending again; the extension never automatically repeats an upload POST.

Paperless import status is checked automatically after upload, including while the popup is closed. The first pending response gets an early follow-up after half a second. If it is still pending, checks continue about every five seconds. Temporary network or server errors and tasks that are not yet visible retry every 15 seconds. Automatic checks run for a bounded period of about two minutes. These are status GETs only, never repeated uploads. The result distinguishes processing, successful import, duplicate, import failure, and unavailable status. Successes and duplicates link to the document and disappear after eight seconds by default, unless the row is hovered or focused. Under **Settings → Display**, choose 8, 15 or 30 seconds, or disable automatic dismissal. Pending imports, failures, and uncertain outcomes stay visible. Hiding a result does not remove the accepted record used to prevent accidental duplicate uploads. Task permissions may be required in addition to upload permission; tasks belonging to another configured server are not queried.

Source errors (including expired links returning HTTP 404/410) describe the recovery path: save the open PDF from its viewer, then select or drop that file into the popup. **Dismiss messages** hides completed imports, removes failed and skipped entries from the latest batch, and clears transient notices. Pending imports and unconfirmed uploads stay visible. Dismissal updates the toolbar badge without retrying a request, removing an active job, or clearing confirmed/unconfirmed upload protection. A non-PDF response stays visible instead of silently disabling the current-tab action. Each transfer row shows one status; the list disappears when no visible results remain.

## Browser limitations

- Chrome 116 or newer is supported. Chrome 157 or newer is required to capture an already received response and hand it back to Chrome without replaying the navigation. Earlier Chrome versions and uncaptured sources use a fresh authenticated GET for HTTP(S) URLs or read an allowed file URL. That fallback cannot reconstruct POST bodies or consumed download links.
- Direct HTTP(S) PDFs work even without a `.pdf` URL suffix. Upload validation checks actual PDF bytes rather than trusting the filename or MIME type. The window action uses captured source metadata or inspects the top-level document type and URL; it does not inspect the protected viewer's own frames or fetch ordinary HTML pages.
- A portal page is eligible when it has one captured PDF and a visible viewer for that document. This includes portals that open a blank tab and insert a PDF there. Pages containing multiple PDFs are skipped. For a PDF already open before the handler was active, save it from its viewer and select or drop the file into the popup.
- The native viewer receives the original PDF URL fragment, including page and zoom parameters. Uploads keep the name from the original HTTP response, the PDF URL, or an explicit filename parameter when available. If no original filename is visible (for example, an anonymous Blob URL), the upload name uses the source host and a short content fingerprint. Local files keep their selected filename.
- The window action skips local `file:` tabs if file access is missing and still uploads detected web PDFs. To include local PDFs, enable Chrome's **Allow access to file URLs** switch and grant the separate file access offered in the popup.
- Some login/referrer-dependent documents may remain unavailable to the GET fallback. Save the PDF and drop it into the popup instead.
- Server redirects are rejected so the API token stays bound to the configured destination. Enter the final server URL, including its correct subpath. An authentication gateway must permit Paperless token authentication for `/api/`.
- Browser shutdown interrupts in-flight work. On the next opening, interrupted uploads are marked unconfirmed rather than retried. Files still waiting in the queue can proceed. Automatic import checks resume within their persisted time budget and never resend a PDF.

## Development

Node.js 24 or newer is required. Only four direct development dependencies are used: TypeScript, Chrome API types, Prettier, and Playwright. Native ES modules run unchanged in Chrome; TypeScript is the only compiler.

```sh
npm ci
npx playwright install --no-shell chromium
npm run check
npm run package
```

`npm run build` type-checks and produces a fresh `dist/`. `npm test` runs Node unit tests against that build. `npm run test:e2e` loads the actual distribution in temporary Chromium profiles and exercises the popup, API requests, file transfer, response capture, window-scoped PDF detection, and popup-close lifecycle against a local fixture server. Each upload test gets a fresh extension installation and fixture server. Tests with a virtual clock use a dedicated browser profile. Browser evidence is written to `artifacts/screenshots/`. `npm run package` creates `artifacts/paperless-upload-0.5.0.zip` with `manifest.json` at its root. Windows uses .NET's ZIP implementation through PowerShell; Linux/macOS use `zip`.

GitHub Actions runs formatting, strict compilation, unit tests, browser tests, and packaging on pushes and pull requests. It uploads the unpacked extension, ZIP, and browser test evidence as workflow artifacts. Action revisions and npm dependencies are pinned; Dependabot proposes updates. A separate manual **Publish to Chrome Web Store** workflow uploads a tested ZIP as a draft or submits it for review using a short-lived service-account token. See [release setup and instructions](docs/RELEASING.md) and [store listing metadata](CHROMEWEBSTORE.md). Ordinary CI needs no store credentials.

See [the architecture](docs/ARCHITECTURE.md) for component responsibilities, lifecycle, and security decisions. This project is distributed under GPL-3.0-only; the official Paperless artwork is credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). It is not an official Paperless-ngx product.
