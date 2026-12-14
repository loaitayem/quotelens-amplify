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
import { computeScopeHash } from './share-codec.mjs';

const STORAGE_KEY = 'quotelens.v1.quotes';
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
    grossMarginBps: record.grossMarginBps,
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
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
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
        grossMarginBps: computed.grossMarginBps,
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

    async recordApproval(quote, decisionInput) {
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

      if (isCloudReady && amplifyClient.models.ApprovalRecord) {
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
      const saved = await this.saveQuote(nextQuote);
      return { quote: saved, approval: approvalRecord };
    },
  };
}
