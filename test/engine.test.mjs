import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  allocateMilestones,
  calculateQuote,
  computeLineItem,
  formatBps,
  formatCents,
  formatHoursTenths,
  parseDollarsToCents,
  parseHoursToTenths,
  parsePercentToBps,
  roundHalfUpDiv,
} from '../src/engine/quote-math.mjs';
import {
  buildScopeLockPayload,
  canonicalStringify,
  computeScopeHash,
  decodeShareHash,
  encodeBase64Url,
  encodeShareHash,
  exportQuoteToCanonicalJson,
  exportQuoteToCsv,
  exportQuoteToMarkdown,
  neutralizeCsvCell,
  sha256Hex,
  sha256PureJsHex,
  verifyApprovalReceipt,
} from '../src/engine/share-codec.mjs';
import {
  createMemoryStorage,
  createQuoteStore,
  detectAmplifyOutputs,
} from '../src/engine/amplify-adapter.mjs';
import {
  createBlankQuote,
  getTemplateByKey,
  getTemplates,
} from '../src/engine/templates.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeSampleQuote(overrides = {}) {
  return {
    id: 'q-unit-1',
    quoteCode: 'QL-UNIT-001',
    title: 'API Integration Sprint',
    clientName: 'Acme Test Corp',
    clientEmail: 'ap@acme-test.example',
    currency: 'USD',
    contingencyBps: 1000,
    discountCents: 10000,
    taxBps: 825,
    targetMarginBps: 4500,
    status: 'DRAFT',
    items: [
      {
        id: 'i1',
        name: 'Backend API Design',
        category: 'Engineering',
        pricingMode: 'HOURLY',
        hoursTenths: 100,
        billRateCents: 15000,
        costRateCents: 7000,
        fixedBillCents: 0,
        fixedCostCents: 0,
      },
      {
        id: 'i2',
        name: 'Deployment Checklist',
        category: 'Launch',
        pricingMode: 'FIXED',
        hoursTenths: 0,
        billRateCents: 0,
        costRateCents: 0,
        fixedBillCents: 50000,
        fixedCostCents: 20000,
      },
    ],
    milestones: [
      { id: 'm1', label: 'Deposit', dueTrigger: 'Kickoff', percentBps: 4000 },
      { id: 'm2', label: 'Midpoint', dueTrigger: 'Staging', percentBps: 3000 },
      { id: 'm3', label: 'Final', dueTrigger: 'Launch', percentBps: 3000 },
    ],
    approvals: [],
    ...overrides,
  };
}

test('01. parseDollarsToCents parses decimals strictly without IEEE-754 drift', () => {
  assert.equal(parseDollarsToCents('19.99'), 1999);
  assert.equal(parseDollarsToCents('$1,250.50'), 125050);
  assert.equal(parseDollarsToCents('100.005'), 10001);
  assert.equal(parseDollarsToCents('100.004'), 10000);
  assert.equal(parseDollarsToCents('.5'), 50);
  assert.equal(parseDollarsToCents(''), 0);
  assert.equal(parseDollarsToCents('-12.34', { allowNegative: true }), -1234);
  assert.throws(() => parseDollarsToCents('-5.00'), RangeError);
  assert.throws(() => parseDollarsToCents(Number.NaN), RangeError);
  assert.throws(() => parseDollarsToCents('abc'), RangeError);
});

test('02. parsePercentToBps and parseHoursToTenths convert cleanly to safe integers', () => {
  assert.equal(parsePercentToBps('8.25'), 825);
  assert.equal(parsePercentToBps('33.34%'), 3334);
  assert.equal(parsePercentToBps('100'), 10000);
  assert.equal(parseHoursToTenths('12.5'), 125);
  assert.equal(parseHoursToTenths('8'), 80);
  assert.equal(parseHoursToTenths('0.25'), 3);
});

test('03. roundHalfUpDiv performs exact BigInt half-up division and guards zero', () => {
  assert.equal(roundHalfUpDiv(5, 2), 3);
  assert.equal(roundHalfUpDiv(4, 2), 2);
  assert.equal(roundHalfUpDiv(1, 2), 1);
  assert.equal(roundHalfUpDiv(-5, 2), -3);
  assert.equal(roundHalfUpDiv(3, 6), 1);
  assert.equal(roundHalfUpDiv(2, 6), 0);
  assert.throws(() => roundHalfUpDiv(10, 0), RangeError);
});

test('04. deterministic formatters format cents, basis points, and hours', () => {
  assert.equal(formatCents(123456, 'USD'), '$1,234.56');
  assert.equal(formatCents(-505, 'USD'), '-$5.05');
  assert.equal(formatCents(9900, 'EUR'), 'EUR 99.00');
  assert.equal(formatBps(4525), '45.25%');
  assert.equal(formatBps(-150), '-1.50%');
  assert.equal(formatHoursTenths(185), '18.5h');
});

test('05. computeLineItem handles HOURLY and FIXED items and rejects unknown modes', () => {
  const hourly = computeLineItem({
    id: 'h1',
    name: 'Build',
    category: 'Eng',
    pricingMode: 'HOURLY',
    hoursTenths: 125, // 12.5h
    billRateCents: 15500, // $155/h -> $1,937.50
    costRateCents: 7500, // $75/h -> $937.50
  });
  assert.equal(hourly.billCents, 193750);
  assert.equal(hourly.costCents, 93750);
  assert.equal(hourly.grossProfitCents, 100000);
  assert.equal(hourly.marginBps, 5161);

  const fixed = computeLineItem({
    id: 'f1',
    name: 'Audit',
    category: 'Advisory',
    pricingMode: 'FIXED',
    fixedBillCents: 200000,
    fixedCostCents: 80000,
  });
  assert.equal(fixed.billCents, 200000);
  assert.equal(fixed.costCents, 80000);
  assert.equal(fixed.marginBps, 6000);

  assert.throws(() => computeLineItem({ pricingMode: 'DAILY' }), RangeError);
});

test('06. allocateMilestones guarantees 0-cent drift across awkward splits and totals', () => {
  const cases = [
    { total: 100001, bps: [4000, 3000, 3000], expected: [40000, 30000, 30001] },
    { total: 99999, bps: [5000, 5000], expected: [49999, 50000] },
    { total: 100, bps: [3334, 3333, 3333], expected: [33, 33, 34] },
    { total: 1, bps: [3334, 3333, 3333], expected: [0, 0, 1] },
    { total: 0, bps: [5000, 5000], expected: [0, 0] },
    { total: 1789133, bps: [4000, 3000, 3000], expected: [715653, 536739, 536741] },
  ];

  for (const tc of cases) {
    const out = allocateMilestones(
      tc.total,
      tc.bps.map((percentBps, i) => ({ label: `M${i + 1}`, percentBps })),
    );
    assert.deepEqual(out.map((m) => m.amountCents), tc.expected);
    assert.equal(out.reduce((acc, m) => acc + m.amountCents, 0), tc.total);
    assert.equal(out[out.length - 1].cumulativeCents, tc.total);
  }
});

test('07. allocateMilestones rejects invalid split totals and empty arrays', () => {
  assert.throws(() => allocateMilestones(10000, []), RangeError);
  assert.throws(
    () => allocateMilestones(10000, [
      { label: 'A', percentBps: 5000 },
      { label: 'B', percentBps: 4999 },
    ]),
    RangeError,
  );
  assert.throws(
    () => allocateMilestones(10000, [
      { label: 'A', percentBps: 6000 },
      { label: 'B', percentBps: 5000 },
    ]),
    RangeError,
  );
});

test('08. allocateMilestones assigns remainder to last non-zero milestone when trailing is 0%', () => {
  const out = allocateMilestones(101, [
    { label: 'M1', percentBps: 5000 },
    { label: 'M2', percentBps: 5000 },
    { label: 'M3', percentBps: 0 },
  ]);
  assert.deepEqual(out.map((m) => m.amountCents), [50, 51, 0]);
  assert.equal(out[1].remainderAppliedCents, 1);
  assert.equal(out[2].remainderAppliedCents, 0);
});

test('09. calculateQuote applies discount BEFORE tax and clamps over-discounts', () => {
  // Base = $1,500 + $500 = $2,000 (200000c)
  // Contingency 10% = $200 (20000c) -> preDiscount = $2,200 (220000c)
  // Discount = $100 (10000c) -> discountedSubtotal = $2,100 (210000c)
  // Tax 8.25% of 210000 = 17325c ($173.25) -> total = 227325c ($2,273.25)
  const q = makeSampleQuote();
  const c = calculateQuote(q);
  assert.equal(c.baseBillCents, 200000);
  assert.equal(c.contingencyCents, 20000);
  assert.equal(c.preDiscountSubtotalCents, 220000);
  assert.equal(c.appliedDiscountCents, 10000);
  assert.equal(c.discountedSubtotalCents, 210000);
  assert.equal(c.taxCents, 17325);
  assert.equal(c.totalCents, 227325);
  assert.equal(c.milestoneSumCents, c.totalCents);

  // Over-discount clamping: discount > preDiscountSubtotal clamps cleanly to $0 total
  const clamped = calculateQuote(makeSampleQuote({ discountCents: 9999999 }));
  assert.equal(clamped.appliedDiscountCents, 220000);
  assert.equal(clamped.discountedSubtotalCents, 0);
  assert.equal(clamped.taxCents, 0);
  assert.equal(clamped.totalCents, 0);
});

test('10. calculateQuote computes gross margin strictly on ex-tax net revenue', () => {
  const zeroTax = calculateQuote(makeSampleQuote({ taxBps: 0 }));
  const highTax = calculateQuote(makeSampleQuote({ taxBps: 2000 }));
  assert.equal(zeroTax.grossProfitCents, highTax.grossProfitCents);
  assert.equal(zeroTax.grossMarginBps, highTax.grossMarginBps);
  assert.ok(highTax.totalCents > zeroTax.totalCents);
});

test('11. calculateQuote computes break-even hours, overrun buffer, and health tiers', () => {
  const healthy = calculateQuote(makeSampleQuote({ targetMarginBps: 4500 }));
  assert.equal(healthy.healthStatus, 'HEALTHY');
  assert.equal(healthy.meetsTargetMargin, true);
  assert.ok(healthy.breakEvenHoursTenths > 0);
  assert.ok(healthy.overrunBufferHoursTenths > 0);

  // Gross margin on sample quote: net 210000, cost 90000 -> profit 120000 -> 5714 bps
  const watch = calculateQuote(makeSampleQuote({ targetMarginBps: 6000 }));
  assert.equal(watch.healthStatus, 'WATCH');

  const atRisk = calculateQuote(makeSampleQuote({ targetMarginBps: 7000 }));
  assert.equal(atRisk.healthStatus, 'AT_RISK');
});

test('12. all 3 built-in templates and blank quote pass exact-cent invariants', () => {
  const all = [...getTemplates(), createBlankQuote()];
  assert.equal(all.length, 4);
  for (const tpl of all) {
    const c = calculateQuote(tpl);
    assert.ok(c.totalCents > 0);
    assert.equal(c.milestoneSumCents, c.totalCents);
    assert.ok(tpl.clientEmail.endsWith('.example'));
  }
  assert.equal(getTemplateByKey('data-audit').quoteCode, 'QL-2026-102');
});

test('13. canonicalStringify is deterministic regardless of key insertion order', () => {
  const a = { z: 1, a: { d: 4, b: [3, { y: 2, x: 1 }] }, undef: undefined };
  const b = { a: { b: [3, { x: 1, y: 2 }], d: 4 }, z: 1 };
  assert.equal(canonicalStringify(a), canonicalStringify(b));
  assert.equal(canonicalStringify(a), '{"a":{"b":[3,{"x":1,"y":2}],"d":4},"z":1}');
});

test('14. sha256Hex matches RFC 6234 vectors and pure-JS fallback matches WebCrypto', async () => {
  const emptyVec = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const abcVec = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(await sha256Hex(''), emptyVec);
  assert.equal(await sha256Hex('abc'), abcVec);
  assert.equal(sha256PureJsHex(new TextEncoder().encode('')), emptyVec);
  assert.equal(sha256PureJsHex(new TextEncoder().encode('abc')), abcVec);

  const sampleText = 'QuoteLens scope lock payload with unicode — €1,250.00';
  assert.equal(
    await sha256Hex(sampleText),
    sha256PureJsHex(new TextEncoder().encode(sampleText)),
  );
});

test('15. computeScopeHash ignores private internal cost edits and approval history', async () => {
  const q1 = makeSampleQuote();
  const q2 = makeSampleQuote({
    items: [
      { ...q1.items[0], costRateCents: 9900 },
      { ...q1.items[1], fixedCostCents: 45000 },
    ],
    approvals: [{ decision: 'APPROVED', reviewerName: 'Taylor', scopeHash: 'abc' }],
  });
  assert.equal(await computeScopeHash(q1), await computeScopeHash(q2));
  const lockPayload = buildScopeLockPayload(q1);
  assert.equal('costRateCents' in lockPayload.items[0], false);
  assert.equal('fixedCostCents' in lockPayload.items[1], false);
});

test('16. computeScopeHash changes on 1-cent price change, text edit, or milestone change', async () => {
  const base = makeSampleQuote();
  const baseHash = await computeScopeHash(base);

  const plusOneCent = makeSampleQuote({
    items: [
      base.items[0],
      { ...base.items[1], fixedBillCents: base.items[1].fixedBillCents + 1 },
    ],
  });
  const renamed = makeSampleQuote({ title: 'API Integration Sprint v2' });
  const shiftedMs = makeSampleQuote({
    milestones: [
      { ...base.milestones[0], percentBps: 5000 },
      { ...base.milestones[1], percentBps: 2500 },
      { ...base.milestones[2], percentBps: 2500 },
    ],
  });

  assert.notEqual(await computeScopeHash(plusOneCent), baseHash);
  assert.notEqual(await computeScopeHash(renamed), baseHash);
  assert.notEqual(await computeScopeHash(shiftedMs), baseHash);
});

test('17. verifyApprovalReceipt validates untouched quote and flags post-approval tamper', async () => {
  const q = makeSampleQuote();
  const signedHash = await computeScopeHash(q);
  const receipt = {
    decision: 'APPROVED',
    reviewerName: 'Jordan Patel',
    scopeHash: signedHash,
  };

  const validRes = await verifyApprovalReceipt(q, receipt);
  assert.equal(validRes.valid, true);
  assert.equal(validRes.reason, 'SCOPE_LOCK_MATCH');

  const tamperedQuote = makeSampleQuote({ discountCents: q.discountCents - 100 });
  const tamperedRes = await verifyApprovalReceipt(tamperedQuote, receipt);
  assert.equal(tamperedRes.valid, false);
  assert.equal(tamperedRes.reason, 'SCOPE_MODIFIED_AFTER_APPROVAL');
});

test('18. encodeShareHash / decodeShareHash round-trips cleanly and strips studio costs', async () => {
  const q = makeSampleQuote();
  const { hash, scopeHash } = await encodeShareHash(q);
  assert.ok(hash.startsWith('#quote='));
  assert.equal(scopeHash.length, 64);

  const decoded = await decodeShareHash(hash);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.integrityValid, true);
  assert.equal(decoded.recomputedScopeHash, scopeHash);
  assert.equal(decoded.quote.items[0].costRateCents, 0);
  assert.equal(decoded.quote.items[1].fixedCostCents, 0);
  assert.equal(decoded.computed.totalCents, calculateQuote(q).totalCents);
});

test('19. decodeShareHash flags tampered envelopes and rejects malformed tokens', async () => {
  const q = makeSampleQuote();
  const { scopeHash } = await encodeShareHash(q);
  const tamperedQuote = makeSampleQuote({ title: 'Secretly Inflated Scope' });
  const forgedToken = encodeBase64Url(JSON.stringify({
    v: 1,
    scopeHash,
    quote: tamperedQuote,
  }));

  const forged = await decodeShareHash(`#quote=${forgedToken}`);
  assert.equal(forged.ok, true);
  assert.equal(forged.integrityValid, false);
  assert.equal(forged.error, 'TAMPER_DETECTED');

  const bad = await decodeShareHash('#quote=%%%invalid%%%');
  assert.equal(bad.ok, false);
});

test('20. neutralizeCsvCell blocks formula operators including whitespace and UTF-8 BOM bypasses', () => {
  assert.equal(neutralizeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"` );
  assert.equal(neutralizeCsvCell('+1+1'), "'+1+1");
  assert.equal(neutralizeCsvCell('-100'), "'-100");
  assert.equal(neutralizeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(neutralizeCsvCell('\t=2+2'), "'\t=2+2");
  assert.equal(neutralizeCsvCell('\r=2+2'), `"'` + '\r=2+2"');
  assert.equal(neutralizeCsvCell('   =HYPERLINK("x")'), `"'   =HYPERLINK(""x"")"`);
  assert.equal(neutralizeCsvCell('\uFEFF=1+1'), "'\uFEFF=1+1");
  assert.equal(neutralizeCsvCell('Normal, "Quoted" Text'), '"Normal, ""Quoted"" Text"');
});

test('21. exportQuoteToCsv outputs RFC-4180 CRLF CSV with formula neutralization', () => {
  const q = makeSampleQuote({
    title: '=SUM(A1:A9), Launch "Phase 1"',
    clientName: '\uFEFF+EvilCorp',
  });
  const csv = exportQuoteToCsv(q, calculateQuote(q), 'deadbeef');
  assert.ok(csv.includes('\r\n'));
  assert.ok(csv.includes(`"'=SUM(A1:A9), Launch ""Phase 1"""`));
  assert.ok(csv.includes("'\uFEFF+EvilCorp"));
  assert.ok(csv.includes('SHA-256 deadbeef'));
});

test('22. exportQuoteToMarkdown outputs client-ready proposal without internal studio costs', () => {
  const q = makeSampleQuote();
  const computed = calculateQuote(q);
  const md = exportQuoteToMarkdown(q, computed, 'a'.repeat(64), '#quote=abc123');
  assert.ok(md.includes('# Proposal: API Integration Sprint'));
  assert.ok(md.includes('## 3. Deposit & Milestone Payment Schedule'));
  assert.ok(md.includes('0¢ drift'));
  assert.ok(md.includes('#quote=abc123'));
  assert.equal(md.includes('$70.00'), false); // internal hourly cost rate excluded
  assert.equal(md.includes('$200.00') && md.includes('Internal Cost'), false);
});

test('23. exportQuoteToCanonicalJson emits valid JSON with exact totals and scopeHash', () => {
  const q = makeSampleQuote();
  const computed = calculateQuote(q);
  const jsonText = exportQuoteToCanonicalJson(q, computed, 'b'.repeat(64));
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.scopeHash, 'b'.repeat(64));
  assert.equal(parsed.computed.totalCents, computed.totalCents);
  assert.equal(parsed.computed.milestoneSumCents, computed.totalCents);
});

test('24. createQuoteStore operates cleanly in zero-auth LOCAL_DEMO mode with CRUD + approvals', async () => {
  const store = createQuoteStore({
    storage: createMemoryStorage(),
    seedQuotes: getTemplates(),
  });
  const info = store.getModeInfo();
  assert.equal(info.mode, 'LOCAL_DEMO');
  assert.equal(info.freeTierEstimateUsd, 0);
  assert.equal(info.requiresAuth, false);

  const initial = await store.listQuotes();
  assert.equal(initial.length, 3);

  const saved = await store.saveQuote(makeSampleQuote());
  assert.equal(saved.scopeHash.length, 64);
  const fetched = await store.getQuote(saved.id);
  assert.equal(fetched.quoteCode, 'QL-UNIT-001');

  const { quote: approved, approval } = await store.recordApproval(fetched, {
    reviewerName: 'Morgan Lee',
    reviewerEmail: 'morgan@acme-test.example',
    decision: 'APPROVED',
    note: 'Cleared for kickoff.',
  });
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.approvals.length, 1);
  assert.equal(approval.scopeHash, saved.scopeHash);

  const deleted = await store.deleteQuote(saved.id);
  assert.equal(deleted, true);
  assert.equal(await store.getQuote(saved.id), null);
});

test('25. createQuoteStore switches to AMPLIFY_CLOUD mode when Amplify outputs + client are present', async () => {
  const cloudDb = new Map();
  const approvalLog = [];
  const mockClient = {
    models: {
      Quote: {
        async list() { return { data: Array.from(cloudDb.values()) }; },
        async get({ id }) { return { data: cloudDb.get(id) || null }; },
        async create(rec) { cloudDb.set(rec.id, rec); return { data: rec }; },
        async update(rec) { cloudDb.set(rec.id, rec); return { data: rec }; },
        async delete({ id }) { cloudDb.delete(id); return { data: { id } }; },
      },
      ApprovalRecord: {
        async create(rec) { approvalLog.push(rec); return { data: rec }; },
      },
    },
  };

  const store = createQuoteStore({
    amplifyOutputs: { data: { url: 'appsync-mock.local' } },
    amplifyClient: mockClient,
  });
  assert.equal(store.getModeInfo().mode, 'AMPLIFY_CLOUD');
  assert.equal(store.getModeInfo().requiresAuth, true);

  const saved = await store.saveQuote(makeSampleQuote());
  assert.equal((await store.listQuotes()).length, 1);
  await store.recordApproval(saved, { reviewerName: 'Alex Chen', decision: 'APPROVED' });
  assert.equal(approvalLog.length, 1);
  await store.deleteQuote(saved.id);
  assert.equal((await store.listQuotes()).length, 0);
});

test('26. detectAmplifyOutputs handles LOCAL_DEMO static config and live Amplify outputs', async () => {
  const localRes = await detectAmplifyOutputs(async () => ({
    ok: true,
    async json() { return { mode: 'LOCAL_DEMO', data: null }; },
  }));
  assert.equal(localRes, null);

  const cloudRes = await detectAmplifyOutputs(async () => ({
    ok: true,
    async json() { return { data: { url: 'appsync-endpoint.example' } }; },
  }));
  assert.equal(cloudRes.data.url, 'appsync-endpoint.example');
});

test('27. Amplify Gen 2 config, submission rules, and security hygiene invariants hold', () => {
  const backendTs = fs.readFileSync(path.join(rootDir, 'amplify/backend.ts'), 'utf8');
  const authTs = fs.readFileSync(path.join(rootDir, 'amplify/auth/resource.ts'), 'utf8');
  const dataTs = fs.readFileSync(path.join(rootDir, 'amplify/data/resource.ts'), 'utf8');
  const amplifyYml = fs.readFileSync(path.join(rootDir, 'amplify.yml'), 'utf8');
  const article = fs.readFileSync(path.join(rootDir, 'BUILDER-CENTER-ARTICLE.md'), 'utf8');
  const script = fs.readFileSync(path.join(rootDir, 'DEMO-VIDEO-SCRIPT.md'), 'utf8');
  const license = fs.readFileSync(path.join(rootDir, 'LICENSE'), 'utf8');

  assert.ok(backendTs.includes('defineBackend'));
  assert.ok(authTs.includes('defineAuth') && authTs.includes('email: true'));
  assert.ok(dataTs.includes('Quote:') && dataTs.includes('ScopeItem:') && dataTs.includes('Milestone:') && dataTs.includes('ApprovalRecord:'));
  assert.ok(dataTs.includes('allow.owner()') && dataTs.includes('allow.publicApiKey()'));
  assert.ok(amplifyYml.includes('baseDirectory: dist'));
  assert.ok(license.includes('MIT License'));

  // Mandatory Amplify Your Ideas article checks
  const wordCount = article.trim().split(/\s+/).length;
  assert.ok(wordCount >= 650, `Expected >= 650 words in BUILDER-CENTER-ARTICLE.md, got ${wordCount}`);
  assert.ok(article.includes('#commercial-potential'));
  assert.ok(article.includes('[LIVE_AMPLIFY_URL]'));
  assert.ok(article.includes('[YOUTUBE_DEMO_URL]'));
  assert.ok(article.includes('$0.00/mo'));
  assert.ok(article.includes('AWS Agent Toolkit'));

  // Mandatory demo video script checks
  assert.ok(script.includes('AWS Amplify your Ideas Competition'));
  assert.ok(script.includes('#AWSAmplifyCompetition'));

  // Strict security hygiene in public/ and src/
  const codeFiles = [
    'public/index.html',
    'public/styles.css',
    'public/app.mjs',
    'src/engine/quote-math.mjs',
    'src/engine/share-codec.mjs',
    'src/engine/amplify-adapter.mjs',
    'src/engine/templates.mjs',
  ];
  for (const rel of codeFiles) {
    const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.equal(/https?:\/\//i.test(text), false, `Found external URL in ${rel}`);
    assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\beval\s*\(|new\s+Function\b/.test(text), false, `Found unsafe DOM/eval sink in ${rel}`);
  }
});

test('28. neutralizeCsvCell blocks Unicode C1/zero-width/separator bypasses while keeping exact -$100.00 clean', () => {
  for (const prefix of ['\u007f', '\u0085', '\u009f', '\u200b', '\u200c', '\u200d', '\u2060', '\u200e', '\u200f', '\u2000', '\u2028', '\u3000', '\u000b', '\u000c']) {
    const out = neutralizeCsvCell(`${prefix}=1+1`);
    assert.ok(out.startsWith("'") || out.startsWith(`"'`), `expected neutralized output for prefix ${JSON.stringify(prefix)}`);
  }
  assert.equal(neutralizeCsvCell('-$100.00'), '-$100.00');
  assert.equal(neutralizeCsvCell('-$1,250.50'), '"-$1,250.50"');
  assert.equal(neutralizeCsvCell('-100'), "'-100");
});

test('29. share link whitelists approval history fields and Markdown export blocks heading injection', async () => {
  const q = makeSampleQuote({
    title: 'Real Scope\n## Injected Heading',
    clientName: 'Client\n# Forged',
    approvals: [{
      id: 'apr-1',
      decision: 'APPROVED',
      reviewerName: 'Jordan',
      reviewerEmail: 'private@client.example',
      decidedAtIso: '2026-01-01T00:00:00Z',
      scopeHash: 'abc',
      note: 'OK',
      internalCostCents: 99999,
      studioMargin: 'SECRET_MARGIN',
    }],
  });
  const { hash } = await encodeShareHash(q);
  const decoded = await decodeShareHash(hash);
  assert.equal(decoded.ok, true);
  assert.equal('internalCostCents' in decoded.quote.approvals[0], false);
  assert.equal('studioMargin' in decoded.quote.approvals[0], false);
  assert.equal('reviewerEmail' in decoded.quote.approvals[0], false);

  const md = exportQuoteToMarkdown(q, calculateQuote(q), 'hash123', hash);
  assert.equal(/^## Injected Heading/m.test(md), false);
  assert.equal(/^# Forged/m.test(md), false);
});

test('30. cloud adapter emits strictly schema-valid Quote, ScopeItem, Milestone, and ApprovalRecord payloads', async () => {
  const calls = { quoteCreate: [], itemCreate: [], msCreate: [], aprCreate: [] };
  const mockClient = {
    models: {
      Quote: {
        async list() { return { data: [] }; },
        async get() { return { data: null }; },
        async create(r) { calls.quoteCreate.push(r); return { data: r }; },
        async update(r) { return { data: r }; },
        async delete() { return {}; },
      },
      ScopeItem: { async create(r) { calls.itemCreate.push(r); return { data: r }; } },
      Milestone: { async create(r) { calls.msCreate.push(r); return { data: r }; } },
      ApprovalRecord: { async create(r) { calls.aprCreate.push(r); return { data: r }; } },
    },
  };
  const store = createQuoteStore({
    amplifyOutputs: { data: { url: 'appsync.example' } },
    amplifyClient: mockClient,
  });
  const q = makeSampleQuote();
  await store.saveQuote(q);
  assert.equal(calls.quoteCreate.length, 1);
  assert.equal('items' in calls.quoteCreate[0], false);
  assert.equal('milestones' in calls.quoteCreate[0], false);
  assert.equal('approvals' in calls.quoteCreate[0], false);
  assert.equal('updatedAtIso' in calls.quoteCreate[0], false);
  assert.ok(calls.quoteCreate[0].shareToken.length > 0);
  assert.equal(calls.itemCreate.length, 2);
  assert.equal(calls.msCreate.length, 3);

  await store.recordApproval(q, { reviewerName: 'Jordan', decision: 'APPROVED' });
  assert.equal(calls.aprCreate.length, 1);
  assert.equal('reviewerEmail' in calls.aprCreate[0], false);
});
