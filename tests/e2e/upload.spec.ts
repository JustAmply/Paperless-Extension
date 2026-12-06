import { browserLocale } from './locale.js';
import { samplePdf } from './pdf-fixture.js';
import {
  chromium,
  expect,
  test as base,
  type BrowserContext,
  type CDPSession,
  type Page,
} from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const pdf = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
);
const token = 'fixture-token';
const replacementToken = 'replacement-fixture-token';
const taskId = '12345678-1234-4567-89ab-123456789abc';
const screenshots = path.resolve('artifacts/screenshots');

interface UploadBrowser {
  context: BrowserContext;
  cdp: CDPSession;
  manager: Page;
}

interface UploadExtension {
  context: BrowserContext;
  id: string;
}

async function withUploadBrowser(
  use: (browser: UploadBrowser) => Promise<void>,
): Promise<void> {
  await mkdir(screenshots, { recursive: true });
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    ...browserLocale('de'),
    headless: true,
    viewport: { width: 390, height: 700 },
    colorScheme: 'light',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--lang=de',
      '--disable-features=ExtensionsMenuAccessControl',
      '--enable-unsafe-extension-debugging',
    ],
  });
  try {
    const cdp = await context.browser()!.newBrowserCDPSession();
    const manager = context.pages()[0] ?? (await context.newPage());
    await manager.goto('chrome://extensions/');
    await use({ context, cdp, manager });
  } finally {
    await context.close();
  }
}

async function installUploadExtension({
  context,
  cdp,
  manager,
}: UploadBrowser): Promise<UploadExtension> {
  const { id } = await cdp.send('Extensions.loadUnpacked', {
    path: path.resolve('dist'),
  });
  await grantWebAccess(manager, id);
  return { context, id };
}

const test = base.extend<
  { uploadExtension: UploadExtension },
  { uploadBrowser: UploadBrowser }
>({
  uploadBrowser: [
    async ({}, use) => {
      await withUploadBrowser(use);
    },
    { scope: 'worker' },
  ],
  uploadExtension: async ({ uploadBrowser }, use) => {
    const { context, cdp, manager } = uploadBrowser;
    const extension = await installUploadExtension(uploadBrowser);
    try {
      await use(extension);
    } finally {
      await Promise.all(
        context
          .pages()
          .filter((page) => page !== manager)
          .map((page) => page.close()),
      );
      // Uninstall waits for Chromium to remove the extension's storage and grants.
      await cdp.send('Extensions.uninstall', { id: extension.id });
      await context.clearCookies();
    }
  },
});

// Playwright installs its virtual clock across the entire browser context.
const clockTest = test.extend({
  uploadExtension: async ({}, use) => {
    await withUploadBrowser(async (browser) => {
      await use(await installUploadExtension(browser));
    });
  },
});

interface Upload {
  authorization: string | undefined;
  fields: string[];
  name: string;
  content: Buffer;
}

let server: Server | undefined;
let baseUrl: string;
let uploads: Upload[];
let sourceRequests: number;
let sourceStatus: number;
let sourceBody: Buffer;
let taskRequests: number;
let otherServerTaskRequests: number;
let taskStatus: string;
let taskHttpStatus: number;
let relatedDocument: string | null;
let slowTask: boolean;
let releaseTask: (() => void) | undefined;
let status: number;
let profileRedirect: boolean;
let replacementProfileRequests: number;
let pauseReplacementProfile: boolean;
let releaseReplacementProfile: (() => void) | undefined;
let redirectVisits: number;
let slow: boolean;
let release: (() => void) | undefined;
let context: BrowserContext;
let popup: Page;
let popupUrl: string;

async function openPopup(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(popupUrl);
  await expect(page.locator('#fatal-error')).toBeHidden();
  return page;
}

async function connect(): Promise<void> {
  await popup.getByLabel('Paperless-Adresse').fill(baseUrl);
  await popup.getByLabel('API-Token', { exact: true }).fill(token);
  await popup.getByRole('button', { name: 'Verbinden', exact: true }).click();
  await expect(popup.locator('#upload-panel')).toBeVisible();
  await expect(popup.locator('#settings-panel')).toBeHidden();
}

async function chooseFile(
  name = 'Rechnung März.pdf',
  content = pdf,
): Promise<void> {
  await chooseFiles({ name, buffer: content });
}

async function chooseFiles(
  ...files: { name: string; buffer: Buffer }[]
): Promise<void> {
  const chooser = popup.waitForEvent('filechooser');
  await popup.getByRole('button', { name: 'Dateien wählen' }).click();
  await (
    await chooser
  ).setFiles(files.map((file) => ({ ...file, mimeType: 'application/pdf' })));
}

async function expectRunnerFinished(): Promise<void> {
  await expect
    .poll(() =>
      popup.evaluate(async () => {
        const workers = await chrome.runtime.getContexts({
          contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        });
        return workers.length;
      }),
    )
    .toBe(0);
}

async function screenshot(name: string): Promise<void> {
  await popup.mouse.move(0, 0);
  await popup.locator('body').screenshot({
    path: path.join(screenshots, `${name}.png`),
    animations: 'disabled',
  });
}

async function startFixtureServer(): Promise<void> {
  const fixture = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/paperless/') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<!doctype html><title>Fixture</title><p>No PDF</p>');
        return;
      }
      if (
        request.method === 'GET' &&
        request.url === `/paperless/api/tasks/?task_id=${taskId}`
      ) {
        taskRequests++;
        expect(request.headers.authorization).toBe(`Token ${token}`);
        expect(request.headers.cookie).toBeUndefined();
        const result = {
          task_id: taskId,
          status: taskStatus,
          related_document: relatedDocument,
        };
        if (slowTask)
          await new Promise<void>((resolve) => {
            releaseTask = resolve;
          });
        response.writeHead(taskHttpStatus, {
          'content-type': 'application/json',
        });
        response.end(JSON.stringify([result]));
        return;
      }
      if (
        request.method === 'GET' &&
        request.url?.startsWith('/other-server/api/tasks/')
      ) {
        otherServerTaskRequests++;
        response.writeHead(404).end();
        return;
      }
      if (request.method === 'GET' && request.url === '/current.pdf') {
        sourceRequests++;
        response.writeHead(sourceStatus, { 'content-type': 'application/pdf' });
        response.end(sourceBody);
        return;
      }
      if (request.method === 'GET' && request.url === '/not-a-pdf.pdf') {
        sourceRequests++;
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<!doctype html><title>Not a PDF</title>');
        return;
      }
      if (request.method === 'GET' && request.url === '/paperless/api/') {
        response.writeHead(302, { location: 'schema/view/' });
        response.end();
        return;
      }
      if (
        request.method === 'GET' &&
        request.url === '/paperless/api/profile/'
      ) {
        if (profileRedirect) {
          response.writeHead(302, { location: '/login/' });
          response.end();
          return;
        }
        response.writeHead(
          request.headers.authorization === `Token ${token}` ? 200 : 401,
          {
            'content-type': 'application/json',
          },
        );
        response.end(JSON.stringify({ email: '', auth_token: token }));
        return;
      }
      if (
        request.method === 'GET' &&
        request.url === '/other-paperless/api/profile/'
      ) {
        replacementProfileRequests++;
        if (pauseReplacementProfile)
          await new Promise<void>((resolve) => {
            releaseReplacementProfile = resolve;
          });
        const valid =
          request.headers.authorization === `Token ${replacementToken}`;
        response.writeHead(valid ? 200 : 401, {
          'content-type': 'application/json',
        });
        response.end(
          JSON.stringify(valid ? { auth_token: replacementToken } : {}),
        );
        return;
      }
      if (request.url === '/login/') {
        redirectVisits++;
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<html>Proxy login</html>');
        return;
      }
      if (
        request.method === 'POST' &&
        request.url === '/paperless/api/documents/post_document/'
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const form = await new Request(
          `${baseUrl}api/documents/post_document/`,
          {
            method: 'POST',
            headers: { 'content-type': request.headers['content-type'] ?? '' },
            body: Buffer.concat(chunks),
          },
        ).formData();
        const document = form.get('document');
        if (!(document instanceof File))
          throw new Error('Upload did not contain a file');
        const content = Buffer.from(await document.arrayBuffer());
        if (response.destroyed) return;
        uploads.push({
          authorization: request.headers.authorization,
          fields: [...form.keys()],
          name: document.name,
          content,
        });
        if (slow)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        response.writeHead(
          request.headers.authorization === `Token ${token}` ? status : 401,
          {
            'content-type': 'application/json',
          },
        );
        response.end(
          JSON.stringify(
            status === 200 ? taskId : { detail: 'Fixture rejection' },
          ),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  server = fixture;
  const address = fixture.address();
  if (!address || typeof address === 'string')
    throw new Error('Fixture server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}/paperless/`;
}

async function grantWebAccess(manager: Page, id: string): Promise<void> {
  // Pregrant the one-time web permission through Chrome's real management API. Native
  // permission dialogs are outside Playwright's page automation surface.
  await manager.evaluate(
    async ({ id, host }) => {
      const browser = chrome as typeof chrome & {
        developerPrivate: {
          addHostPermission: (
            extensionId: string,
            host: string,
            callback: () => void,
          ) => void;
        };
      };
      await new Promise<void>((resolve, reject) => {
        browser.developerPrivate.addHostPermission(id, host, () => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve();
        });
      });
    },
    { id, host: '*://*/*' },
  );
}

test.beforeEach(async ({ uploadExtension }) => {
  uploads = [];
  sourceRequests = 0;
  sourceStatus = 200;
  sourceBody = pdf;
  taskRequests = 0;
  otherServerTaskRequests = 0;
  taskStatus = 'SUCCESS';
  taskHttpStatus = 200;
  relatedDocument = '42';
  slowTask = false;
  releaseTask = undefined;
  status = 200;
  profileRedirect = false;
  replacementProfileRequests = 0;
  pauseReplacementProfile = false;
  releaseReplacementProfile = undefined;
  redirectVisits = 0;
  slow = false;
  release = undefined;
  context = uploadExtension.context;
  popupUrl = `chrome-extension://${uploadExtension.id}/popup.html`;
  await startFixtureServer();
  popup = await openPopup();
  await expect(popup.locator('#settings-panel')).toBeVisible();
});

test.afterEach(async () => {
  const fixture = server;
  if (!fixture) return;
  server = undefined;
  const closed = new Promise<void>((resolve, reject) => {
    fixture.close((error) => (error ? reject(error) : resolve()));
    fixture.closeAllConnections();
  });
  releaseReplacementProfile?.();
  release?.();
  releaseTask?.();
  await closed;
});

test('setup and file upload keep the token out of job state, sync storage and web pages', async () => {
  await screenshot('setup');
  await connect();
  await screenshot('ready');
  await popup.emulateMedia({ colorScheme: 'dark' });
  await screenshot('ready-dark');
  await popup.emulateMedia({ colorScheme: 'light' });
  await chooseFile();
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toContainText('Rechnung März.pdf');
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toEqual({
    authorization: `Token ${token}`,
    fields: ['document'],
    name: 'Rechnung März.pdf',
    content: pdf,
  });
  await expect
    .poll(async () =>
      popup.evaluate(async () => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('paperless-upload');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          return await new Promise<number>((resolve, reject) => {
            const request = database
              .transaction('files')
              .objectStore('files')
              .count();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        } finally {
          database.close();
        }
      }),
    )
    .toBe(0);
  await screenshot('uploaded');
  await popup
    .getByRole('button', { name: 'Einstellungen', exact: true })
    .click();
  await expect(popup.getByLabel('API-Token', { exact: true })).toHaveValue('');
  await expect(popup.getByLabel('API-Token', { exact: true })).toHaveAttribute(
    'placeholder',
    'Gespeicherten Token beibehalten',
  );
  await popup.reload();
  await expect(popup.locator('#upload-panel')).toBeVisible();
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toBeVisible();
  expect(uploads).toHaveLength(1);

  const { state, offscreenOnly, local, sync } = await popup.evaluate(
    async () => ({
      state: await chrome.runtime.sendMessage({
        target: 'background',
        type: 'state',
      }),
      offscreenOnly: await chrome.runtime.sendMessage({
        target: 'background',
        type: 'settings',
      }),
      local: await chrome.storage.local.get('settings'),
      sync: await chrome.storage.sync.get(null),
    }),
  );
  expect(state).toMatchObject({
    ok: true,
    state: {
      settings: { url: baseUrl, configured: true },
      jobs: [{ name: 'Rechnung März.pdf', status: 'accepted' }],
    },
  });
  expect(JSON.stringify(state)).not.toContain(token);
  expect(offscreenOnly).toMatchObject({ ok: false });
  expect(offscreenOnly).not.toHaveProperty('settings');
  expect(local).toEqual({ settings: { url: baseUrl, token } });
  expect(sync).toEqual({});

  const webPage = await context.newPage();
  await webPage.goto(baseUrl);
  const access = await popup.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    if (tab?.id === undefined) throw new Error('Missing fixture tab');
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        let canReadSettings = false;
        try {
          const stored = await chrome.storage.local.get('settings');
          canReadSettings = Boolean(stored.settings);
        } catch {
          // Trusted-only storage may hide the API or reject the request.
        }
        return { extensionId: chrome.runtime.id, canReadSettings };
      },
    });
    return injected?.result;
  }, baseUrl);
  expect(access).toEqual({
    extensionId: new URL(popupUrl).hostname,
    canReadSettings: false,
  });
});

clockTest(
  'an idle popup reacts to committed job changes without polling background state',
  async () => {
    await connect();
    await popup.clock.install();
    await popup.reload();
    await expect(popup.locator('#upload-panel')).toBeVisible();
    await popup.evaluate(() => {
      let reads = 0;
      document.body.dataset.stateReads = '0';
      const send = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = new Proxy(send, {
        apply(target, receiver, args) {
          if (args[0]?.type === 'state')
            document.body.dataset.stateReads = String(++reads);
          return Reflect.apply(target, receiver, args);
        },
      });
    });
    await popup.clock.runFor(1_100);
    await expect(popup.locator('body')).toHaveAttribute(
      'data-state-reads',
      '0',
    );

    const writer = await context.newPage();
    await writer.goto(new URL('popup.css', popupUrl).href);
    await writer.evaluate(async () => {
      const { putJob } = (await import(
        chrome.runtime.getURL('data/jobs.js')
      )) as typeof import('../../src/data/jobs.js');
      await putJob({
        id: 'fixture',
        name: 'Committed.pdf',
        createdAt: Date.now(),
        status: 'failed',
        message: { key: 'fileUnavailable' },
      });
      await putJob({
        id: 'untouched',
        name: 'Untouched.pdf',
        createdAt: Date.now() + 1,
        status: 'failed',
        message: { key: 'fileUnavailable' },
      });
    });
    await expect(popup.locator('#job-list')).toContainText('Committed.pdf');
    const untouched = await popup
      .locator('[data-job-id="untouched"]')
      .elementHandle();
    await popup.evaluate(() => {
      const body = document.body;
      body.dataset.jobListReads = '0';
      body.dataset.changedJobReads = '0';
      const getAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = new Proxy(getAll, {
        apply(target, store, args) {
          if (store.name === 'jobs')
            body.dataset.jobListReads = String(
              Number(body.dataset.jobListReads) + 1,
            );
          return Reflect.apply(target, store, args);
        },
      });
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = new Proxy(get, {
        apply(target, store, args) {
          if (store.name === 'jobs' && args[0] === 'fixture')
            body.dataset.changedJobReads = String(
              Number(body.dataset.changedJobReads) + 1,
            );
          return Reflect.apply(target, store, args);
        },
      });
    });
    await writer.evaluate(async () => {
      const { getJobs, putJob } = (await import(
        chrome.runtime.getURL('data/jobs.js')
      )) as typeof import('../../src/data/jobs.js');
      const job = (await getJobs()).find(({ id }) => id === 'fixture')!;
      await putJob({
        ...job,
        status: 'skipped',
        message: { key: 'sourceNotPdf' },
      });
    });
    await expect(popup.locator('[data-job-id="fixture"]')).toHaveAttribute(
      'data-status',
      'skipped',
    );
    await expect(popup.locator('body')).toHaveAttribute(
      'data-job-list-reads',
      '0',
    );
    await expect(popup.locator('body')).toHaveAttribute(
      'data-changed-job-reads',
      '1',
    );
    expect(
      await untouched?.evaluate(
        (row) => row === document.querySelector('[data-job-id="untouched"]'),
      ),
    ).toBe(true);

    await popup.clock.pauseAt(
      new Date((await popup.evaluate(() => Date.now())) + 1_000),
    );
    const updatedIds = ['fixture', 'untouched'];
    await popup.evaluate(async (ids) => {
      const { DATA_CHANGES_CHANNEL } = (await import(
        chrome.runtime.getURL('data/changes.js')
      )) as typeof import('../../src/data/changes.js');
      const changes = new BroadcastChannel(DATA_CHANGES_CHANNEL);
      const pending = new Set(ids);
      changes.onmessage = ({ data }) => {
        if (!pending.delete(data?.jobId) || pending.size) return;
        document.body.dataset.batchArrived = 'true';
        changes.close();
      };
    }, updatedIds);
    await writer.evaluate(async (ids) => {
      const { getJobs, putJob } = (await import(
        chrome.runtime.getURL('data/jobs.js')
      )) as typeof import('../../src/data/jobs.js');
      const changedJobs = (await getJobs()).filter(({ id }) =>
        ids.includes(id),
      );
      await Promise.all(
        changedJobs.map((job) =>
          putJob({ ...job, name: `Updated ${job.name}` }),
        ),
      );
    }, updatedIds);
    await expect(popup.locator('body')).toHaveAttribute(
      'data-batch-arrived',
      'true',
    );
    await popup.clock.runFor(100);
    await expect(popup.locator('[data-job-id="fixture"]')).toContainText(
      'Updated Committed.pdf',
    );
    await expect(popup.locator('[data-job-id="untouched"]')).toContainText(
      'Updated Untouched.pdf',
    );
    await expect(popup.locator('body')).toHaveAttribute(
      'data-job-list-reads',
      '0',
    );
    expect(uploads).toHaveLength(0);
  },
);

test('setup rejects invalid credentials and links to the server only after verification', async () => {
  const brand = popup.getByRole('link', { name: 'Paperless Upload' });
  await expect(brand).toHaveCount(0);
  await popup.getByLabel('Paperless-Adresse').fill(baseUrl);
  await popup
    .getByLabel('API-Token', { exact: true })
    .fill('invalid-fixture-token');
  await popup.getByRole('button', { name: 'Verbinden', exact: true }).click();
  await expect(popup.locator('#settings-status')).toContainText(
    'API-Token ist ungültig',
  );
  await expect(popup.locator('#settings-panel')).toBeVisible();

  profileRedirect = true;
  await popup.getByLabel('API-Token', { exact: true }).fill(token);
  await popup.getByRole('button', { name: 'Verbinden', exact: true }).click();
  await expect(popup.locator('#settings-status')).toContainText(
    'leitet die API-Anfrage weiter',
  );
  expect(redirectVisits).toBe(0);
  expect(uploads).toHaveLength(0);
  expect(
    await popup.evaluate(() => chrome.storage.local.get('settings')),
  ).toEqual({});

  profileRedirect = false;
  await connect();
  await expect(brand).toHaveAttribute('href', baseUrl);
  const opened = context.waitForEvent('page');
  await brand.locator('img').click();
  const paperless = await opened;
  await expect(paperless).toHaveURL(baseUrl);
  await expect(paperless).toHaveTitle('Fixture');
  await expect(popup).toHaveURL(popupUrl);
});

test('a saved token can only be reused at the same normalized Paperless address', async () => {
  await connect();
  const settings = popup.getByRole('button', { name: 'Einstellungen' });
  const address = popup.getByLabel('Paperless-Adresse');
  const tokenField = popup.getByLabel('API-Token', { exact: true });
  const save = popup.getByRole('button', { name: 'Verbindung speichern' });
  await settings.click();
  await address.fill(baseUrl.slice(0, -1));
  await expect(tokenField).not.toHaveAttribute('required', '');
  await tokenField.fill('   ');
  await save.click();
  await expect(popup.locator('#upload-panel')).toBeVisible();

  await settings.click();
  const url = new URL('/other-paperless/', baseUrl).href;
  await address.fill(url);
  await expect(tokenField).toHaveAttribute('required', '');
  await expect(tokenField).toHaveAccessibleDescription(
    'Gib für die neue Paperless-Adresse einen API-Token ein.',
  );
  const response = await popup.evaluate(
    (url) =>
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'save',
        url,
        token: '   ',
      }),
    url,
  );
  expect(response).toMatchObject({
    ok: false,
    error: { key: 'uiNewTokenHelp' },
  });
  expect(replacementProfileRequests).toBe(0);

  await tokenField.fill(replacementToken);
  await save.click();
  await expect(popup.locator('#upload-panel')).toBeVisible();
  expect(replacementProfileRequests).toBe(1);
});

async function reloadPdfPopup(source: Page): Promise<void> {
  // Capture the active source first, then interact in a foreground tab so Chrome
  // can paint the popup without throttling the test's UI actions.
  await source.bringToFront();
  await popup.reload();
  await expect(popup.locator('#send-current')).toHaveJSProperty(
    'hidden',
    false,
  );
  await popup.bringToFront();
}

async function useCurrentPdf(): Promise<Page> {
  const url = new URL('/current.pdf', baseUrl).href;
  const source = await context.newPage();
  // Keep the address real for tab events without using up the source GET.
  await source.route(url, (route) =>
    route.fulfill({ contentType: 'text/html' }),
  );
  await source.goto(url);
  await popup.addInitScript((url) => {
    chrome.scripting.executeScript = async () => [
      { frameId: 0, result: { type: 'application/pdf', url } },
    ];
  }, url);
  await reloadPdfPopup(source);
  return source;
}

test('the open popup follows PDF and HTML navigation in the same tab', async () => {
  await connect();
  const page = await context.newPage();
  const url = new URL('/not-a-pdf.pdf', baseUrl).href;
  await page.goto(url);
  await page.bringToFront();
  const worker = context.serviceWorkers()[0]!;
  const opened = context.waitForEvent('page');
  await worker.evaluate(
    (url) => chrome.tabs.create({ url, active: false }),
    popupUrl,
  );
  popup = await opened;
  await popup.waitForURL(popupUrl);
  expect(
    await popup.evaluate(
      async () =>
        (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
          ?.url,
    ),
  ).toBe(url);
  await expect(popup.locator('#upload-panel')).toBeVisible();
  await expect(popup.locator('#send-current')).toBeHidden();
  await expect(popup.locator('#current-status')).toBeHidden();
  await expect(popup.locator('#drop-zone')).toBeEnabled();
  await expect(popup.locator('#send-window')).toBeEnabled();
  expect(sourceRequests).toBe(1);
  expect(uploads).toHaveLength(0);
  await screenshot('ordinary-page');

  sourceBody = samplePdf('Navigation fixture');
  await page.goto(new URL('/current.pdf', baseUrl).href);
  await expect(popup.locator('#send-current')).toBeVisible();
  await expect(popup.locator('#send-current')).toBeEnabled();
  await page.goto(baseUrl);
  await expect(popup.locator('#send-current')).toBeHidden();
  expect(sourceRequests).toBe(2);
  expect(uploads).toHaveLength(0);
});

test('opening the popup and saving settings require an explicit current PDF upload after errors', async () => {
  const source = await useCurrentPdf();
  await connect();
  const send = popup.locator('#send-current');
  await expect(send).toBeEnabled();
  await expect(send).toBeVisible();
  await expect(popup.locator('#current-status')).toBeHidden();
  expect(sourceRequests).toBe(0);
  expect(uploads).toHaveLength(0);
  await reloadPdfPopup(source);
  await expect(send).toBeEnabled();
  expect(sourceRequests).toBe(0);
  expect(uploads).toHaveLength(0);

  status = 401;
  await send.click();
  const failed = popup.locator('#job-list [data-status="failed"]');
  await expect(failed).toContainText('API-Token ist ungültig');
  await expect(send).toBeEnabled();
  await reloadPdfPopup(source);
  await expect(send).toBeEnabled();
  await expect(failed).toBeVisible();
  expect(sourceRequests).toBe(1);
  expect(uploads).toHaveLength(1);

  status = 200;
  sourceBody = Buffer.from('<html>Sign in</html>');
  await send.click();
  await expect(
    popup.locator('#job-list [data-status="skipped"]'),
  ).toContainText('Keine PDF');
  await expect(send).toBeEnabled();
  expect(sourceRequests).toBe(2);
  expect(uploads).toHaveLength(1);

  sourceBody = pdf;
  await send.click();
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toBeVisible();
  await expect(send).toBeDisabled();
  await reloadPdfPopup(source);
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toBeVisible();
  await expect(send).toBeDisabled();
  expect(sourceRequests).toBe(3);
  expect(uploads).toHaveLength(2);
});

test('a source 404 can be dismissed permanently without retrying or uploading', async () => {
  const source = await useCurrentPdf();
  await connect();
  sourceStatus = 404;
  await popup.locator('#send-current').click();
  await expect(popup.locator('#job-list [data-status="failed"]')).toContainText(
    'HTTP 404',
  );
  await reloadPdfPopup(source);
  await expect(popup.locator('#job-list')).toContainText('HTTP 404');
  await screenshot('source-error');
  await popup.getByRole('button', { name: 'Meldungen schließen' }).click();
  await expect(popup.locator('#job-list li')).toHaveCount(0);
  await reloadPdfPopup(source);
  await expect(popup.locator('#dismiss-results')).toBeHidden();
  await expect(popup.locator('#job-list li')).toHaveCount(0);
  const worker = context.serviceWorkers()[0]!;
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('');
  expect(sourceRequests).toBe(1);
  expect(uploads).toHaveLength(0);
  await chooseFile('Saved from viewer.pdf');
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toBeVisible();
  expect(uploads).toHaveLength(1);
});

test('an uncertain current PDF stays locked after an invalid selection and a valid drop stays uploadable', async () => {
  const source = await useCurrentPdf();
  await connect();
  status = 502;
  await popup.locator('#send-current').click();
  await expect(
    popup.locator('#job-list [data-status="uncertain"]'),
  ).toContainText('Prüfe zuerst den Paperless-Posteingang');
  const send = popup.locator('#send-current');
  await expect(send).toBeDisabled();
  await reloadPdfPopup(source);
  await expect(
    popup.locator('#job-list [data-status="uncertain"]'),
  ).toBeVisible();
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  await chooseFiles(
    { name: 'valid.pdf', buffer: pdf },
    { name: 'fake.pdf', buffer: Buffer.from('<html>This is not a PDF</html>') },
  );
  await expect(popup.locator('#upload-status')).toContainText(
    /fake\.pdf.*keine PDF/,
  );
  await expect(popup.locator('#job-list li')).toHaveCount(1);
  await popup.getByRole('button', { name: 'Meldungen schließen' }).click();
  await expect(popup.locator('#upload-status')).toBeEmpty();
  await expect(
    popup.locator('#job-list [data-status="uncertain"]'),
  ).toBeVisible();
  await expect(send).toBeDisabled();
  expect(sourceRequests).toBe(1);
  expect(uploads).toHaveLength(1);

  status = 200;
  const transfer = await popup.evaluateHandle(
    (content) => {
      const data = new DataTransfer();
      data.items.add(
        new File([new Uint8Array(content)], 'Dropped.pdf', {
          type: 'application/pdf',
        }),
      );
      return data;
    },
    [...pdf],
  );
  await popup
    .locator('#drop-hint')
    .dispatchEvent('drop', { dataTransfer: transfer });
  await transfer.dispose();
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toContainText('Dropped.pdf');
  expect(uploads).toHaveLength(2);
  expect(uploads[1]).toMatchObject({ name: 'Dropped.pdf', content: pdf });
});

test('uploads remain sequential and early import checks continue after closing the popup', async () => {
  await connect();
  slow = true;
  slowTask = true;
  taskStatus = 'PENDING';
  await chooseFiles(
    { name: 'First.pdf', buffer: pdf },
    { name: 'Second.pdf', buffer: pdf },
  );
  await expect.poll(() => uploads.length).toBe(1);
  await expect(
    popup.locator('#job-list [data-status="uploading"]'),
  ).toContainText('First.pdf');
  await expect(popup.locator('#job-list [data-status="queued"]')).toContainText(
    'Second.pdf',
  );
  expect(uploads.map((upload) => upload.name)).toEqual(['First.pdf']);
  await popup.close();
  expect(taskRequests).toBe(0);
  release?.();
  await expect.poll(() => uploads.length).toBe(2);
  await expect.poll(() => taskRequests).toBe(1);
  slowTask = false;
  taskStatus = 'SUCCESS';
  releaseTask?.();
  await expect.poll(() => taskRequests, { timeout: 3_000 }).toBe(2);
  popup = await openPopup();
  await expect(
    popup
      .locator('#job-list [data-status="accepted"]')
      .filter({ hasText: 'First.pdf' })
      .locator('[data-import-status="success"]'),
  ).toBeVisible();
  await expect(
    popup.locator('#job-list [data-status="uploading"]'),
  ).toContainText('Second.pdf');
  taskStatus = 'PENDING';
  release?.();
  await expect(popup.locator('#job-list [data-status="accepted"]')).toHaveCount(
    2,
  );
  await expect(
    popup
      .locator('#job-list li')
      .filter({ hasText: 'Second.pdf' })
      .locator('[data-import-status="pending"]'),
  ).toHaveText('Wird importiert …');
  expect(uploads.map((upload) => upload.name)).toEqual([
    'First.pdf',
    'Second.pdf',
  ]);
});

test('saving a new server cannot take over a batch that starts during verification', async () => {
  await connect();
  const settings = await openPopup();
  await settings.getByRole('button', { name: 'Einstellungen' }).click();
  await settings
    .getByLabel('Paperless-Adresse')
    .fill(new URL('/other-paperless/', baseUrl).href);
  await settings
    .getByLabel('API-Token', { exact: true })
    .fill(replacementToken);
  pauseReplacementProfile = true;
  await settings.getByRole('button', { name: 'Verbindung speichern' }).click();
  await expect.poll(() => replacementProfileRequests).toBe(1);

  slow = true;
  await chooseFile('Existing destination.pdf');
  await expect.poll(() => uploads.length).toBe(1);
  releaseReplacementProfile?.();
  await expect(settings.locator('#settings-status')).toContainText(
    'Übertragung abgeschlossen',
  );
  expect(
    await settings.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      return settings?.url;
    }),
  ).toBe(baseUrl);
  release?.();
  await expect(popup.locator('[data-status="accepted"]')).toContainText(
    'Existing destination.pdf',
  );
});

test('an interrupted POST becomes uncertain after recovery without being sent again', async () => {
  await connect();
  slow = true;
  await chooseFile('Interrupted.pdf');
  await expect.poll(() => uploads.length).toBe(1);
  await expect(
    popup.locator('#job-list [data-status="uploading"]'),
  ).toBeVisible();
  await popup.close();
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent('serviceworker'));
  await worker.evaluate(() => chrome.offscreen.closeDocument());
  release?.();
  popup = await openPopup();
  await expect(
    popup.locator('#job-list [data-status="uncertain"]'),
  ).toContainText('Prüfe zuerst den Paperless-Posteingang');
  expect(uploads).toHaveLength(1);
});

test('dismissing results cannot alter an active batch', async () => {
  await connect();
  slow = true;
  status = 401;
  await popup.locator('#file-input').setInputFiles([
    { name: 'Rejected.pdf', mimeType: 'application/pdf', buffer: pdf },
    { name: 'Accepted.pdf', mimeType: 'application/pdf', buffer: pdf },
  ]);
  await expect.poll(() => uploads.length).toBe(1);
  release?.();
  await expect.poll(() => uploads.length).toBe(2);
  await expect(popup.locator('#job-list [data-status="failed"]')).toContainText(
    'Rejected.pdf',
  );
  await expect(popup.locator('#dismiss-results')).toBeDisabled();
  await popup.evaluate(() =>
    chrome.runtime.sendMessage({
      target: 'background',
      type: 'dismiss-results',
    }),
  );
  await expect(popup.locator('#job-list li')).toHaveCount(2);
  status = 200;
  release?.();
  await expect(
    popup.locator('#job-list [data-status="accepted"]'),
  ).toContainText('Accepted.pdf');
  await expect(popup.locator('[data-import-status="success"]')).toBeVisible();
  await popup.locator('#dismiss-results').click();
  await expect(popup.locator('#job-list li')).toHaveCount(0);
  await popup.reload();
  await expect(popup.locator('#job-list li')).toHaveCount(0);
  expect(uploads).toHaveLength(2);
});

clockTest(
  'import visibility follows the saved display duration and never resends the PDF',
  async () => {
    await popup.clock.install();
    const source = await useCurrentPdf();
    await connect();
    const result = popup.locator('[data-import-status="success"]');
    const settings = popup.getByRole('button', { name: 'Einstellungen' });
    const duration = popup.getByLabel('Erfolgsmeldungen ausblenden');
    await popup.locator('#send-current').click();
    await expect(result).toHaveText('Importiert');
    await expect(popup.locator('.document-link')).toHaveAttribute(
      'href',
      `${baseUrl}documents/42/details`,
    );
    await screenshot('import-success');
    await popup.locator('.document-link').focus();
    await popup.clock.fastForward(9_000);
    await expect(popup.locator('.document-link')).toBeFocused();
    await popup.keyboard.press('Shift+Tab');
    await expect(popup.locator('#job-list li')).toHaveCount(0);
    await expect(popup.locator('#batch-summary')).toBeHidden();
    await reloadPdfPopup(source);
    await expect(popup.locator('#job-list li')).toHaveCount(0);
    await expect(popup.locator('#send-current')).toBeDisabled();
    await expect(popup.locator('#send-current')).toHaveText(
      'Bereits an Paperless übertragen',
    );
    await settings.click();
    await expect(duration).toBeFocused();
    await expect(duration).toHaveValue('8');
    await duration.selectOption('0');
    await expect(duration).toBeEnabled();
    await settings.click();
    await expect(result).toBeVisible();
    await reloadPdfPopup(source);
    await expect(result).toBeVisible();
    await settings.click();
    await expect(duration).toHaveValue('0');
    await screenshot('display-settings');
    await duration.selectOption('30');
    await expect(duration).toBeEnabled();
    await settings.click();
    await expect(result).toBeVisible();
    await popup.mouse.move(0, 0);
    await popup.clock.fastForward(60_000);
    await expect(result).toHaveCount(0);
    expect(uploads).toHaveLength(1);
    expect(taskRequests).toBe(1);
  },
);

test('settings fit without scrolling or shifting when connection feedback is visible', async () => {
  await connect();
  const settings = popup.getByRole('button', { name: 'Einstellungen' });
  const centers = await settings.evaluate((button) => {
    const svg = button.querySelector('svg')!;
    const gear = svg.querySelector('path')!;
    const circle = svg.querySelector('circle')!;
    return [button, svg, gear, circle].map((node) => {
      const box = node.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
  });
  for (const center of centers.slice(1)) {
    expect(Math.abs(center.x - centers[0]!.x)).toBeLessThan(0.25);
    expect(Math.abs(center.y - centers[0]!.y)).toBeLessThan(0.25);
  }
  await expect(
    popup.locator(
      '#check-imports, #stop-import-checks, #send-selected, #window-selection',
    ),
  ).toHaveCount(0);
  await expect(popup.locator('#web-access-note')).toBeHidden();
  const layout = () =>
    settings.evaluate((button) => ({
      x: button.getBoundingClientRect().x,
      width: document.body.clientWidth,
      overflows: document.body.scrollHeight > document.body.clientHeight,
    }));
  const uploadLayout = await layout();
  await settings.click();
  await expect(popup.locator('#http-warning')).toBeVisible();
  expect(await layout()).toEqual({ ...uploadLayout, overflows: false });
  profileRedirect = true;
  await popup.getByRole('button', { name: 'Verbindung speichern' }).click();
  await expect(popup.locator('#settings-status')).toContainText(
    'leitet die API-Anfrage weiter',
  );
  await expect(popup.locator('.privacy-note')).toBeInViewport();
  expect(await layout()).toEqual({ ...uploadLayout, overflows: false });
  await screenshot('settings-no-scroll');
});

for (const duplicate of [false, true]) {
  test(`automatic import ${duplicate ? 'duplicate' : 'failure'} results remain separate from upload acceptance`, async () => {
    const source = await useCurrentPdf();
    await connect();
    taskStatus = 'FAILURE';
    relatedDocument = duplicate ? '42' : null;
    await popup.locator('#send-current').click();
    await expect(
      popup.locator(
        `[data-import-status="${duplicate ? 'duplicate' : 'failure'}"]`,
      ),
    ).toBeVisible();
    await expect(popup.locator('[data-status="accepted"]')).toBeVisible();
    await expect(popup.locator('#send-current')).toBeDisabled();
    await expect(popup.locator('.document-link')).toHaveCount(
      duplicate ? 1 : 0,
    );
    expect(uploads).toHaveLength(1);
    if (!duplicate) {
      await popup.locator('#dismiss-results').click();
      await expect(popup.locator('#job-list li')).toHaveCount(0);
      await reloadPdfPopup(source);
      await expect(popup.locator('#send-current')).toBeDisabled();
      await expect(popup.locator('#job-list li')).toHaveCount(0);
    }
  });
}

clockTest(
  'unavailable task permissions stay visible and can be dismissed without another POST',
  async () => {
    await popup.clock.install();
    await useCurrentPdf();
    await connect();
    taskHttpStatus = 403;
    await popup.locator('#send-current').click();
    await expect(
      popup.locator('[data-import-status="unavailable"]'),
    ).toContainText('Aufgaben-Berechtigung');
    await popup.mouse.move(0, 0);
    await popup.clock.fastForward(8_500);
    await expect(
      popup.locator('[data-import-status="unavailable"]'),
    ).toBeVisible();
    await expectRunnerFinished();
    expect(taskRequests).toBe(1);
    await popup.locator('#dismiss-results').click();
    await expect(popup.locator('#job-list li')).toHaveCount(0);
    await expect(popup.locator('#send-current')).toBeDisabled();
    expect(uploads).toHaveLength(1);
  },
);

test('retrying an unavailable import status only sends another GET', async () => {
  await connect();
  taskHttpStatus = 403;
  await chooseFile();
  const retry = popup.getByRole('button', {
    name: /Importstatus erneut prüfen/,
  });
  await expect(retry).toBeVisible();
  expect(taskRequests).toBe(1);
  taskHttpStatus = 200;
  await retry.click();
  await expect(popup.locator('[data-import-status="success"]')).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(taskRequests).toBe(2);
  expect(uploads).toHaveLength(1);
});

test('automatic import checks never query an old task on a new server', async () => {
  await connect();
  taskStatus = 'PENDING';
  slowTask = true;
  await chooseFile();
  await expect.poll(() => taskRequests).toBe(1);
  await popup.evaluate(async (url) => {
    await chrome.storage.local.set({
      settings: { url, token: 'new-fixture-token' },
    });
  }, new URL('/other-server/', baseUrl).href);
  slowTask = false;
  releaseTask?.();
  await expect(popup.locator('.job-message')).toContainText(
    'anderen Paperless-Server',
  );
  await expectRunnerFinished();
  expect(taskRequests).toBe(1);
  expect(otherServerTaskRequests).toBe(0);
  expect(uploads).toHaveLength(1);
});

test('an in-flight import remains tracked while another batch uploads', async () => {
  await connect();
  slowTask = true;
  await chooseFile('Old.pdf');
  await expect.poll(() => taskRequests).toBe(1);
  slowTask = false;
  await chooseFile('New.pdf');
  const newJob = popup.locator('#job-list li').filter({ hasText: 'New.pdf' });
  await expect(newJob.locator('[data-import-status="success"]')).toBeVisible();
  await expect(popup.locator('[data-import-status="success"]')).toHaveCount(1);
  expect(taskRequests).toBe(2);
  releaseTask?.();
  await expect(popup.locator('[data-import-status="success"]')).toHaveCount(2);
  await popup.reload();
  await expect(popup.locator('#job-list li')).toHaveText([
    /Old\.pdf.*Importiert/,
    /New\.pdf.*Importiert/,
  ]);
  expect(uploads).toHaveLength(2);
});

test('web access is requested once, denial does not upload, and granted access is reused', async () => {
  await connect();
  const ordinary = await context.newPage();
  await ordinary.goto(baseUrl);
  await popup.reload();
  await popup.evaluate(() =>
    chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }),
  );
  await expect(popup.locator('#web-access-note')).toBeVisible();
  const requests: string[][] = [];
  await popup.exposeFunction('recordPermissionRequest', (origins: string[]) =>
    requests.push(origins),
  );
  await popup.evaluate(() => {
    const fixture = window as Window & {
      recordPermissionRequest: (origins: string[]) => Promise<void>;
    };
    const original = chrome.permissions.request.bind(chrome.permissions);
    window.addEventListener(
      'restore-permission-request',
      () => {
        chrome.permissions.request = original;
      },
      { once: true },
    );
    chrome.permissions.request = async (permissions) => {
      await fixture.recordPermissionRequest(permissions.origins ?? []);
      return false;
    };
  });
  await popup.locator('#send-window').click();
  await expect(popup.locator('#upload-status')).toContainText('nicht erlaubt');
  expect(requests).toEqual([['https://*/*', 'http://*/*']]);
  expect(uploads).toHaveLength(0);
  await popup.evaluate(() =>
    window.dispatchEvent(new Event('restore-permission-request')),
  );
  await popup.locator('#send-window').click();
  await expect(popup.locator('#web-access-note')).toBeHidden();
  await popup.evaluate(() => {
    chrome.permissions.request = async () => {
      throw new Error('Unexpected repeated permission request');
    };
  });
  await popup.locator('#send-window').click();
  await expect(popup.locator('#upload-status')).toContainText('Keine PDF-Tabs');
  await expect(popup.locator('#send-window')).toBeEnabled();
  expect(requests).toHaveLength(1);
  expect(uploads).toHaveLength(0);
  await ordinary.close();
});
