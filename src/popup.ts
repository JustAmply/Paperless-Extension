import { localizeDocument, message, resolveMessage, t } from './shared/i18n.js';
import { enqueue, getJobs, getJobsById } from './data/jobs.js';
import { DATA_CHANGES_CHANNEL, type DataChange } from './data/changes.js';
import { getCapturedFile, prepareEmbeddedPdfTab } from './data/sources.js';
import { request } from './shared/messaging.js';
import {
  errorMessage,
  isActive,
  sourceKey,
  UserError,
  type CaptureState,
  type Job,
  type Source,
  type SourceInfo,
  type State,
} from './shared/model.js';
import { normalizeServer } from './shared/settings.js';
import {
  canAccessFileTabs,
  detectTabPdf,
  tabSource,
  windowSources,
} from './browser/pdf-tabs.js';
import {
  canDismissJob,
  canRetryImport,
  DEFAULT_SUCCESS_DISPLAY_SECONDS,
  hasImportWork,
  isPreviousUpload,
  isJobVisible,
  jobVisibleUntil,
  successDisplaySeconds,
} from './shared/job-state.js';

localizeDocument();

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

const ui = {
  paperlessLink: element<HTMLAnchorElement>('paperless-link'),
  settings: element('settings-panel'),
  settingsTitle: element('settings-title'),
  setupHint: element('setup-hint'),
  connectionTitle: element('connection-title'),
  upload: element('upload-panel'),
  toggle: element<HTMLButtonElement>('settings-toggle'),
  form: element<HTMLFormElement>('settings-form'),
  url: element<HTMLInputElement>('server-url'),
  token: element<HTMLInputElement>('api-token'),
  save: element<HTMLButtonElement>('save-settings'),
  settingsStatus: element('settings-status'),
  displaySettings: element('display-settings'),
  displayDuration: element<HTMLSelectElement>('success-display'),
  displayStatus: element('display-status'),
  httpWarning: element('http-warning'),
  tokenHelp: element('token-help'),
  send: element<HTMLButtonElement>('send-current'),
  sendLabel: element('send-current-label'),
  saveOriginal: element<HTMLButtonElement>('save-original'),
  openOriginal: element<HTMLButtonElement>('open-original'),
  originalStatus: element('original-status'),
  currentStatus: element('current-status'),
  fileAccess: element<HTMLButtonElement>('file-access'),
  drop: element<HTMLButtonElement>('drop-zone'),
  sendWindow: element<HTMLButtonElement>('send-window'),
  input: element<HTMLInputElement>('file-input'),
  status: element('upload-status'),
  jobs: element('job-list'),
  summary: element('batch-summary'),
  dismiss: element<HTMLButtonElement>('dismiss-results'),
  webAccess: element('web-access-note'),
  connectionAccess: element('connection-access-note'),
  fatal: element('fatal-error'),
};

let currentState: State;
let currentTab: chrome.tabs.Tab | undefined;
let activeSource: Source | undefined;
let currentPdf: Source | SourceInfo | undefined;
let nativePdf: Promise<Source | undefined> | undefined;
let localFileAccess = false;
let staged = false;
let uploadError = '';
let uploadNotice = '';
let windowTabs: Source[] = [];
interface RenderedJob {
  job: Job;
  serverUrl: string;
  key: string;
  row: HTMLLIElement;
}
let renderedJobs = new Map<string, RenderedJob>();
let displaySeconds: number = DEFAULT_SUCCESS_DISPLAY_SECONDS;
const webOrigins = ['https://*/*', 'http://*/*'];
let allWebAccess = false;
let expiryTimer: number | undefined;
let embeddedProbe: number | undefined;

function hasFileTabs(): boolean {
  return windowTabs.some((source) => source.url.startsWith('file:'));
}

async function updateWindowTabs(windowId: number): Promise<void> {
  windowTabs = await windowSources(windowId);
  localFileAccess = hasFileTabs() && (await canAccessFileTabs());
}

async function updateWebAccess(): Promise<void> {
  allWebAccess = await chrome.permissions.contains({ origins: webOrigins });
  ui.webAccess.hidden = allWebAccess;
  ui.connectionAccess.hidden = allWebAccess;
}

function showSettings(open: boolean): void {
  ui.settings.hidden = !open;
  ui.upload.hidden = open;
  ui.toggle.setAttribute('aria-expanded', String(open));
  if (open) {
    const firstField = currentState.settings.configured
      ? ui.displayDuration
      : ui.url;
    firstField.focus();
  }
}

const icons = {
  check: 'm5 12 4 4L19 6',
  clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  upload: 'M12 16V4m-5 5 5-5 5 5M5 16v4h14v-4',
  warning:
    'M12 8v5m0 3v.1M10.4 4.8 3 18a1 1 0 0 0 .9 1.5h16.2A1 1 0 0 0 21 18L13.6 4.8a1.8 1.8 0 0 0-3.2 0Z',
  open: 'M13 5h6v6m0-6-8 8m6 1v5H5V7h5',
  retry: 'M20 4v6h-6m6 0a8 8 0 1 0 0 5',
} as const;

function icon(name: keyof typeof icons): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  return svg;
}

function jobPresentation(
  job: Job,
  serverUrl: string,
): {
  symbol: keyof typeof icons;
  tone: 'progress' | 'success' | 'warning';
  label: string;
} {
  if (job.status === 'accepted') {
    const result = job.importTask?.result;
    if (result?.status === 'success')
      return { symbol: 'check', tone: 'success', label: t('uiImported') };
    if (result?.status === 'duplicate')
      return { symbol: 'check', tone: 'success', label: t('uiDuplicate') };
    if (job.importTask && job.importTask.serverUrl !== serverUrl)
      return {
        symbol: 'warning',
        tone: 'warning',
        label: t('uiImportOtherServer'),
      };
    if (result?.status === 'failure' || result?.status === 'unavailable')
      return {
        symbol: 'warning',
        tone: 'warning',
        label: resolveMessage(result.message),
      };
    if (job.importTask)
      return { symbol: 'clock', tone: 'progress', label: t('uiImporting') };
    return { symbol: 'check', tone: 'success', label: t('uiTransferred') };
  }
  if (isActive(job)) {
    const label =
      job.status === 'queued'
        ? t('uiWaiting')
        : job.status === 'downloading'
          ? t('uiDownloading')
          : t('uiUploading');
    return {
      symbol: job.status === 'uploading' ? 'upload' : 'clock',
      tone: 'progress',
      label,
    };
  }
  return {
    symbol: 'warning',
    tone: 'warning',
    label: resolveMessage(job.message),
  };
}

function renderJob(job: Job, serverUrl: string): HTMLLIElement {
  const row = document.createElement('li');
  row.dataset['status'] = job.status;
  row.dataset['jobId'] = job.id;
  const { symbol, tone, label } = jobPresentation(job, serverUrl);
  row.dataset['tone'] = tone;
  const indicator = document.createElement('span');
  indicator.className = 'job-indicator';
  indicator.append(icon(symbol));
  const name = document.createElement('span');
  name.className = 'job-name';
  name.textContent = job.name;
  name.title = job.name;
  const message = document.createElement('span');
  message.className = 'job-message';
  message.textContent = label;
  const task = job.importTask;
  const result = task?.result;
  if (result) message.dataset['importStatus'] = result.status;
  row.append(indicator, name, message);
  if (task && result?.documentId) {
    const link = document.createElement('a');
    link.className = 'document-link';
    link.href = new URL(
      `documents/${result.documentId}/details`,
      task.serverUrl,
    ).href;
    link.title = t('uiOpenInPaperless');
    link.setAttribute('aria-label', t('uiOpenNamedDocument', job.name));
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.append(icon('open'));
    row.append(link);
  } else if (canRetryImport(job, serverUrl)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'job-retry';
    button.title = t('uiRecheckImport');
    button.setAttribute('aria-label', t('uiRecheckNamedImport', job.name));
    button.append(icon('retry'));
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await request({
          target: 'background',
          type: 'retry-import',
          jobId: job.id,
        });
        await refresh();
      } catch (error) {
        showUploadError(error);
      } finally {
        button.disabled = false;
      }
    });
    row.append(button);
  }
  return row;
}

function renderJobs(jobs: Job[], serverUrl: string): void {
  const active = document.activeElement;
  const focusedId = ui.jobs.contains(active)
    ? active?.closest('li')?.dataset['jobId']
    : undefined;
  const rows = new Map<string, RenderedJob>();
  for (const job of jobs) {
    const previous = renderedJobs.get(job.id);
    if (previous?.job === job && previous.serverUrl === serverUrl) {
      rows.set(job.id, previous);
      continue;
    }
    const key = JSON.stringify([job, serverUrl]);
    const row =
      previous?.key === key ? previous.row : renderJob(job, serverUrl);
    rows.set(job.id, { job, serverUrl, key, row });
  }
  for (const [id, entry] of renderedJobs) {
    if (rows.get(id)?.row !== entry.row) entry.row.remove();
  }
  let next = ui.jobs.firstElementChild;
  for (const { row } of rows.values()) {
    if (row !== next) ui.jobs.insertBefore(row, next);
    next = row.nextElementSibling;
  }
  renderedJobs = rows;
  if (focusedId && document.activeElement !== active)
    rows.get(focusedId)?.row.querySelector<HTMLElement>('a, button')?.focus();
}

function render(state: State): void {
  currentState = state;
  const paperlessUrl = state.settings.configured ? state.settings.url : null;
  if (ui.paperlessLink.getAttribute('href') !== paperlessUrl) {
    if (paperlessUrl) {
      ui.paperlessLink.href = paperlessUrl;
      ui.paperlessLink.target = '_blank';
      ui.paperlessLink.rel = 'noopener noreferrer';
      ui.paperlessLink.title = t('uiOpenPaperlessTab');
    } else {
      for (const attribute of ['href', 'target', 'rel', 'title'])
        ui.paperlessLink.removeAttribute(attribute);
    }
  }
  const active = state.jobs.some(isActive) || staged;
  ui.toggle.hidden = !state.settings.configured;
  ui.displaySettings.hidden = !state.settings.configured;
  ui.settingsTitle.textContent = state.settings.configured
    ? t('uiSettings')
    : t('uiConnectToPaperless');
  ui.setupHint.hidden = state.settings.configured;
  ui.connectionTitle.hidden = !state.settings.configured;
  ui.drop.disabled = active;
  ui.sendWindow.disabled = active || !windowTabs.length;
  ui.toggle.disabled = active;
  const currentSource = currentPdf;
  const captured =
    currentSource && 'availability' in currentSource
      ? currentSource
      : undefined;
  const isLocal = activeSource?.url.startsWith('file:');
  ui.send.hidden = !currentSource;
  ui.saveOriginal.hidden = captured?.availability !== 'ready';
  ui.openOriginal.hidden =
    ui.saveOriginal.hidden || !captured?.embedded || !captured.documentId;
  ui.fileAccess.hidden = !hasFileTabs() || localFileAccess;
  ui.currentStatus.textContent = captured?.error
    ? resolveMessage(captured.error)
    : captured?.availability === 'loading'
      ? t('uiLoadingPdf')
      : '';
  ui.currentStatus.hidden = !ui.currentStatus.textContent;
  ui.currentStatus.classList.toggle(
    'error',
    captured?.availability === 'unavailable',
  );
  const sourceJob = state.jobs.find(
    (job) =>
      currentSource &&
      job.source &&
      isPreviousUpload(job, state.settings.url) &&
      sourceKey(job.source) === sourceKey(currentSource),
  );
  ui.send.disabled =
    active ||
    !state.settings.configured ||
    !currentSource ||
    (captured !== undefined && captured.availability !== 'ready') ||
    (isLocal && !localFileAccess) ||
    sourceJob !== undefined;
  ui.sendLabel.textContent =
    sourceJob?.status === 'accepted'
      ? t('uiAlreadySent')
      : sourceJob?.status === 'uncertain'
        ? t('uiUnconfirmed')
        : t('uiUploadCurrent');
  const engaged = new Set(
    Array.from(
      ui.jobs.querySelectorAll<HTMLLIElement>('li:hover, li:focus-within'),
    ).map((row) => row.dataset['jobId']),
  );
  const now = Date.now();
  const visibleJobs = state.jobs.filter((job) =>
    isJobVisible(job, now, displaySeconds, engaged.has(job.id)),
  );
  const expiresAt = visibleJobs.reduce(
    (first, job) =>
      engaged.has(job.id)
        ? first
        : Math.min(first, jobVisibleUntil(job, displaySeconds)),
    Infinity,
  );
  clearTimeout(expiryTimer);
  if (Number.isFinite(expiresAt))
    expiryTimer = window.setTimeout(
      () => render(currentState),
      Math.max(0, expiresAt - Date.now()),
    );
  ui.summary.hidden = !visibleJobs.length;
  ui.dismiss.hidden =
    !uploadError && !uploadNotice && !visibleJobs.some(canDismissJob);
  ui.dismiss.disabled = active;
  renderJobs(visibleJobs, state.settings.url);
  ui.status.classList.toggle('error', Boolean(uploadError));
  ui.status.textContent =
    uploadError ||
    uploadNotice ||
    (staged ? t('uiPreparing') : active ? t('uiMayClose') : '');
}

function showUploadError(error: unknown): void {
  uploadNotice = '';
  uploadError = resolveMessage(errorMessage(error));
  ui.status.textContent = uploadError;
  ui.status.classList.add('error');
  ui.dismiss.hidden = false;
}

type RefreshScope = 'jobs' | 'sources' | 'state';
let pendingRefresh: RefreshScope | undefined;
let refreshing: Promise<void> | undefined;
let refreshTimer: number | undefined;
let initialized = false;
let pendingJobIds = new Set<string>();
let reloadJobs = false;

async function renderCaptureState(
  captures: CaptureState,
  state?: State,
): Promise<void> {
  currentPdf = await resolveCurrentPdf(captures);
  render(state ?? { ...currentState, ...captures });
  // An embedding page can change visibility or remove a frame without a
  // navigation event. Keep checking only while it has an embedded capture.
  if (captures.hasEmbeddedPdf) {
    embeddedProbe ??= window.setInterval(() => scheduleRefresh('sources'), 500);
  } else {
    clearInterval(embeddedProbe);
    embeddedProbe = undefined;
  }
}

async function readChangedJobs(): Promise<Job[]> {
  const ids = pendingJobIds;
  const full = reloadJobs;
  pendingJobIds = new Set();
  reloadJobs = false;
  if (full || !ids.size) return getJobs();
  const changed = new Map((await getJobsById(ids)).map((job) => [job.id, job]));
  let retained = 0;
  const jobs = currentState.jobs.map((job) => {
    const replacement = changed.get(job.id);
    if (!replacement || replacement.createdAt !== job.createdAt) return job;
    retained++;
    return replacement;
  });
  // A new or missing ID means the membership may have changed mid-read.
  return retained === ids.size ? jobs : getJobs();
}

async function readState(scope: RefreshScope): Promise<void> {
  if (scope === 'jobs') {
    const jobs = await readChangedJobs();
    if (!reloadJobs) render({ ...currentState, jobs });
    return;
  }
  const tabId = activeSource?.tabId;
  if (scope === 'sources') {
    if (tabId !== undefined) {
      const { captureState } = await request({
        target: 'background',
        type: 'capture-state',
        tabId,
      });
      if (captureState) await renderCaptureState(captureState);
    }
    return;
  }
  pendingJobIds.clear();
  reloadJobs = false;
  const result = await request({
    target: 'background',
    type: 'state',
    ...(tabId === undefined ? {} : { tabId }),
  });
  if (result.state) await renderCaptureState(result.state, result.state);
}

function markRefresh(scope: RefreshScope): void {
  pendingRefresh = pendingRefresh && pendingRefresh !== scope ? 'state' : scope;
}

function readPending(): Promise<void> {
  if (refreshing) return refreshing;
  const scope = pendingRefresh;
  pendingRefresh = undefined;
  if (!scope) return Promise.resolve();
  refreshing = readState(scope).finally(() => {
    refreshing = undefined;
    if (pendingRefresh) scheduleRefresh(pendingRefresh);
  });
  return refreshing;
}

function scheduleRefresh(scope: RefreshScope): void {
  markRefresh(scope);
  if (!initialized || refreshing || refreshTimer !== undefined) return;
  // Group successive writes into one read while the runner drains a batch.
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    void readPending().catch(showUploadError);
  }, 16);
}

async function refresh(): Promise<void> {
  markRefresh('state');
  if (refreshing) await refreshing;
  await readPending();
}

function refreshAfterLeavingRow(event: FocusEvent | MouseEvent): void {
  const row = (event.target as Element).closest('li');
  if (
    !row ||
    (event.relatedTarget instanceof Node && row.contains(event.relatedTarget))
  )
    return;
  window.setTimeout(() => render(currentState), 0);
}

ui.jobs.addEventListener('focusout', refreshAfterLeavingRow);
ui.jobs.addEventListener('mouseout', refreshAfterLeavingRow);

async function start(input: File[] | Source): Promise<void> {
  if (staged || currentState.jobs.some(isActive)) return;
  uploadError = '';
  uploadNotice = '';
  staged = true;
  render(currentState);
  try {
    await enqueue(input, currentState.settings.url);
    await request({ target: 'background', type: 'process' });
  } catch (error) {
    staged = false;
    await refresh();
    showUploadError(error);
    return;
  }
  staged = false;
  await refresh();
}

function updateTokenField(): void {
  const savedUrl = currentState.settings.url;
  let sameServer = false;
  if (savedUrl) {
    try {
      sameServer = normalizeServer(ui.url.value) === savedUrl;
    } catch {
      // An incomplete address cannot reuse the saved token.
    }
  }
  ui.token.required = !sameServer;
  ui.token.placeholder = sameServer ? t('uiKeepToken') : t('uiYourToken');
  ui.tokenHelp.textContent = sameServer
    ? t('uiKeepTokenHelp')
    : savedUrl
      ? t('uiNewTokenHelp')
      : t('uiFindToken');
}

ui.form.addEventListener('submit', (event) => {
  event.preventDefault();
  const token = ui.token.value;
  let url: string;
  let permission: Promise<boolean>;
  try {
    url = normalizeServer(ui.url.value);
    // Chrome requires the permission request in the original user gesture.
    permission = allWebAccess
      ? Promise.resolve(true)
      : chrome.permissions.request({ origins: webOrigins });
  } catch (error) {
    ui.settingsStatus.textContent = resolveMessage(errorMessage(error));
    ui.settingsStatus.classList.add('error');
    return;
  }
  ui.save.disabled = true;
  ui.settingsStatus.classList.remove('error');
  ui.settingsStatus.textContent = t('uiCheckingConnection');
  void (async () => {
    try {
      if (!(await permission)) throw new UserError(message('uiSiteDenied'));
      await request({
        target: 'background',
        type: 'save',
        url,
        token,
      });
      await updateWebAccess();
      ui.token.value = '';
      await refresh();
      ui.settingsStatus.textContent = '';
      ui.save.textContent = t('uiSaveConnection');
      updateTokenField();
      showSettings(false);
    } catch (error) {
      ui.settingsStatus.textContent = resolveMessage(errorMessage(error));
      ui.settingsStatus.classList.add('error');
    } finally {
      ui.save.disabled = false;
    }
  })();
});

ui.url.addEventListener('input', () => {
  ui.httpWarning.hidden = !ui.url.value.trim().startsWith('http://');
  updateTokenField();
});
ui.toggle.addEventListener('click', () =>
  showSettings(ui.settings.hidden === true),
);
ui.drop.addEventListener('click', () => ui.input.click());
ui.displayDuration.addEventListener('change', () => {
  const seconds = successDisplaySeconds(Number(ui.displayDuration.value));
  ui.displayDuration.disabled = true;
  ui.displayStatus.textContent = '';
  void chrome.storage.local
    .set({ successDisplaySeconds: seconds })
    .then(() => {
      displaySeconds = seconds;
      render(currentState);
    })
    .catch(() => {
      ui.displayDuration.value = String(displaySeconds);
      ui.displayStatus.textContent = t('uiSaveChoiceFailed');
    })
    .finally(() => {
      ui.displayDuration.disabled = false;
    });
});
ui.dismiss.addEventListener('click', () => {
  if (staged || currentState.jobs.some(isActive)) return;
  void (async () => {
    await request({
      target: 'background',
      type: 'dismiss-results',
    });
    uploadError = '';
    uploadNotice = '';
    await refresh();
  })().catch(showUploadError);
});
ui.sendWindow.addEventListener('click', () => {
  if (staged || currentState.jobs.some(isActive) || !currentTab) return;
  const windowId = currentTab.windowId;
  const serverUrl = currentState.settings.url;
  // Request broad web access once, directly inside the click gesture.
  const permission = allWebAccess
    ? Promise.resolve(true)
    : chrome.permissions.request({ origins: webOrigins });
  uploadError = '';
  uploadNotice = '';
  staged = true;
  render(currentState);
  void (async () => {
    try {
      if (!(await permission))
        throw new UserError(message('uiTabAccessDenied'));
      const response = await request({
        target: 'background',
        type: 'upload-window',
        windowId,
        serverUrl,
      });
      await updateWebAccess();
      uploadNotice = response.message ? resolveMessage(response.message) : '';
    } catch (error) {
      showUploadError(error);
    } finally {
      staged = false;
      await updateWindowTabs(windowId);
      await refresh();
    }
  })().catch(showUploadError);
});
ui.input.addEventListener('change', () => {
  const files = Array.from(ui.input.files ?? []);
  ui.input.value = '';
  if (files.length) void start(files).catch(showUploadError);
});
ui.upload.addEventListener('dragover', (event) => {
  if (!ui.drop.disabled && event.dataTransfer?.types.includes('Files'))
    ui.upload.classList.add('dragging');
});
ui.upload.addEventListener('dragleave', (event) => {
  if (
    !(event.relatedTarget instanceof Node) ||
    !ui.upload.contains(event.relatedTarget)
  )
    ui.upload.classList.remove('dragging');
});
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());
ui.upload.addEventListener('drop', (event) => {
  event.preventDefault();
  ui.upload.classList.remove('dragging');
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) void start(files).catch(showUploadError);
});
ui.send.addEventListener('click', () => {
  const source = currentPdf;
  if (!ui.send.disabled && source) void start(source).catch(showUploadError);
});
ui.saveOriginal.addEventListener('click', async () => {
  const source = currentPdf;
  if (!source || !('availability' in source) || source.availability !== 'ready')
    return;
  ui.saveOriginal.disabled = true;
  ui.originalStatus.textContent = '';
  try {
    const saved = await getCapturedFile(source);
    if (!saved) throw new UserError(message('tabPdfChanged'));
    const url = URL.createObjectURL(saved.file);
    const download = document.createElement('a');
    download.href = url;
    download.download = saved.name;
    download.click();
    URL.revokeObjectURL(url);
  } catch (error) {
    ui.originalStatus.textContent = resolveMessage(errorMessage(error));
  } finally {
    ui.saveOriginal.disabled = false;
  }
});
ui.openOriginal.addEventListener('click', async () => {
  const source = currentPdf;
  if (!source || !('availability' in source) || source.availability !== 'ready')
    return;
  ui.openOriginal.disabled = true;
  ui.originalStatus.textContent = '';
  try {
    const url = await prepareEmbeddedPdfTab(source);
    await chrome.tabs.create({ url, openerTabId: source.tabId });
  } catch (error) {
    ui.originalStatus.textContent = resolveMessage(errorMessage(error));
  } finally {
    ui.openOriginal.disabled = false;
  }
});
ui.fileAccess.addEventListener('click', () => {
  void chrome.permissions
    .request({ origins: ['file:///*'] })
    .then(async (granted) => {
      if (!granted) throw new UserError(message('uiLocalAccessDenied'));
      if (!(await chrome.extension.isAllowedFileSchemeAccess())) {
        throw new UserError(message('uiEnableFileAccess'));
      }
      localFileAccess = true;
      await refresh();
    })
    .catch(showUploadError);
});

async function resolveCurrentPdf(
  state: CaptureState,
): Promise<Source | SourceInfo | undefined> {
  if (!activeSource) return undefined;
  const capture = state.sources.find(
    (source) => source.tabId === activeSource?.tabId,
  );
  if (capture) {
    nativePdf = undefined;
    return detectTabPdf(activeSource, capture);
  }
  if (activeSource.url.startsWith('file:') && !localFileAccess)
    return undefined;
  // Ordinary tabs and older native viewers only need one probe per popup.
  nativePdf ??= detectTabPdf(activeSource);
  return nativePdf;
}

async function initialize(): Promise<void> {
  for (const option of ui.displayDuration.options) {
    if (option.value !== '0')
      option.textContent = t('uiAfterSeconds', option.value);
  }
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeSource = tabSource(currentTab);
  const [, , preferences] = await Promise.all([
    currentTab && updateWindowTabs(currentTab.windowId),
    updateWebAccess(),
    chrome.storage.local.get('successDisplaySeconds'),
  ]);
  displaySeconds = successDisplaySeconds(preferences['successDisplaySeconds']);
  ui.displayDuration.value = String(displaySeconds);
  await refresh();
  ui.url.value = currentState.settings.url;
  ui.httpWarning.hidden = !ui.url.value.startsWith('http://');
  updateTokenField();
  if (currentState.settings.configured)
    ui.save.textContent = t('uiSaveConnection');
  showSettings(!currentState.settings.configured);
  initialized = true;
  if (pendingRefresh) scheduleRefresh(pendingRefresh);
  if (currentState.jobs.some((job) => isActive(job) || hasImportWork(job)))
    await request({ target: 'background', type: 'process' });
}

const changes = new BroadcastChannel(DATA_CHANGES_CHANNEL);
changes.onmessage = ({ data }: MessageEvent<DataChange>) => {
  if (data === 'sources') {
    if (activeSource) scheduleRefresh('sources');
    return;
  }
  if (data === 'jobs') {
    pendingJobIds.clear();
    reloadJobs = true;
  } else pendingJobIds.add(data.jobId);
  scheduleRefresh('jobs');
};

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleRefresh('state');
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && 'settings' in changes) scheduleRefresh('state');
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (
    tabId !== currentTab?.id ||
    (change.url === undefined && change.status !== 'complete')
  )
    return;
  const source = tabSource(tab);
  if (source?.url !== activeSource?.url) currentPdf = undefined;
  activeSource = source;
  nativePdf = undefined;
  scheduleRefresh('state');
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== currentTab?.id) return;
  activeSource = undefined;
  nativePdf = undefined;
  scheduleRefresh('state');
});

function permissionsChanged(): void {
  nativePdf = undefined;
  void Promise.all([
    updateWebAccess(),
    currentTab && updateWindowTabs(currentTab.windowId),
  ])
    .then(() => scheduleRefresh('state'))
    .catch(showUploadError);
}

chrome.permissions.onAdded.addListener(permissionsChanged);
chrome.permissions.onRemoved.addListener(permissionsChanged);

void initialize().catch((error: unknown) => {
  ui.fatal.textContent = resolveMessage(errorMessage(error));
  ui.fatal.hidden = false;
});
