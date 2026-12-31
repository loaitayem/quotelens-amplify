/**
 * What the job costs its maker never reaches the client, and a signed answer never erases it.
 * Reported December 31, 2026: the files carried cost and margin without a word, a client link
 * read "Gross margin 100.00%", and taking in the answer saved the link's zeros over the costs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { calculateQuote } from '../src/engine/quote-math.mjs';
import {
  computeScopeHash,
  decodeShareHash,
  encodeShareHash,
  exportQuoteToCanonicalJson,
  exportQuoteToCsv,
  exportQuoteToMarkdown,
  verifyApprovalReceipt,
} from '../src/engine/share-codec.mjs';
import { createMemoryStorage, createQuoteStore } from '../src/engine/amplify-adapter.mjs';
import { getTemplateByKey, getTemplates } from '../src/engine/templates.mjs';

// Cost 7,964.50, profit 9,962.75, margin 55.57%, target 45%, cost rates 82 / 78 / 65, fixed cost 1,050.
const FIGURES = /7,?964\.?50|9,?962\.?75|55\.?57|\b45\.00%|\b4500\b|\$8[2]\.00|\b8200\b|\$78\.00|\b7800\b|\$65\.00|\b6500\b|1,?050\.?00/;
const WORDS = /internal cost|margin|profit|costRate|fixedCost|baseCost|HEALTHY|AT_RISK/i;
const quoteOf = () => getTemplateByKey('webapp-mvp');
const newStore = (storage = createMemoryStorage()) => createQuoteStore({ storage, seedQuotes: getTemplates() });
const withoutDecision = ({ approvals, status, updatedAtIso, ...rest }) => rest;

/** The client opens the link in another browser, signs, and sends a link back. */
async function answerFrom(quote, reviewerName = 'Jordan Patel') {
  const client = newStore();
  const { quote: opened } = await decodeShareHash((await encodeShareHash(quote)).hash);
  const { quote: signed } = await client.recordApproval(opened, { reviewerName, decision: 'APPROVED' }, { shared: true });
  const answer = (await decodeShareHash((await encodeShareHash(signed)).hash)).quote;
  return { answer, client };
}

test('P01. files to send carry no cost, no margin and no stand-in for them', async () => {
  const store = newStore();
  const saved = await store.saveQuote(quoteOf()); // a saved quote also holds its margin
  for (const make of [exportQuoteToCsv, exportQuoteToCanonicalJson, exportQuoteToMarkdown]) {
    const text = make(saved, calculateQuote(saved), saved.scopeHash);
    assert.doesNotMatch(text, FIGURES, make.name);
    assert.doesNotMatch(text, WORDS, make.name);
    assert.match(text, /19,406\.25|1940625/, make.name);
  }
  const widths = new Set(exportQuoteToCsv(saved).split('\r\n').map((r) => r.replace(/"[^"]*"/g, 'x').split(',').length));
  assert.deepEqual([...widths], [9]);
});

test('P02. the studio still gets its own copy with costs when it asks for it', () => {
  const q = quoteOf();
  const own = { includeInternalCosts: true };
  const csv = exportQuoteToCsv(q, calculateQuote(q), '', own);
  assert.match(csv, /Internal Cost,Margin %/);
  assert.match(csv, /"\$7,964\.50",55\.57%,Target 45\.00% \(HEALTHY\)/);
  const json = JSON.parse(exportQuoteToCanonicalJson(q, calculateQuote(q), '', own));
  assert.equal(json.computed.baseCostCents, 796450);
  assert.deepEqual(json.quote, q);
});

test('P03. a link, old or new, says that its costs are not told, so nobody reads a 100% margin', async () => {
  const { hash, scopeHash } = await encodeShareHash(quoteOf());
  const decoded = await decodeShareHash(hash);
  assert.equal(decoded.integrityValid, true);
  assert.equal(decoded.computed.costsKnown, false);
  assert.equal(await computeScopeHash(decoded.quote), scopeHash);
  assert.equal(calculateQuote(quoteOf()).costsKnown, true);
  const own = { includeInternalCosts: true };
  for (const make of [exportQuoteToCsv, exportQuoteToCanonicalJson]) {
    assert.doesNotMatch(make(decoded.quote, decoded.computed, '', own), WORDS, make.name);
  }
});

test('P04. taking in a signed answer adds the decision and changes nothing else', async () => {
  const store = newStore();
  const before = await store.saveQuote({ ...quoteOf(), items: quoteOf().items.map((i) => ({ ...i, costRateCents: i.costRateCents && i.costRateCents + 111 })) });
  const { answer } = await answerFrom(before);
  const { added, kept } = await store.takeInSharedQuote(answer);
  const after = await store.getQuote(before.id);
  assert.deepEqual([added, kept], [1, true]);
  assert.deepEqual(withoutDecision(after), withoutDecision(before));
  assert.equal(after.status, 'APPROVED');
  assert.equal((await verifyApprovalReceipt(after, after.approvals[0])).valid, true);

  assert.equal((await store.takeInSharedQuote(answer)).added, 0);
  assert.deepEqual(await store.getQuote(before.id), after);
});

test('P05. an answer to an older price leaves the newer price and says that it no longer matches', async () => {
  const store = newStore();
  const first = await store.saveQuote(quoteOf());
  await store.keepSentQuote(first);
  const { answer } = await answerFrom(first);
  await new Promise((r) => setTimeout(r, 5));
  const second = await store.saveQuote({ ...first, discountCents: 50000 });
  await store.takeInSharedQuote(answer);
  const after = await store.getQuote(first.id);
  assert.deepEqual(withoutDecision(after), withoutDecision(second));
  assert.equal(after.status, 'DRAFT');
  assert.equal((await verifyApprovalReceipt(after, after.approvals[0])).valid, false);
});

test('P06. a quote sent without saving comes back with the costs it was sent with', async () => {
  const store = newStore();
  const typed = quoteOf();
  typed.items[0].costRateCents = 9100;
  await store.keepSentQuote(typed);
  const { answer } = await answerFrom(typed);
  const { quote } = await store.takeInSharedQuote(answer);
  assert.equal(quote.items[0].costRateCents, 9100);
  assert.equal(quote.targetMarginBps, 4500);
  assert.equal(quote.approvals.length, 1);
});

test('P07. another client\'s quote from the same template is never overwritten', async () => {
  const store = newStore();
  const other = await store.saveQuote({ ...quoteOf(), quoteCode: 'QL-A', clientName: 'First Client' });
  const sent = { ...quoteOf(), quoteCode: 'QL-B', clientName: 'Second Client' };
  await store.keepSentQuote(sent);
  const { quote } = await store.takeInSharedQuote((await answerFrom(sent)).answer);
  assert.notEqual(quote.id, other.id);
  assert.deepEqual(await store.getQuote(other.id), other);
});

test('P08. signing while the own link is open keeps the own costs', async () => {
  const store = newStore();
  const before = await store.saveQuote(quoteOf());
  const { quote: opened } = await decodeShareHash((await encodeShareHash(before)).hash);
  await store.recordApproval(opened, { reviewerName: 'By phone', decision: 'CHANGES_REQUESTED' }, { shared: true });
  const after = await store.getQuote(before.id);
  assert.deepEqual(withoutDecision(after), withoutDecision(before));
  assert.equal(after.status, 'CHANGES_REQUESTED');
  assert.deepEqual(await store.getOwnQuote(opened), after); // what leaving the link shows
  assert.equal(await newStore().getOwnQuote(opened), null);
});

test('P09. the client\'s copy tells no margin, and takes a revised quote', async () => {
  const { client, answer } = await answerFrom(quoteOf());
  const copy = (await client.listQuotes()).find((q) => q.approvals.length === 1);
  assert.equal(copy.grossMarginBps, null);
  assert.equal(calculateQuote(copy).costsKnown, false);
  const revised = { ...quoteOf(), discountCents: 100000, approvals: answer.approvals };
  const { quote } = await client.takeInSharedQuote((await decodeShareHash((await encodeShareHash(revised)).hash)).quote);
  assert.equal(quote.discountCents, 100000);
  assert.equal(quote.approvals.length, 1);
});

test('P10. a record already damaged by the old version stops telling a 100% margin until costs are entered', async () => {
  const storage = createMemoryStorage();
  const damaged = quoteOf();
  damaged.targetMarginBps = 0;
  for (const item of damaged.items) { item.costRateCents = 0; item.fixedCostCents = 0; }
  const free = { ...structuredClone(damaged), id: 'free', targetMarginBps: 4500 };
  storage.setItem('quotelens.v1.quotes', JSON.stringify([damaged, free]));
  const store = newStore(storage);
  const read = await store.getQuote(damaged.id);
  assert.equal(calculateQuote(read).costsKnown, false);
  assert.equal(calculateQuote(await store.getQuote('free')).costsKnown, true);
  for (const item of read.items) item.costUnknown = false; // what typing a cost does, 0 included
  await store.saveQuote(read);
  assert.equal(calculateQuote(await store.getQuote(damaged.id)).costsKnown, true);
});

test('P11. with the cloud connected, an answer adds receipts and leaves the stored quote alone', async () => {
  const writes = [];
  const model = (name, rows = {}) => ({
    async get({ id }) { return { data: rows[id] || null }; },
    async create(rec) { writes.push(`${name}.create`); return { data: rec }; },
    async update(rec) { writes.push(`${name}.update`); return { data: rec }; },
  });
  const { answer } = await answerFrom(quoteOf());
  const store = createQuoteStore({
    storage: createMemoryStorage(),
    amplifyOutputs: { data: { url: 'appsync-mock.local' } },
    amplifyClient: { models: { Quote: model('Quote', { [answer.id]: { id: answer.id, owner: 'me' } }), ScopeItem: model('ScopeItem'), Milestone: model('Milestone'), ApprovalRecord: model('ApprovalRecord') } },
  });
  await store.takeInSharedQuote(answer);
  assert.deepEqual(writes, ['ApprovalRecord.create']);
});
