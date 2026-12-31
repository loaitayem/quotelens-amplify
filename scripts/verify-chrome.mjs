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
 *     8. Every figure typed is kept by every button that keeps, takes in or leaves
 *     9. The page stored from the browser holds no private figure, on the preview and on a link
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
    let askedBeforeLeaving = 0;
    cdp.on('Page.javascriptDialogOpening', () => {
      askedBeforeLeaving += 1;
      cdp.send('Page.handleJavaScriptDialog', { accept: true });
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
      document.getElementById('tab-btn-builder').click(); // the margin is in the page only where the studio works
      return { clientText, before, after: costs(mine()), decisions: mine().approvals.length, margin: document.getElementById('kpi-margin').textContent };
    })()`);
    assert.doesNotMatch(answer.clientText, /7,964\.50|55\.57%|Internal Delivery Cost|Projected Gross Profit|Healthy/);
    assert.equal(answer.after, answer.before);
    assert.equal(answer.decisions, 1);
    assert.equal(answer.margin, '55.57%');

    // 7. Every figure typed is found again. One quote: 37.5 h at 97.13 (cost 61.37), fixed 1,290.55 (cost 743.19)
    await cdp.evaluate(`(() => {
      window.pause = (ms = 120) => new Promise(r => setTimeout(r, ms));
      window.press = async (id) => { document.getElementById(id).click(); await pause(); };
      window.box = (row, what) => document.querySelector('[aria-label="Deliverable ' + row + ' ' + what + '"]');
      window.type = async (el, value) => { el.focus(); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); await pause(60); };
      window.toast = () => document.getElementById('toast-bar').textContent;
      window.kept = (code) => JSON.parse(localStorage.getItem('quotelens.v1.quotes')).filter(q => q.quoteCode === code)
        .map(q => [q.items[1].fixedBillCents, ...q.items.map(i => i.costUnknown ? 'not told' : i.costRateCents + i.fixedCostCents)].join(' '));
      window.freshQuote = async (code) => {
        await press('btn-new-quote');
        await press('btn-add-fixed');
        await type(document.getElementById('input-quote-code'), code);
        await type(box(1, 'hours'), '37.5'); await type(box(1, 'bill amount'), '97.13'); await type(box(1, 'internal cost'), '61.37');
        await type(box(2, 'bill amount'), '1290.55'); await type(box(2, 'internal cost'), '743.19');
        await press('btn-save-quote');
      };
      window.price = (value) => type(box(2, 'bill amount'), value);
      window.ownLink = async () => { await press('tab-btn-approval'); await press('btn-open-hash'); await press('tab-btn-builder'); };
    })()`);
    const typedThen = (code, steps) => cdp.evaluate(`(async () => {
      await freshQuote(${JSON.stringify(code)});
      ${steps}
      return { kept: kept(${JSON.stringify(code)}), box: box(2, 'bill amount')?.value, toast: toast(),
        asides: [...document.querySelectorAll('#saved-quotes-select option')].filter(o => o.textContent.startsWith('Not saved: ' + ${JSON.stringify(code)})).length };
    })()`);
    const COSTS = '6137 74319';
    const doors = {
      'Save, change, Save': "await price('1500'); await press('btn-save-quote');",
      'own link, change, Save': "await ownLink(); await price('1500'); await press('btn-save-quote');",
      'own link, change, Import': "await ownLink(); await price('1500'); await press('btn-import-shared');",
      'own link, change, Exit, Save': "await ownLink(); await price('1500'); await press('btn-exit-shared'); await press('btn-save-quote');",
      'own link, change, browser Back, Save': "await ownLink(); await price('1500'); history.back(); await pause(300); await press('btn-save-quote');",
      'own link, change, Sign': "await ownLink(); await price('1500'); document.getElementById('input-reviewer-name').value = 'By phone'; document.getElementById('approval-form').requestSubmit(); await pause();",
      'change, own link, Save': "await price('1500'); await ownLink(); await press('btn-save-quote');",
      'change, own link, another quote, back to it, Save': `await price('1500'); await ownLink(); await press('btn-new-quote');
        const list = document.getElementById('saved-quotes-select');
        list.value = [...list.options].find(o => o.textContent.startsWith('Not saved: '))?.value ?? ''; list.dispatchEvent(new Event('change')); await pause();
        await press('btn-save-quote');`,
    };
    for (const [n, [name, steps]] of Object.entries(doors).entries()) {
      const seen = await typedThen(`DOOR-${n + 1}`, steps);
      assert.deepEqual(seen.kept, [`150000 ${COSTS}`], `${name}: the typed price or a cost is lost`);
      assert.equal(seen.box, '1500.00', `${name}: the box shows another price`);
    }
    for (const [name, steps] of Object.entries({
      'change, template': `await price('1500'); document.querySelector('[data-template="data-audit"]').click(); await pause();`,
      'own link, change, + New': "await ownLink(); await price('1500'); await press('btn-new-quote');",
    })) {
      const seen = await typedThen(`LEFT-${name}`, steps);
      assert.equal(seen.asides, 1, `${name}: the typed price is gone`);
      assert.match(seen.toast, /are not saved/, `${name}: nothing says that the typed price is not saved`);
    }
    const costSent = await cdp.evaluate(`(async () => {
      await freshQuote('COST-1');
      await type(box(1, 'internal cost'), '70');
      await press('tab-btn-approval'); await press('btn-generate-link');
      const link = new URL(document.getElementById('share-link-output').value).hash;
      await press('btn-new-quote');
      location.hash = link; await pause(300);
      await press('btn-import-shared');
      return kept('COST-1');
    })()`);
    assert.deepEqual(costSent, ['129055 7000 74319'], 'The cost typed before sending is lost when the link is taken in');
    const twice = await cdp.evaluate(`(async () => {
      const list = document.getElementById('saved-quotes-select');
      const pick = async (start) => { list.value = [...list.options].find(o => o.textContent.startsWith(start)).value; list.dispatchEvent(new Event('change')); await pause(); };
      await freshQuote('TWO-1');
      await price('1500'); await press('btn-new-quote');
      await pick('TWO-1'); await price('1600'); await press('btn-save-quote');
      await pick('Not saved: TWO-1'); await press('btn-save-quote');
      const two = { kept: kept('TWO-1').sort(), toast: toast() };
      await freshQuote('OLDER-1');
      await press('tab-btn-approval'); await press('btn-generate-link');
      const link = new URL(document.getElementById('share-link-output').value).hash;
      await press('tab-btn-builder'); await price('1500'); await press('btn-save-quote');
      location.hash = link; await pause(300);
      await press('btn-generate-link'); await press('btn-exit-shared');
      const afterExit = box(2, 'bill amount').value;
      await freshQuote('ROUND-1');
      await type(document.getElementById('input-tax'), '60'); await type(box(1, 'hours'), '37.25');
      const notes = [document.getElementById('input-tax'), box(1, 'hours')].map(b => b.nextElementSibling?.textContent);
      document.querySelector('[data-template="data-audit"]').click(); await pause();
      const noteLeft = [...document.querySelectorAll('.amount-warning')].filter(n => !n.hidden).length;
      await freshQuote('MODE-1');
      const mode = async (value) => { const m = box(2, 'pricing mode'); m.value = value; m.dispatchEvent(new Event('change', { bubbles: true })); await pause(); };
      await price('0'); await mode('HOURLY'); await mode('FIXED'); await press('btn-save-quote');
      return { ...two, afterExit, notes, noteLeft, zeroPrice: [box(2, 'bill amount').value, box(2, 'internal cost').value] };
    })()`);
    assert.deepEqual(twice.kept, [`150000 ${COSTS}`, `160000 ${COSTS}`], 'A quote taken up again is saved over the newer one');
    assert.match(twice.toast, /^Saved as a second TWO-1\./, 'Nothing says that there are two now');
    assert.equal(twice.afterExit, '1500.00', 'Leaving an older link that was passed on brings back the older price');
    assert.deepEqual(twice.notes, ['The quote counts 50.', 'The quote counts 37.3.'], 'An amount is cut or rounded and nothing says so');
    assert.equal(twice.noteLeft, 0, 'A note about the quote before stands under a box of this one');
    assert.deepEqual(twice.zeroPrice, ['0.00', '743.19'], 'A price of 0 is replaced when the pricing mode is switched and back');
    const reviewed = await cdp.evaluate(`(async () => {
      document.querySelector('[data-template="brand-landing"]').click(); await pause();
      await press('btn-save-quote'); // as it is
      document.querySelector('[data-template="brand-landing"]').click(); await pause();
      await type(document.getElementById('input-client-name'), 'First Client'); await press('btn-save-quote');
      document.querySelector('[data-template="brand-landing"]').click(); await pause();
      await type(document.getElementById('input-client-name'), 'Second Client'); await press('btn-save-quote');
      await type(document.getElementById('input-discount'), '9,99');
      document.querySelector('[data-template="data-audit"]').click(); await pause();
      return { clients: JSON.parse(localStorage.getItem('quotelens.v1.quotes')).filter(q => q.quoteCode === 'QL-2026-103').map(q => q.clientName),
        unclear: document.querySelectorAll('[aria-invalid="true"]').length };
    })()`);
    assert.deepEqual(reviewed.clients, ['Second Client', 'First Client', 'Solstice Outdoor Gear'], 'A quote made from a template is saved over the one before');
    assert.equal(reviewed.unclear, 0, 'A clear amount still counts as unclear and holds back Save');

    // 8. The page as the browser stores it: with the figures while the studio works, without them for the client
    const PRIVATE = ['3,044.57', '743.19', '61.37', '38.5', '6137', '74319', '304457'];
    const holds = async () => {
      const { data } = await cdp.send('Page.captureSnapshot', { format: 'mhtml' });
      const file = Buffer.from(data.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
      const inPage = await cdp.evaluate(`document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map(i => ' ' + i.value).join('')`);
      const text = (file.split(/<body/i)[1] || '') + inPage.split('<body')[1].replace(/src="data:[^"]*"/g, '').replace(/#quote=[\w-]*/g, '');
      return PRIVATE.filter((figure) => text.replace(/[A-Za-z0-9+/_-]{60,}/g, '').includes(figure));
    };
    await cdp.evaluate(`(async () => { await freshQuote('PAGE-1'); await type(document.getElementById('input-target-margin'), '38.5'); await press('btn-save-quote'); })()`);
    assert.ok((await holds()).includes('3,044.57'), 'The search does not even find the cost while the studio works');
    await cdp.evaluate(`press('tab-btn-export')`);
    for (const format of ['csv', 'json']) {
      const file = await cdp.evaluate(`(async () => {
        document.querySelector('[data-export-format="${format}"]').click(); await pause();
        const plain = document.getElementById('export-preview').textContent;
        document.getElementById('export-include-costs').click(); await pause();
        const own = document.getElementById('export-preview').textContent;
        document.getElementById('export-include-costs').click(); await pause();
        return { plain, own };
      })()`);
      assert.deepEqual(PRIVATE.filter((figure) => file.plain.includes(figure)), [], `The ${format} file holds private figures without the tick`);
      assert.doesNotMatch(file.plain, /margin|internal cost|profit/i, `The ${format} file speaks of the margin without the tick`);
      assert.match(file.own, /3,044\.57|304457/, `The ${format} file with the tick lacks the costs`);
    }
    await cdp.evaluate(`(async () => { document.getElementById('export-include-costs').click(); await pause(); await press('tab-btn-approval'); })()`);
    assert.doesNotMatch(await cdp.evaluate('document.body.innerText'), /Gross Margin|Overrun|Internal cost:/i, 'The preview shows the margin on the screen');
    assert.deepEqual(await holds(), [], 'The stored preview holds private figures');
    await cdp.evaluate(`press('btn-generate-link')`);
    assert.deepEqual(await holds(), [], 'The stored preview holds private figures after Generate Link');
    await cdp.evaluate(`(async () => { await press('tab-btn-export'); await press('tab-btn-milestones');
      await type(document.querySelector('[aria-label="Milestone 1 split percent"]'), '40'); await press('tab-btn-approval'); })()`);
    assert.deepEqual(await holds(), [], 'The stored preview holds private figures while the splits are open');
    const openSplits = await cdp.evaluate(`(async () => {
      document.querySelector('[data-template="data-audit"]').click(); await pause();
      const list = document.getElementById('saved-quotes-select');
      list.value = [...list.options].find(o => o.textContent.startsWith('Not saved: PAGE-1')).value; list.dispatchEvent(new Event('change')); await pause();
      return ['client-preview-body', 'approval-history-list', 'kpi-total', 'approval-scope-hash', 'tamper-status-badge', 'client-preview-code'].map(id => document.getElementById(id).textContent).join('|');
    })()`);
    assert.equal(openSplits, '||—|—|—|PAGE-1', 'A quote with open splits shows the totals of the quote before');
    assert.deepEqual(await holds(), [], 'The stored preview holds private figures after a quote with open splits is taken up again');
    await cdp.evaluate(`(async () => { await press('tab-btn-milestones'); await type(document.querySelector('[aria-label="Milestone 1 split percent"]'), '50'); await ownLink(); })()`);
    assert.deepEqual(await holds(), [], 'The stored link page holds private figures');
    await cdp.evaluate(`(async () => { await type(document.querySelector('[aria-label="Milestone 1 split percent"]'), '30'); await press('btn-add-fixed'); })()`);
    assert.deepEqual(await holds(), [], 'A line added on the open link brings the costs into the page');
    assert.doesNotMatch(await cdp.evaluate(`document.querySelector('.tabs').innerText`), /margin/i, "The client's tabs speak of the margin");
    await cdp.send('Emulation.setEmulatedMedia', { media: 'print' });
    assert.doesNotMatch(await cdp.evaluate('document.body.innerText'), /Saved Quotes|Light Mode|Generate Link|Sign & Bind|Import Into|Generated tamper/, 'Buttons or messages are printed');
    await cdp.send('Emulation.setEmulatedMedia', { media: '' });
    const zero = await cdp.evaluate(`(async () => {
      await press('btn-exit-shared'); await freshQuote('HELD-1');
      await type(box(1, 'internal cost'), '61,37'); await press('btn-save-quote'); await press('tab-btn-approval'); await press('btn-generate-link');
      window.heldNotes = [...document.querySelectorAll('.amount-held')].map(n => n.textContent).join(' ');
      await press('tab-btn-builder'); await freshQuote('ZERO-1');
      await type(box(1, 'internal cost'), '0'); await type(box(2, 'internal cost'), '0'); await type(document.getElementById('input-target-margin'), '0');
      await press('btn-save-quote');
      return JSON.parse(localStorage.getItem('quotelens.v1.quotes')).find(q => q.quoteCode === 'ZERO-1').id;
    })()`);
    const heldNotes = await cdp.evaluate('heldNotes');
    assert.match(heldNotes, /Deliverable 1 internal cost is unclear/);
    assert.doesNotMatch(heldNotes, /61,37/, 'The note on the preview repeats a private figure');
    await cdp.send('Runtime.evaluate', { expression: '1', userGesture: true }); // browsers ask only people
    await cdp.send('Page.reload');
    await sleep(900);
    const zeros = await cdp.evaluate(`(async () => {
      const list = document.getElementById('saved-quotes-select');
      list.value = ${JSON.stringify(zero)}; list.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 200));
      return [document.querySelector('[aria-label="Deliverable 1 internal cost"]').value, document.getElementById('input-target-margin').value, document.getElementById('kpi-cost-sub').textContent];
    })()`);
    assert.equal(askedBeforeLeaving, 1, 'The page is reloaded without a question while typed figures are not saved');
    assert.deepEqual(zeros, ['0.00', '0', 'Internal cost: $0.00'], 'A cost of 0 does not come back as 0');

    // 9. Verify built dist/ under GitHub-Pages subpath (/quotelens-amplify/) + amplify.yml CSP
    await cdp.send('Page.navigate', { url: subpathUrl });
    await sleep(700);
    const subpathState = await cdp.evaluate(`(() => ({
      modeBadge: document.getElementById('mode-badge').textContent,
      kpiTotal: document.getElementById('kpi-total').textContent,
    }))()`);
    assert.ok(subpathState.modeBadge.includes('Local Demo Mode'));
    assert.ok(subpathState.kpiTotal.startsWith('$') && subpathState.kpiTotal !== '$0.00');

    // 10. Assert ZERO errors and ZERO external requests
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
        'figures-are-kept',
        'stored-page-has-no-private-figure',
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
