/**
 * QuoteLens Dual-Mode Persistence Adapter (AWS Amplify Gen 2 + Local Demo Fallback)
 *
 * - When `amplify_outputs.json` + an Amplify Gen 2 Data client are present, persists
 *   Quotes, ScopeItems, Milestones, and ApprovalRecords via AppSync / DynamoDB.
 * - When running locally or in zero-auth Amplify Hosting preview mode, seamlessly
 *   uses browser localStorage (or an injectable memory store) so judges and prospects
 *   can exercise 100% of features immediately with $0 AWS cost and zero sign-up friction.
 */

import { calculateQuote } from './quote-math.mjs';
import { computeScopeHash, withCostsUnknown } from './share-codec.mjs';

const STORAGE_KEY = 'quotelens.v1.quotes';
const SENT_KEY = 'quotelens.v1.sent';
const SENT_KEPT = 100;
const VALID_QUOTE_STATUSES = new Set(['DRAFT', 'SHARED', 'APPROVED', 'CHANGES_REQUESTED']);

function normalizeQuoteStatus(status) {
  return VALID_QUOTE_STATUSES.has(status) ? status : 'DRAFT';
}

function toCloudQuoteInput(record) {
  const input = {
    id: record.id,
    quoteCode: String(record.quoteCode || 'QL-DRAFT'),
    title: String(record.title || 'Untitled Engagement'),
    clientName: String(record.clientName || 'Client'),
    currency: String(record.currency || 'USD'),
    contingencyBps: record.contingencyBps ?? 0,
    discountCents: record.discountCents ?? 0,
    taxBps: record.taxBps ?? 0,
    targetMarginBps: record.targetMarginBps ?? 0,
    subtotalCents: record.subtotalCents,
    totalCents: record.totalCents,
    grossMarginBps: record.grossMarginBps ?? 0,
    scopeHash: record.scopeHash,
    shareToken: record.shareToken,
    status: normalizeQuoteStatus(record.status),
  };
  const email = String(record.clientEmail || '').trim();
  if (email) {
    input.clientEmail = email;
  }
  return input;
}

function toCloudScopeItemInput(quoteId, item, sortOrder) {
  const mode = item.pricingMode === 'FIXED' ? 'FIXED' : 'HOURLY';
  return {
    quoteId,
    name: String(item.name || ''),
    category: String(item.category || 'Delivery'),
    pricingMode: mode,
    hoursTenths: mode === 'HOURLY' ? (item.hoursTenths ?? 0) : 0,
    billRateCents: mode === 'HOURLY' ? (item.billRateCents ?? 0) : 0,
    costRateCents: mode === 'HOURLY' ? (item.costRateCents ?? 0) : 0,
    fixedBillCents: mode === 'FIXED' ? (item.fixedBillCents ?? 0) : 0,
    fixedCostCents: mode === 'FIXED' ? (item.fixedCostCents ?? 0) : 0,
    sortOrder,
  };
}

function toCloudMilestoneInput(quoteId, ms, sortOrder) {
  return {
    quoteId,
    label: String(ms.label || ''),
    dueTrigger: String(ms.dueTrigger || ''),
    percentBps: ms.percentBps ?? 0,
    amountCents: ms.amountCents ?? 0,
    sortOrder,
  };
}

function toCloudApprovalInput(approvalRecord, quoteOwner) {
  const input = {
    id: approvalRecord.id,
    quoteId: approvalRecord.quoteId,
    decision: approvalRecord.decision,
    reviewerName: approvalRecord.reviewerName,
    note: approvalRecord.note,
    scopeHash: approvalRecord.scopeHash,
    decidedAtIso: approvalRecord.decidedAtIso,
  };
  if (approvalRecord.reviewerEmail) {
    input.reviewerEmail = approvalRecord.reviewerEmail;
  }
  if (quoteOwner) {
    input.quoteOwner = quoteOwner;
  }
  return input;
}

/**
 * Create an in-memory Storage shim for Node tests or restricted browsers.
 */
export function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

/**
 * Probe `./amplify_outputs.json` in a browser context without making external calls.
 * Returns parsed Amplify Gen 2 config when deployed with a live backend, or null.
 * @param {typeof fetch} [fetchImpl]
 */
export async function detectAmplifyOutputs(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    return null;
  }
  try {
    const res = await fetchImpl('./amplify_outputs.json', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res || !res.ok) {
      return null;
    }
    const json = await res.json();
    if (json && json.data && typeof json.data.url === 'string' && json.data.url.length > 0) {
      return json;
    }
    return null;
  } catch {
    return null;
  }
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

const hasOwnCosts = (quote) => quote.items.some((item) => !item.costUnknown);

/**
 * Before December 31, 2026 taking in a link saved its zeros as costs (and 0 as target margin).
 * Such a record is marked as "costs not told", so it stops showing a 100% margin.
 * Only older records are guessed at: since then `costsMarked` says that a zero is a zero.
 */
function markLostCosts(quote) {
  const lost = quote && !quote.costsMarked && quote.targetMarginBps === 0 && Array.isArray(quote.items)
    && quote.items.every((item) => item && item.costUnknown === undefined && !item.costRateCents && !item.fixedCostCents);
  return lost ? withCostsUnknown(quote) : quote;
}

/**
 * On December 31, 2026 leaving the own link with the browser's Back button and saving wrote "not told" over
 * the studio's costs. The copy kept when that same quote was sent still has them.
 */
function restoreCosts(quote, sent) {
  if (!quote?.scopeHash || quote.costsMarked || !Array.isArray(quote.items) || hasOwnCosts(quote)) return quote;
  const own = sent.find((s) => s.scopeHash === quote.scopeHash && s.quote.id === quote.id)?.quote;
  return own ? { ...quote, items: own.items, targetMarginBps: own.targetMarginBps, costsMarked: true } : quote;
}

/** The saved quote with the figures it had when it was sent; its decisions stay. */
const withSentFigures = (saved, sent) => ({
  ...saved, ...sent, id: saved.id, status: saved.status, approvals: saved.approvals,
});

const decisionKey = (app) => [app.id, app.scopeHash, app.decidedAtIso, app.reviewerName].join('|');

function readDecisions(quote) {
  return (Array.isArray(quote.approvals) ? quote.approvals : []).map((app, idx) => {
    const decision = {
      id: String(app?.id || `apr-${idx + 1}`),
      decision: app?.decision === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVED',
      reviewerName: String(app?.reviewerName || ''),
      decidedAtIso: String(app?.decidedAtIso || ''),
      scopeHash: String(app?.scopeHash || ''),
      note: String(app?.note || ''),
    };
    if (app?.reviewerEmail) decision.reviewerEmail = String(app.reviewerEmail);
    return decision;
  });
}

function resolveBrowserStorage(explicitStorage) {
  if (explicitStorage) {
    return explicitStorage;
  }
  try {
    if (
      typeof globalThis.window !== 'undefined'
      && typeof globalThis.document !== 'undefined'
      && typeof globalThis.localStorage !== 'undefined'
      && globalThis.localStorage !== null
    ) {
      const testKey = '__quotelens_probe__';
      globalThis.localStorage.setItem(testKey, '1');
      globalThis.localStorage.removeItem(testKey);
      return globalThis.localStorage;
    }
  } catch {
    // Private browsing or blocked storage — fall back cleanly to memory.
  }
  return createMemoryStorage();
}

/**
 * Create a unified QuoteLens persistence store.
 * @param {{
 *   storage?: { getItem: Function, setItem: Function, removeItem: Function },
 *   amplifyOutputs?: object | null,
 *   amplifyClient?: object | null,
 *   seedQuotes?: Array<object>,
 * }} [options]
 */
export function createQuoteStore(options = {}) {
  const storage = resolveBrowserStorage(options.storage);
  const amplifyOutputs = options.amplifyOutputs || null;
  const amplifyClient = options.amplifyClient || null;
  const isCloudReady = Boolean(
    amplifyOutputs
    && amplifyOutputs.data
    && amplifyOutputs.data.url
    && amplifyClient
    && amplifyClient.models
    && amplifyClient.models.Quote,
  );

  function readLocalQuotes() {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      if (Array.isArray(options.seedQuotes) && options.seedQuotes.length > 0) {
        const seeded = deepClone(options.seedQuotes);
        storage.setItem(STORAGE_KEY, JSON.stringify(seeded));
        return seeded;
      }
      return [];
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const sent = readSentQuotes();
      return parsed.map(markLostCosts).map((quote) => restoreCosts(quote, sent));
    } catch {
      return [];
    }
  }

  function readSentQuotes() {
    try {
      const parsed = JSON.parse(storage.getItem(SENT_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  /**
   * This browser's own version behind a link: the saved one or the copy kept when it was sent, whichever is newer.
   * One without costs counts too when there is no other: a target typed into it is somebody's figure.
   */
  function findOwn(scopeHash) {
    const same = (isCloudReady ? [] : readLocalQuotes()).filter((q) => q.scopeHash === scopeHash);
    const sent = readSentQuotes().find((s) => s.scopeHash === scopeHash);
    const saved = same.find(hasOwnCosts) || (sent ? undefined : same[0]);
    if (!sent || (saved && saved.updatedAtIso >= sent.sentAtIso)) return saved && { quote: saved, atIso: saved.updatedAtIso };
    return { quote: saved ? withSentFigures(saved, sent.quote) : sent.quote, atIso: sent.sentAtIso };
  }

  async function findStored(id) {
    if (isCloudReady) return (await amplifyClient.models.Quote.get({ id: String(id) }))?.data || null;
    return readLocalQuotes().find((q) => q.id === id && q.updatedAtIso) || null;
  }

  function writeLocalQuotes(quotes) {
    storage.setItem(STORAGE_KEY, JSON.stringify(quotes));
  }

  return {
    getModeInfo() {
      if (isCloudReady) {
        return {
          mode: 'AMPLIFY_CLOUD',
          label: 'Amplify Cloud Sync · $0 Free Tier',
          requiresAuth: true,
          freeTierEstimateUsd: 0,
          detail: 'Connected to AWS Amplify Gen 2 Data (AppSync + DynamoDB) and Cognito User Pool.',
        };
      }
      return {
        mode: 'LOCAL_DEMO',
        label: 'Local Demo Mode · $0 Free Tier',
        requiresAuth: false,
        freeTierEstimateUsd: 0,
        detail: 'Zero-login browser persistence active (localStorage + #quote=... SHA-256 links). Cloud sync activates when a bundled Amplify Data client and amplify_outputs.json are provided.',
      };
    },

    async listQuotes() {
      if (isCloudReady) {
        const resp = await amplifyClient.models.Quote.list();
        const items = Array.isArray(resp?.data) ? resp.data : [];
        return deepClone(items);
      }
      return deepClone(readLocalQuotes());
    },

    async getQuote(id) {
      const targetId = String(id || '');
      if (isCloudReady) {
        const resp = await amplifyClient.models.Quote.get({ id: targetId });
        return resp?.data ? deepClone(resp.data) : null;
      }
      const found = readLocalQuotes().find((q) => q.id === targetId);
      return found ? deepClone(found) : null;
    },

    async saveQuote(quote) {
      const computed = calculateQuote(quote);
      const scopeHash = await computeScopeHash(quote, computed);
      const record = {
        ...deepClone(quote),
        id: String(quote.id || `ql-${Date.now()}`),
        shareToken: String(quote.shareToken || scopeHash.slice(0, 24)),
        status: normalizeQuoteStatus(quote.status),
        scopeHash,
        subtotalCents: computed.netRevenueCents,
        totalCents: computed.totalCents,
        grossMarginBps: computed.costsKnown ? computed.grossMarginBps : null,
        costsMarked: true,
        updatedAtIso: new Date().toISOString(),
        approvals: Array.isArray(quote.approvals) ? deepClone(quote.approvals) : [],
      };

      if (isCloudReady) {
        const cloudQuote = toCloudQuoteInput(record);
        const existing = await amplifyClient.models.Quote.get({ id: record.id });
        if (existing?.data) {
          await amplifyClient.models.Quote.update(cloudQuote);
        } else {
          await amplifyClient.models.Quote.create(cloudQuote);
        }
        if (amplifyClient.models.ScopeItem && typeof amplifyClient.models.ScopeItem.create === 'function') {
          for (let idx = 0; idx < computed.computedItems.length; idx += 1) {
            await amplifyClient.models.ScopeItem.create(
              toCloudScopeItemInput(record.id, computed.computedItems[idx], idx),
            );
          }
        }
        if (amplifyClient.models.Milestone && typeof amplifyClient.models.Milestone.create === 'function') {
          for (let idx = 0; idx < computed.milestones.length; idx += 1) {
            await amplifyClient.models.Milestone.create(
              toCloudMilestoneInput(record.id, computed.milestones[idx], idx),
            );
          }
        }
        return deepClone(record);
      }

      const quotes = readLocalQuotes();
      const idx = quotes.findIndex((q) => q.id === record.id);
      if (idx >= 0) {
        quotes[idx] = record;
      } else {
        quotes.unshift(record);
      }
      writeLocalQuotes(quotes);
      return deepClone(record);
    },

    async deleteQuote(id) {
      const targetId = String(id || '');
      if (isCloudReady) {
        await amplifyClient.models.Quote.delete({ id: targetId });
        return true;
      }
      const quotes = readLocalQuotes();
      const next = quotes.filter((q) => q.id !== targetId);
      writeLocalQuotes(next);
      return next.length !== quotes.length;
    },

    /**
     * Keep the studio's own copy of what goes out as a link, costs included, in this browser only.
     * The answer that comes back carries no costs; this copy is where they are found again.
     */
    async keepSentQuote(quote) {
      if (!hasOwnCosts(quote)) return;
      const scopeHash = await computeScopeHash(quote);
      const others = readSentQuotes().filter((s) => s.scopeHash !== scopeHash);
      const sent = [{ scopeHash, sentAtIso: new Date().toISOString(), quote: deepClone(quote) }, ...others];
      try {
        storage.setItem(SENT_KEY, JSON.stringify(sent.slice(0, SENT_KEPT)));
      } catch {
        // Storage full: the link still works, only this copy is missing.
      }
    },

    /** The studio's own quote behind a link, costs included, as it was when the link was made. */
    async getOwnQuote(sharedQuote) {
      const own = findOwn(await computeScopeHash(sharedQuote));
      return own ? deepClone(own.quote) : null;
    },

    /** The same quote as the studio has it now: what leaving the link goes back to. */
    async getLatestOwnQuote(sharedQuote) {
      const own = findOwn(await computeScopeHash(sharedQuote));
      if (!own) return null;
      const stored = await findStored(own.quote.id);
      return deepClone(!isCloudReady && stored && stored.updatedAtIso > own.atIso ? stored : own.quote);
    },

    /**
     * Where figures changed on an open link belong: in the studio's quote while that is still what the
     * link shows, else in a quote of their own, so that neither a newer price nor the costs are overwritten.
     */
    async placeLinkEdit(linkQuote, edited, stored) {
      const there = stored === undefined ? await findStored(edited.id) : stored;
      const keepsCosts = hasOwnCosts(edited) || !(isCloudReady || (there && hasOwnCosts(there)));
      if (there && !(there.scopeHash === await computeScopeHash(linkQuote) && keepsCosts)) {
        return { ...deepClone(edited), id: `${linkQuote.id}-${Date.now().toString(36)}` };
      }
      const known = there?.approvals || [];
      const keys = new Set(readDecisions({ approvals: known }).map(decisionKey));
      const fresh = (edited.approvals || []).filter((d) => !keys.has(decisionKey(d)));
      return deepClone({ ...edited, status: there?.status || edited.status, approvals: [...known, ...fresh] });
    },

    /** Save figures changed on an open link, together with the decisions the link brought. */
    async keepLinkEdit(linkQuote, edited) {
      const there = await findStored(linkQuote.id);
      // A copy without costs is replaced when a link is taken in. If it was changed since, it stays.
      const changedCopy = !isCloudReady && there && !hasOwnCosts(there)
        && there.scopeHash !== await computeScopeHash(linkQuote);
      const taken = changedCopy ? there : (await this.takeInSharedQuote(linkQuote)).quote;
      const placed = await this.placeLinkEdit(linkQuote, { ...edited, id: taken.id }, isCloudReady ? there : taken);
      const latest = placed.approvals[placed.approvals.length - 1];
      if (latest && latest.scopeHash === await computeScopeHash(placed)) placed.status = latest.decision;
      return { quote: await this.saveQuote(placed), beside: placed.id !== taken.id };
    },

    /**
     * Take in a quote that came through a link. A quote of the studio's own gets the new
     * decisions and nothing else; only a quote this browser does not have is saved as a new one.
     * Figures typed after the last save and sent with the link are the studio's newest: they are kept too (`asSent`).
     * @returns {Promise<{ quote: object, added: number, kept: boolean, asSent?: boolean }>}
     */
    async takeInSharedQuote(sharedQuote) {
      const decisions = readDecisions(sharedQuote);
      const incoming = { ...withCostsUnknown(sharedQuote), approvals: decisions };

      if (isCloudReady) {
        const existing = await amplifyClient.models.Quote.get({ id: String(incoming.id) });
        const kept = Boolean(existing?.data);
        if (!kept) await this.saveQuote(incoming);
        if (amplifyClient.models.ApprovalRecord) {
          for (const decision of decisions) {
            await amplifyClient.models.ApprovalRecord.create(
              toCloudApprovalInput({ ...decision, quoteId: String(incoming.id) }, existing?.data?.owner),
            );
          }
        }
        return { quote: deepClone(incoming), added: decisions.length, kept };
      }

      const scopeHash = await computeScopeHash(incoming);
      const otherId = `${incoming.id}-${scopeHash.slice(0, 8)}`;
      const quotes = readLocalQuotes();
      // Templates start with the same id every time, so the id alone does not make it the same quote.
      const saved = quotes.filter((q) => q.updatedAtIso
        && (q.id === incoming.id || q.id === otherId)
        && String(q.quoteCode || '') === String(incoming.quoteCode || '')
        && String(q.clientName || '') === String(incoming.clientName || ''));
      const sent = readSentQuotes().find((s) => s.scopeHash === scopeHash);
      let mine = saved.find((q) => q.scopeHash === scopeHash) || saved[0];
      // Sent after the last save: the answer belongs to what was sent, and the saved one stays as it is.
      const sentLater = Boolean(mine && sent && sent.sentAtIso > mine.updatedAtIso);
      if (sentLater && mine.scopeHash !== scopeHash) mine = undefined;
      let asSent = false;
      if (sentLater && mine) {
        const newer = withSentFigures(mine, sent.quote);
        asSent = JSON.stringify(newer) !== JSON.stringify(mine);
        mine = newer;
      }

      let base = mine || sent?.quote || incoming;
      const known = new Set(readDecisions(mine || sent?.quote || {}).map(decisionKey));
      const fresh = decisions.filter((d) => !known.has(decisionKey(d)));
      if (mine && fresh.length === 0) {
        if (hasOwnCosts(mine) || mine.scopeHash === scopeHash) return { quote: asSent ? await this.saveQuote(mine) : deepClone(mine), added: 0, kept: true, asSent };
        // A revised quote. What is saved here may have been changed since the last one, so both are kept.
        const taken = quotes.some((q) => q.id === otherId);
        const revised = { ...incoming, id: taken ? `${incoming.id}-${Date.now().toString(36)}` : otherId };
        return { quote: await this.saveQuote(revised), added: 0, kept: false };
      }
      if (base !== incoming) {
        base = {
          ...base,
          approvals: [...(base.approvals || []), ...fresh.map((d) => ({ ...d, quoteId: String(base.id) }))],
        };
      }
      if (!mine && quotes.some((q) => q.id === base.id && q.updatedAtIso)) {
        base = { ...base, id: otherId };
      }
      const latest = fresh[fresh.length - 1];
      if (latest && latest.scopeHash === await computeScopeHash(base)) {
        base = { ...base, status: latest.decision };
      }
      return { quote: await this.saveQuote(base), added: fresh.length, kept: base !== incoming && Boolean(mine || sent), asSent };
    },

    async recordApproval(quote, decisionInput, { shared = false, editedFrom = null } = {}) {
      const decision = decisionInput.decision === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVED';
      const reviewerName = String(decisionInput.reviewerName || '').trim();
      if (!reviewerName) {
        throw new RangeError('Reviewer name is required to record an approval');
      }
      const computed = calculateQuote(quote);
      const scopeHash = await computeScopeHash(quote, computed);
      const approvalRecord = {
        id: `apr-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        quoteId: String(quote.id || 'draft'),
        decision,
        reviewerName,
        reviewerEmail: String(decisionInput.reviewerEmail || '').trim(),
        note: String(decisionInput.note || '').trim(),
        scopeHash,
        decidedAtIso: decisionInput.decidedAtIso || new Date().toISOString(),
      };

      if (!shared && !editedFrom && isCloudReady && amplifyClient.models.ApprovalRecord) {
        const quoteOwner = quote.owner ? String(quote.owner).trim() : '';
        await amplifyClient.models.ApprovalRecord.create(
          toCloudApprovalInput(approvalRecord, quoteOwner),
        );
      }

      const nextQuote = {
        ...deepClone(quote),
        status: decision,
        approvals: [...(Array.isArray(quote.approvals) ? deepClone(quote.approvals) : []), approvalRecord],
      };
      if (editedFrom) {
        return { quote: (await this.keepLinkEdit(editedFrom, nextQuote)).quote, approval: approvalRecord };
      }
      if (shared) {
        await this.takeInSharedQuote(nextQuote);
        return { quote: nextQuote, approval: approvalRecord };
      }
      const saved = await this.saveQuote(nextQuote);
      return { quote: saved, approval: approvalRecord };
    },
  };
}
