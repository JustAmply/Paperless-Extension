# Paperless Upload

A small, unofficial Chrome extension that sends PDFs directly to your own Paperless-ngx server. Configure your server address and API token once in the popup. While a PDF is open, click the pinned extension icon and then **Upload current PDF** to send it. Opening the popup or saving settings never starts a new upload. The same popup accepts PDF files through drag and drop or the file picker, and can send all PDF tabs in the current window.

There are no document-management features, tracking services, or accounts.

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

Choose **Upload all PDF tabs** to send PDFs open in the current browser window in one step. Chrome requests website access during setup or on the first window upload for an existing setup. You can revoke it in Chrome's extension settings. Repeating the action preserves confirmed and unconfirmed results. A different PDF from the same address remains eligible.

Uploads continue after the popup closes while Chrome is running. Reopen it to see the latest batch. The current-tab button stays disabled for a matching confirmed or unconfirmed upload. You can retry failed uploads manually. Each file may be up to 50 MiB, and a local selection may total up to 512 MiB.

If a captured PDF is no longer available, save it from the viewer and select or drop it into the popup. PDFs above the upload limit can still be viewed. Browser-generated or large PDFs may open in a separate native viewer tab. For a large embedded file, choose **Open PDF in Chrome** to open it separately.

**Sent to Paperless** means the API accepted the PDF for processing. Paperless still performs its import, OCR, duplicate checks, and workflows. If confirmation is lost, check Paperless before manually sending again; the extension never automatically repeats an upload POST.

Paperless import status is checked automatically for about two minutes after acceptance, including while the popup is closed. Successes and duplicates link to the document. Choose how long to show them under **Settings → Display**. Pending imports, failures, and uncertain outcomes stay visible. If import status is unavailable, you may need additional Paperless task permissions. **Check import status again** requests the status of the existing upload.

**Dismiss messages** clears completed imports, failed and skipped entries, and transient notices. Pending imports and unconfirmed uploads stay visible. Duplicate prevention continues after dismissal.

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

Use the Node.js version in [.nvmrc](.nvmrc).

```sh
npm ci
npx playwright install --no-shell chromium
npm run check
npm run package
```

Download the unpacked build and ZIP from the [verification workflow](https://github.com/JustAmply/Paperless-Extension/actions/workflows/ci.yml). Store operators can follow the [release runbook](docs/RELEASING.md).

See the [browser and upload constraints](docs/ARCHITECTURE.md) for integration details. This is an independent extension distributed under GPL-3.0-only. The official Paperless artwork is credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
