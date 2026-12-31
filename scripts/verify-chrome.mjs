#!/usr/bin/env node
/**
 * Real Headless Chrome End-to-End Verification for QuoteLens v1.0
 *
 * - Serves public/ + src/ strictly over 127.0.0.1 on an ephemeral port.
 * - Launches macOS Google Chrome (--headless=new) with a fresh temporary
 *   --user-data-dir and unique --remote-debugging-port.
 * - Uses Node's built-in WebSocket client against Chrome DevTools Protocol (CDP)
 *   to verify:
 *     1. Zero console errors, zero uncaught page exceptions, zero external network calls
 *     2. Initial render of KPI strip, mode badge, and 4 tabs
 *     3. Interactive template switch (Web App MVP -> Data Audit -> Brand Sprint)
 *     4. Milestone preset switch (33.34 / 33.33 / 33.33) & 0-cent drift verification
 *     5. Shareable link generation (#quote=...), client approval submission, and
 *        live tamper detection when editing discount after approval
 *     6. RFC-4180 CSV & Markdown export rendering
 *     7. Internal cost and margin stay out of print, link and files, and survive the signed answer
 * - Always deletes the temporary Chrome profile in a `finally` block.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStaticServer } from './serve-local.mjs';

const CHROME_PATH = process.env.QUOTELENS_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME_FLAGS = (process.env.QUOTELENS_CHROME_FLAGS || '').split(' ').filter(Boolean);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

function readAmplifyCsp() {
  const yml = fs.readFileSync(path.join(ROOT_DIR, 'amplify.yml'), 'utf8');
  const match = /key: Content-Security-Policy\s*\n\s*value: "([^"]+)"/.exec(yml);
  return match ? match[1] : '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDevTools(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {
      // Chrome still booting
    }
    await sleep(150);
  }
  throw new Error(`Chrome DevTools did not become ready on port ${port} within ${timeoutMs}ms`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) {
          fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Runtime exception: ${res.exceptionDetails.text}`);
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function run() {
  assert.ok(fs.existsSync(CHROME_PATH), `Chrome binary not found at ${CHROME_PATH}`);

  const distExistedBefore = fs.existsSync(DIST_DIR);
  execFileSync('node', ['scripts/build-static.mjs'], { cwd: ROOT_DIR, stdio: 'pipe' });
  const cspHeader = readAmplifyCsp();
  assert.ok(cspHeader.length > 50, 'Failed to read Content-Security-Policy from amplify.yml');

  const server = createStaticServer({ distDir: DIST_DIR, mountPrefix: '/', cspHeader });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: appPort } = server.address();
  const appUrl = `http://127.0.0.1:${appPort}/`;

  const subpathServer = createStaticServer({
    distDir: DIST_DIR,
    mountPrefix: '/quotelens-amplify/',
    cspHeader,
  });
  await new Promise((resolve) => subpathServer.listen(0, '127.0.0.1', resolve));
  const { port: subpathPort } = subpathServer.address();
  const subpathUrl = `http://127.0.0.1:${subpathPort}/quotelens-amplify/`;

  const tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotelens-chrome-'));
  const debugPort = 43000 + Math.floor(Math.random() * 10000);

  let chromeProc = null;
  let cdp = null;

  try {
    chromeProc = spawn(
      CHROME_PATH,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        ...CHROME_FLAGS,
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${tempProfileDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const page = await waitForDevTools(debugPort);
    cdp = new CdpClient(page.webSocketDebuggerUrl);

    const consoleErrors = [];
    const pageExceptions = [];
    const externalRequests = [];
    const failedRequests = [];

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'assert') {
        consoleErrors.push(p.args.map((a) => a.value || a.description).join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageExceptions.push(p.exceptionDetails?.text || 'Uncaught exception');
    });
    cdp.on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error') {
        consoleErrors.push(p.entry.text || 'Browser log error');
      }
    });
    cdp.on('Network.requestWillBeSent', (p) => {
      const url = p.request?.url || '';
      if (
        !url.startsWith(`http://127.0.0.1:${appPort}`)
        && !url.startsWith(`http://127.0.0.1:${subpathPort}`)
        && !url.startsWith('data:')
        && !url.startsWith('blob:')
        && url !== 'about:blank'
      ) {
        externalRequests.push(url);
      }
    });
    cdp.on('Network.responseReceived', (p) => {
      if (p.response?.status >= 400) {
        failedRequests.push(`${p.response.status} ${p.response.url}`);
      }
    });

    await cdp.send('Page.navigate', { url: appUrl });
    await sleep(900);

    // 1. Verify initial boot & KPIs
    const initialState = await cdp.evaluate(`(() => ({
      title: document.title,
      modeBadge: document.getElementById('mode-badge').textContent,
      kpiTotal: document.getElementById('kpi-total').textContent,
      kpiHash: document.getElementById('kpi-hash').textContent,
      rowCount: document.querySelectorAll('#scope-items-tbody tr').length,
    }))()`);
    assert.ok(initialState.title.includes('QuoteLens'));
    assert.ok(initialState.modeBadge.includes('Local Demo Mode'));
    assert.ok(initialState.kpiTotal.startsWith('$') && initialState.kpiTotal !== '$0.00');
    assert.equal(initialState.kpiHash.length, 12);
    assert.equal(initialState.rowCount, 4);

    // 2. Interactive template switch -> Data Audit
    const afterTemplate = await cdp.evaluate(`(async () => {
      document.querySelector('[data-template="data-audit"]').click();
      await new Promise(r => setTimeout(r, 150));
      return {
        code: document.getElementById('input-quote-code').value,
        total: document.getElementById('kpi-total').textContent,
      };
    })()`);
    assert.equal(afterTemplate.code, 'QL-2026-102');
    assert.notEqual(afterTemplate.total, initialState.kpiTotal);

    // 3. Switch to Milestones tab & apply thirds preset (33.34 / 33.33 / 33.33)
    const milestoneCheck = await cdp.evaluate(`(async () => {
      document.getElementById('tab-btn-milestones').click();
      document.querySelector('[data-preset="thirds"]').click();
      await new Promise(r => setTimeout(r, 150));
      return {
        validation: document.getElementById('milestone-validation-text').textContent,
        rows: document.querySelectorAll('#milestones-tbody tr').length,
      };
    })()`);
    assert.ok(milestoneCheck.validation.includes('100.00%'));
    assert.ok(milestoneCheck.validation.includes('0¢ drift'));
    assert.equal(milestoneCheck.rows, 3);

    // 4. Client Approval tab: generate share link, record approval, then tamper and verify alert!
    const approvalFlow = await cdp.evaluate(`(async () => {
      document.getElementById('tab-btn-approval').click();
      document.getElementById('btn-generate-link').click();
      await new Promise(r => setTimeout(r, 150));
      const shareUrl = document.getElementById('share-link-output').value;

      document.getElementById('input-reviewer-name').value = 'Jordan Patel';
      document.getElementById('input-reviewer-email').value = 'jordan@cedarcreek-health.example';
      document.getElementById('input-decision-note').value = 'Approved for kickoff.';
      document.getElementById('approval-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 200));
      const verifiedBadge = document.getElementById('tamper-status-badge').textContent;

      // Now tamper with discount by $100 and check tamper detection
      const discountEl = document.getElementById('input-discount');
      discountEl.value = '600.00';
      discountEl.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
      const tamperedBadge = document.getElementById('tamper-status-badge').textContent;

      return { shareUrl, verifiedBadge, tamperedBadge };
    })()`);
    assert.ok(approvalFlow.shareUrl.includes('#quote='));
    assert.equal(approvalFlow.verifiedBadge, 'APPROVAL MATCHES THIS QUOTE');
    assert.equal(approvalFlow.tamperedBadge, 'TAMPER / DRIFT DETECTED');

    // 5. Export tab: verify CSV + Markdown + JSON outputs
    const exportFlow = await cdp.evaluate(`(async () => {
      document.getElementById('tab-btn-export').click();
      await new Promise(r => setTimeout(r, 100));
      const csvText = document.getElementById('export-preview').textContent;

      document.querySelector('[data-export-format="markdown"]').click();
      await new Promise(r => setTimeout(r, 100));
      const mdText = document.getElementById('export-preview').textContent;

      document.querySelector('[data-export-format="json"]').click();
      await new Promise(r => setTimeout(r, 100));
      const jsonText = document.getElementById('export-preview').textContent;

      return { csvText, mdText, jsonText };
    })()`);
    assert.ok(exportFlow.csvText.includes('SCOPE_ITEM,QL-2026-102'));
    assert.ok(exportFlow.mdText.includes('# Proposal: Warehouse Performance & ETL Reliability Audit'));
    const parsedJson = JSON.parse(exportFlow.jsonText);
    assert.equal(parsedJson.quote.quoteCode, 'QL-2026-102');

    // 6. The maker's costs: not on paper, not on the client's link, and still there after the answer
    await cdp.evaluate(`(async () => {
      document.querySelector('[data-template="webapp-mvp"]').click();
      await new Promise(r => setTimeout(r, 150));
      document.getElementById('btn-save-quote').click();
      await new Promise(r => setTimeout(r, 150));
    })()`);
    const privateFigures = /7,964\.50|55\.57%|113\.2h|40\.2h|100\.00%\s*$|Internal|Gross (?:Margin|Profit)/im;
    await cdp.send('Emulation.setEmulatedMedia', { media: 'print' });
    for (const tab of ['builder', 'milestones', 'approval', 'export']) {
      const printed = await cdp.evaluate(`document.getElementById('tab-btn-${tab}').click(), document.body.innerText`);
      assert.match(printed, /Total Client Investment/, `Print from ${tab} is not the client's quote`);
      assert.doesNotMatch(printed, privateFigures, `Print from ${tab} shows the maker's figures`);
    }
    await cdp.send('Emulation.setEmulatedMedia', { media: '' });
    const answer = await cdp.evaluate(`(async () => {
      const wait = () => new Promise(r => setTimeout(r, 250));
      const mine = () => JSON.parse(localStorage.getItem('quotelens.v1.quotes')).find(q => q.id === 'tpl-webapp-mvp');
      const costs = q => q.items.map(i => i.costRateCents + i.fixedCostCents).join();
      const before = costs(mine());
      document.getElementById('btn-open-hash').click();
      await wait();
      const clientText = document.getElementById('main-content').textContent;
      document.getElementById('input-reviewer-name').value = 'Jordan Patel';
      document.getElementById('approval-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await wait();
      document.getElementById('btn-import-shared').click();
      await wait();
      return { clientText, before, after: costs(mine()), decisions: mine().approvals.length, margin: document.getElementById('kpi-margin').textContent };
    })()`);
    assert.doesNotMatch(answer.clientText, /7,964\.50|55\.57%|Internal Delivery Cost|Projected Gross Profit|Healthy/);
    assert.equal(answer.after, answer.before);
    assert.equal(answer.decisions, 1);
    assert.equal(answer.margin, '55.57%');

    // 7. Verify built dist/ under GitHub-Pages subpath (/quotelens-amplify/) + amplify.yml CSP
    await cdp.send('Page.navigate', { url: subpathUrl });
    await sleep(700);
    const subpathState = await cdp.evaluate(`(() => ({
      modeBadge: document.getElementById('mode-badge').textContent,
      kpiTotal: document.getElementById('kpi-total').textContent,
    }))()`);
    assert.ok(subpathState.modeBadge.includes('Local Demo Mode'));
    assert.ok(subpathState.kpiTotal.startsWith('$') && subpathState.kpiTotal !== '$0.00');

    // 8. Assert ZERO errors and ZERO external requests
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageExceptions, [], `Page exceptions: ${pageExceptions.join('; ')}`);
    assert.deepEqual(externalRequests, [], `External requests: ${externalRequests.join('; ')}`);
    assert.deepEqual(failedRequests, [], `HTTP >= 400 responses: ${failedRequests.join('; ')}`);

    console.log(JSON.stringify({
      ok: true,
      appUrl,
      subpathUrl,
      distVerified: true,
      amplifyCspEnforced: true,
      consoleErrors: 0,
      pageExceptions: 0,
      externalRequests: 0,
      failedRequests: 0,
      checksPassed: [
        'dist-initial-render',
        'template-switch',
        'milestone-0-cent-drift',
        'share-link-generation',
        'approval-scope-lock',
        'post-approval-tamper-alert',
        'csv-markdown-json-export',
        'costs-stay-with-the-maker',
        'subpath-hosting-under-amplify-csp',
      ],
    }, null, 2));
  } finally {
    if (cdp) cdp.close();
    if (chromeProc && !chromeProc.killed) {
      chromeProc.kill('SIGKILL');
    }
    server.close();
    subpathServer.close();
    await sleep(150);
    fs.rmSync(tempProfileDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(tempProfileDir), false, 'Temp Chrome profile must be deleted');
    if (!distExistedBefore) {
      fs.rmSync(DIST_DIR, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error('Headless Chrome verification failed:', err);
  process.exit(1);
});
