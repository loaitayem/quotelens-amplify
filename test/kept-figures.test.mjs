/**
 * Whoever changes a figure and keeps it finds exactly that figure again, a zero included.
 * Reported December 31, 2026: with the own link open, Save Quote dropped the price just typed;
 * a true cost of 0 came back as "not entered yet"; a cost sent but not saved was lost with the answer.
 * What the page itself does with this is checked in a browser: npm run verify:browser, "figures-are-kept".
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { calculateQuote } from '../src/engine/quote-math.mjs';
import { decodeShareHash, encodeShareHash, exportQuoteToCanonicalJson } from '../src/engine/share-codec.mjs';
import { createMemoryStorage, createQuoteStore } from '../src/engine/amplify-adapter.mjs';
import { createBlankQuote, getTemplateByKey, getTemplates } from '../src/engine/templates.mjs';

const newStore = (storage = createMemoryStorage()) => createQuoteStore({ storage, seedQuotes: getTemplates() });
const quoteOf = () => getTemplateByKey('webapp-mvp');
const open = async (quote) => (await decodeShareHash((await encodeShareHash(quote)).hash)).quote;
const pause = () => new Promise((r) => setTimeout(r, 5));
const costs = (q) => q.items.map((i) => (i.costUnknown ? 'not told' : i.costRateCents + i.fixedCostCents));

/** What the page does: the own link shows the own quote, so its costs are there when a price is typed. */
async function typeOnLink(store, link, price) {
  const own = await store.getOwnQuote(link);
  const shown = own ? { ...own, approvals: link.approvals } : structuredClone(link);
  shown.items[3].fixedBillCents = price;
  return shown;
}

test('K01. a price typed on the own link is saved into the own quote, costs and decisions untouched', async () => {
  const store = newStore();
  const before = await store.saveQuote(quoteOf());
  const link = await open(before);
  link.approvals = [{ id: 'a1', decision: 'APPROVED', reviewerName: 'Jordan Patel', decidedAtIso: '2026-12-31T00:00:00Z', scopeHash: before.scopeHash, note: '' }];
  const { quote, beside } = await store.keepLinkEdit(link, await typeOnLink(store, link, 150000));
  assert.equal(beside, false);
  const after = await store.getQuote(before.id);
  assert.deepEqual(after, quote);
  assert.equal(after.items[3].fixedBillCents, 150000);
  assert.deepEqual(costs(after), costs(before));
  assert.equal(after.targetMarginBps, 4500);
  assert.equal(after.approvals.length, 1);
  assert.equal((await store.listQuotes()).filter((q) => q.updatedAtIso).length, 1);
});

test('K02. a price typed on an older link does not touch the newer quote', async () => {
  const store = newStore();
  const first = await store.saveQuote(quoteOf());
  await store.keepSentQuote(first);
  const link = await open(first);
  await pause();
  const newer = await store.saveQuote({ ...first, discountCents: 9900 });
  const { quote, beside } = await store.keepLinkEdit(link, await typeOnLink(store, link, 150000));
  assert.equal(beside, true);
  assert.deepEqual(await store.getQuote(first.id), newer);
  assert.equal((await store.getQuote(quote.id)).items[3].fixedBillCents, 150000);
  assert.deepEqual(costs(quote), costs(first));
  assert.deepEqual(await store.getLatestOwnQuote(link), newer); // what leaving the older link shows
});

test('K03. a price typed on a changed offer is kept beside the own quote, whose costs stay', async () => {
  const store = newStore();
  const own = await store.saveQuote(quoteOf());
  const offer = await open({ ...quoteOf(), discountCents: 70000 });
  const { quote, beside } = await store.keepLinkEdit(offer, await typeOnLink(store, offer, 150000));
  assert.equal(beside, true);
  assert.deepEqual(await store.getQuote(own.id), own);
  assert.equal((await store.getQuote(quote.id)).items[3].fixedBillCents, 150000);
  assert.deepEqual(costs(quote), Array(4).fill('not told'));
});

test('K04. two prices typed one after the other on the same link are both kept in the client\'s browser', async () => {
  const client = newStore();
  const link = await open(quoteOf());
  for (const price of [150000, 160000]) await client.keepLinkEdit(link, await typeOnLink(client, link, price));
  const prices = (await client.listQuotes()).filter((q) => q.updatedAtIso).map((q) => q.items[3].fixedBillCents);
  assert.ok(prices.includes(160000) && prices.includes(150000));
});

test('K05. signing a price changed on the own link keeps that price with the signature', async () => {
  const store = newStore();
  const before = await store.saveQuote(quoteOf());
  const link = await open(before);
  await store.recordApproval(await typeOnLink(store, link, 150000), { reviewerName: 'By phone', decision: 'APPROVED' }, { shared: true, editedFrom: link });
  const after = await store.getQuote(before.id);
  assert.deepEqual([after.items[3].fixedBillCents, after.status, after.approvals.length], [150000, 'APPROVED', 1]);
  assert.equal(after.approvals[0].scopeHash, after.scopeHash);
  assert.deepEqual(costs(after), costs(before));
});

test('K06. a cost of 0 and a target of 0 stay 0; only an older record like that is taken for a lost one', async () => {
  const storage = createMemoryStorage();
  const free = createBlankQuote();
  free.targetMarginBps = 0;
  free.items[0].costRateCents = 0;
  const older = { ...structuredClone(free), id: 'older', updatedAtIso: '2026-12-30T00:00:00Z' };
  storage.setItem('quotelens.v1.quotes', JSON.stringify([older]));
  const store = newStore(storage);
  await store.saveQuote(free);
  assert.equal(calculateQuote(await store.getQuote(free.id)).costsKnown, true);
  assert.equal(calculateQuote(await store.getQuote('older')).costsKnown, false);
  await store.saveQuote(await store.getQuote('older')); // saved again without a cost: still not told
  assert.equal(calculateQuote(await store.getQuote('older')).costsKnown, false);
});

test('K07. a cost changed after the last save and sent with the link is still there after the answer', async () => {
  const store = newStore();
  const saved = await store.saveQuote(quoteOf());
  await pause();
  const typed = structuredClone(saved);
  typed.items[0].costRateCents = 7000;
  await store.keepSentQuote(typed);
  const link = await open(typed);
  assert.equal((await store.getOwnQuote(link)).items[0].costRateCents, 7000);
  const answer = { ...link, approvals: [{ id: 'a1', decision: 'APPROVED', reviewerName: 'Jordan Patel', decidedAtIso: '2026-12-31T00:00:00Z', scopeHash: saved.scopeHash, note: '' }] };
  const { added, kept, asSent } = await store.takeInSharedQuote(answer);
  assert.deepEqual([added, kept, asSent], [1, true, true]);
  const after = await store.getQuote(saved.id);
  assert.equal(after.items[0].costRateCents, 7000);
  await pause();
  after.items[0].costRateCents = 6500; // saved later than sent: this one counts
  await store.saveQuote(after);
  assert.equal((await store.takeInSharedQuote(answer)).quote.items[0].costRateCents, 6500);
});

test('K08. the mark for true zeros goes into no file for the client', async () => {
  const saved = await newStore().saveQuote(quoteOf());
  assert.equal(saved.costsMarked, true);
  assert.doesNotMatch(exportQuoteToCanonicalJson(saved), /costsMarked/);
  assert.equal((await open(saved)).costsMarked, undefined);
});

test('K09. costs wiped by Back and Save on the own link come back from the copy kept when it was sent', async () => {
  const storage = createMemoryStorage();
  const store = newStore(storage);
  const before = await store.saveQuote(quoteOf());
  await store.keepSentQuote(before);
  await store.saveQuote(await open(before)); // what the page did
  const [{ costsMarked, ...damaged }, ...rest] = JSON.parse(storage.getItem('quotelens.v1.quotes')); // without today's mark
  storage.setItem('quotelens.v1.quotes', JSON.stringify([damaged, ...rest]));
  assert.deepEqual(costs(JSON.parse(storage.getItem('quotelens.v1.quotes'))[0]), Array(4).fill('not told'));
  const after = await store.getQuote(before.id);
  assert.deepEqual(costs(after), costs(before));
  assert.equal(after.targetMarginBps, 4500);
  storage.removeItem('quotelens.v1.sent'); // without that copy nothing is made up
  assert.deepEqual(costs(await store.getQuote(before.id)), Array(4).fill('not told'));
});

test('K10. taking in the same or a revised link again leaves the figures saved in this browser', async () => {
  const store = newStore();
  const link = await open(quoteOf());
  const { quote: copy } = await store.takeInSharedQuote(link);
  const mine = await store.saveQuote({ ...copy, targetMarginBps: 4000 });
  assert.deepEqual((await store.takeInSharedQuote(link)).quote, mine);
  assert.equal((await store.getOwnQuote(link)).targetMarginBps, 4000); // so a price typed on the link keeps it
  const changed = structuredClone(mine);
  changed.items[3].fixedBillCents = 150000;
  const saved = await store.saveQuote(changed);
  const again = await store.takeInSharedQuote(link);
  assert.equal(again.kept, false);
  assert.deepEqual(await store.getQuote(copy.id), saved);
  assert.equal(again.quote.items[3].fixedBillCents, 240000);
});
