/**
 * Real In-Memory Source-Code Mutation Killers (>= 10 mutations)
 *
 * Each test mutates the actual source text of src/engine/quote-math.mjs or
 * src/engine/share-codec.mjs in memory, imports the mutated ESM module via
 * data: URL, and proves that our financial/security assertions KILL the mutant.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quoteMathPath = path.join(rootDir, 'src/engine/quote-math.mjs');
const shareCodecPath = path.join(rootDir, 'src/engine/share-codec.mjs');
const quoteMathHref = pathToFileURL(quoteMathPath).href;

const quoteMathSource = fs.readFileSync(quoteMathPath, 'utf8');
const shareCodecSource = fs.readFileSync(shareCodecPath, 'utf8');

async function importMutatedQuoteMath(search, replace) {
  assert.ok(quoteMathSource.includes(search), `Mutation target not found in quote-math.mjs: ${search}`);
  const mutated = quoteMathSource.replace(search, replace);
  assert.notEqual(mutated, quoteMathSource, 'Mutation must change source text');
  const dataUrl = `data:text/javascript;base64,${Buffer.from(mutated, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

async function importMutatedShareCodec(search, replace) {
  assert.ok(shareCodecSource.includes(search), `Mutation target not found in share-codec.mjs: ${search}`);
  const mutated = shareCodecSource
    .replace(search, replace)
    .replace("'./quote-math.mjs'", JSON.stringify(quoteMathHref));
  assert.notEqual(mutated, shareCodecSource, 'Mutation must change source text');
  const dataUrl = `data:text/javascript;base64,${Buffer.from(mutated, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

function sampleQuote() {
  return {
    id: 'mut-q1',
    quoteCode: 'QL-MUT-1',
    title: 'Mutation Check Scope',
    clientName: 'Northwind Example LLC',
    clientEmail: 'ap@northwind.example',
    currency: 'USD',
    contingencyBps: 1000,
    discountCents: 10000,
    taxBps: 1000,
    targetMarginBps: 4500,
    items: [
      {
        id: 'i1',
        name: 'Engineering',
        category: 'Dev',
        pricingMode: 'HOURLY',
        hoursTenths: 100,
        billRateCents: 15000,
        costRateCents: 7000,
        fixedBillCents: 0,
        fixedCostCents: 0,
      },
    ],
    milestones: [
      { id: 'm1', label: 'Deposit', dueTrigger: 'Kickoff', percentBps: 4000 },
      { id: 'm2', label: 'Midpoint', dueTrigger: 'Mid', percentBps: 3000 },
      { id: 'm3', label: 'Final', dueTrigger: 'Launch', percentBps: 3000 },
    ],
    approvals: [],
  };
}

test('M01. kills mutant that replaces half-up rounding with truncation in roundHalfUpDiv', async () => {
  const mod = await importMutatedQuoteMath(
    'const rounded = (2n * absN + absD) / (2n * absD);',
    'const rounded = absN / absD;',
  );
  assert.throws(() => {
    assert.equal(mod.roundHalfUpDiv(5, 2), 3);
  });
});

test('M02. kills mutant that drops exact-cent milestone remainder allocation', async () => {
  const mod = await importMutatedQuoteMath(
    'const remainderAppliedCents = idx === targetIdx ? remainderCents : 0;',
    'const remainderAppliedCents = 0;',
  );
  const out = mod.allocateMilestones(100001, [
    { label: 'A', percentBps: 4000 },
    { label: 'B', percentBps: 3000 },
    { label: 'C', percentBps: 3000 },
  ]);
  const sum = out.reduce((acc, m) => acc + m.amountCents, 0);
  assert.throws(() => {
    assert.equal(sum, 100001);
  });
});

test('M03. kills mutant that skips 100.00% milestone split validation', async () => {
  const mod = await importMutatedQuoteMath(
    'if (totalBps !== 10000) {',
    'if (totalBps < 0) {',
  );
  assert.throws(() => {
    assert.throws(() => {
      mod.allocateMilestones(10000, [
        { label: 'A', percentBps: 4000 },
        { label: 'B', percentBps: 4000 },
      ]);
    }, RangeError);
  });
});

test('M04. kills mutant that applies tax BEFORE discount instead of AFTER discount', async () => {
  const mod = await importMutatedQuoteMath(
    'const taxCents = roundHalfUpDiv(BigInt(discountedSubtotalCents) * BigInt(taxBps), 10000n);',
    'const taxCents = roundHalfUpDiv(BigInt(preDiscountSubtotalCents) * BigInt(taxBps), 10000n);',
  );
  const res = mod.calculateQuote(sampleQuote());
  // Correct discountedSubtotal = 150000 + 15000 - 10000 = 155000 -> 10% tax = 15500
  assert.throws(() => {
    assert.equal(res.taxCents, 15500);
  });
});

test('M05. kills mutant that computes gross margin on tax-inclusive total instead of ex-tax net revenue', async () => {
  const mod = await importMutatedQuoteMath(
    'const grossProfitCents = netRevenueCents - baseCostCents;',
    'const grossProfitCents = totalCents - baseCostCents;',
  );
  const noTax = mod.calculateQuote({ ...sampleQuote(), taxBps: 0 });
  const withTax = mod.calculateQuote({ ...sampleQuote(), taxBps: 2000 });
  assert.throws(() => {
    assert.equal(noTax.grossProfitCents, withTax.grossProfitCents);
  });
});

test('M06. kills mutant that fails to clamp discount exceeding subtotal', async () => {
  const mod = await importMutatedQuoteMath(
    'const appliedDiscountCents = Math.min(discountCents, preDiscountSubtotalCents);',
    'const appliedDiscountCents = discountCents;',
  );
  assert.throws(() => {
    const res = mod.calculateQuote({ ...sampleQuote(), discountCents: 9999999 });
    assert.equal(res.totalCents, 0);
  });
});

test('M07. kills mutant that breaks canonicalStringify key ordering', async () => {
  const mod = await importMutatedShareCodec(
    'const keys = Object.keys(value)\n    .filter((k) => value[k] !== undefined)\n    .sort();',
    'const keys = Object.keys(value)\n    .filter((k) => value[k] !== undefined);',
  );
  assert.throws(() => {
    assert.equal(
      mod.canonicalStringify({ b: 1, a: 2 }),
      mod.canonicalStringify({ a: 2, b: 1 }),
    );
  });
});

test('M08. kills mutant that disables post-approval scope tamper detection', async () => {
  const mod = await importMutatedShareCodec(
    'const valid = recordedHash === expectedHash;',
    'const valid = true;',
  );
  const q = sampleQuote();
  const h = await mod.computeScopeHash(q);
  const tampered = { ...q, discountCents: q.discountCents + 500 };
  const check = await mod.verifyApprovalReceipt(tampered, { scopeHash: h });
  assert.throws(() => {
    assert.equal(check.valid, false);
  });
});

test('M09. kills mutant that misses UTF-8 BOM / leading-space CSV formula injection bypass', async () => {
  const mod = await importMutatedShareCodec(
    'if (startsDangerousRaw || startsDangerousStripped) {',
    'if (startsDangerousRaw) {',
  );
  const cell = mod.neutralizeCsvCell('\uFEFF=CMD("calc")');
  assert.throws(() => {
    assert.ok(cell.startsWith("'") || cell.startsWith(`"'`));
  });
});

test('M10. kills mutant that leaks private agency cost rates into client share links', async () => {
  const mod = await importMutatedShareCodec(
    'costRateCents: 0,',
    'costRateCents: item.costRateCents,',
  );
  const q = sampleQuote();
  const { hash } = await mod.encodeShareHash(q);
  const decoded = await mod.decodeShareHash(hash);
  assert.throws(() => {
    assert.equal(decoded.quote.items[0].costRateCents, 0);
  });
});

test('M11. kills mutant that degrades Unicode C1/zero-width/separator CSV formula neutralization', async () => {
  const mod = await importMutatedShareCodec(
    'const stripped = str.replace(/^[\\p{Cc}\\p{Cf}\\p{Z}\\s]+/u, \'\');',
    'const stripped = str.replace(/^[ ]+/, \'\');',
  );
  for (const payload of ['\u0085=CMD("calc")', '\u200B+1+1', '\u3000@SUM(A1:A2)']) {
    const cell = mod.neutralizeCsvCell(payload);
    assert.throws(() => {
      assert.ok(cell.startsWith("'") || cell.startsWith(`"'`), `expected neutralized cell for ${JSON.stringify(payload)}`);
    });
  }
});

test('M12. kills mutant that copies quote.approvals verbatim without whitelisting fields', async () => {
  const mod = await importMutatedShareCodec(
    `    approvals: Array.isArray(quote.approvals)
      ? quote.approvals.slice(-5).map((app, idx) => ({
        id: String(app?.id || \`apr-\${idx + 1}\`),
        decision: app?.decision === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVED',
        reviewerName: String(app?.reviewerName || ''),
        decidedAtIso: String(app?.decidedAtIso || ''),
        scopeHash: String(app?.scopeHash || ''),
        note: String(app?.note || ''),
      }))
      : [],`,
    '    approvals: Array.isArray(quote.approvals) ? quote.approvals.slice(-5) : [],',
  );
  const q = sampleQuote();
  q.approvals = [{
    id: 'apr-1',
    decision: 'APPROVED',
    reviewerName: 'Jordan',
    decidedAtIso: '2026-01-01T00:00:00Z',
    scopeHash: 'abc',
    internalCostCents: 31337,
  }];
  const { hash } = await mod.encodeShareHash(q);
  const jsonText = mod.decodeBase64Url(hash.slice('#quote='.length));
  assert.throws(() => {
    assert.equal(jsonText.includes('31337'), false);
  });
});

test('M13. kills mutant that skips Markdown heading/inline newline sanitization', async () => {
  const mod = await importMutatedShareCodec(
    'return String(text ?? \'\').replace(/\\s+/g, \' \').trim();',
    'return String(text ?? \'\');',
  );
  const q = sampleQuote();
  q.title = 'Legit Scope\n## Forged Heading';
  const md = mod.exportQuoteToMarkdown(q, undefined, 'hash123', '#quote=abc');
  assert.throws(() => {
    assert.equal(/^## Forged Heading/m.test(md), false);
  });
});
