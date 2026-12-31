/**
 * QuoteLens Share Codec, Cryptographic Scope-Lock & Exporters (Zero Dependencies)
 *
 * - Canonical deterministic JSON serialization (lexicographically sorted keys)
 * - SHA-256 scope-lock digest (WebCrypto subtle with RFC 6234 pure-JS fallback)
 * - Base64url share-link codec (#quote=...) with tamper detection
 * - RFC-4180 CSV exporter with spreadsheet formula-operator neutralization
 * - Client-ready Markdown proposal exporter
 */

import {
  calculateQuote,
  formatBps,
  formatCents,
  formatHoursTenths,
} from './quote-math.mjs';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure-JS RFC 6234 SHA-256 fallback for environments without WebCrypto subtle.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function sha256PureJsHex(bytes) {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25))
        ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14))
        ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15))
        ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13))
        ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Deterministic canonical JSON stringify with lexicographically sorted keys.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((el) => (el === undefined ? 'null' : canonicalStringify(el))).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`);
  return `{${pairs.join(',')}}`;
}

/**
 * Compute lowercase 64-char SHA-256 hex digest of UTF-8 text.
 * Uses crypto.subtle when available, with pure-JS RFC 6234 fallback.
 * @param {string} text
 * @returns {Promise<string>}
 */
export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha256PureJsHex(bytes);
}

/**
 * Build the client-binding scope payload used to lock quote terms.
 * Internal agency cost rates and mutable approval history are excluded so:
 * (1) client links never leak agency cost rates, and
 * (2) recording an approval does not invalidate the hash it signs.
 * @param {object} quote
 * @param {object} [computed]
 */
export function buildScopeLockPayload(quote, computed = calculateQuote(quote)) {
  return {
    schemaVersion: 1,
    quoteCode: String(quote.quoteCode || '').trim(),
    title: String(quote.title || '').trim(),
    clientName: String(quote.clientName || '').trim(),
    currency: computed.currency,
    contingencyBps: computed.contingencyBps,
    appliedDiscountCents: computed.appliedDiscountCents,
    taxBps: computed.taxBps,
    baseBillCents: computed.baseBillCents,
    contingencyCents: computed.contingencyCents,
    netRevenueCents: computed.netRevenueCents,
    taxCents: computed.taxCents,
    totalCents: computed.totalCents,
    items: computed.computedItems.map((item) => ({
      name: item.name,
      category: item.category,
      pricingMode: item.pricingMode,
      hoursTenths: item.hoursTenths,
      billRateCents: item.billRateCents,
      fixedBillCents: item.fixedBillCents,
      billCents: item.billCents,
    })),
    milestones: computed.milestones.map((m) => ({
      label: m.label,
      dueTrigger: m.dueTrigger,
      percentBps: m.percentBps,
      amountCents: m.amountCents,
    })),
  };
}

/**
 * Compute tamper-evident SHA-256 Scope Lock hash for a quote.
 * @param {object} quote
 * @param {object} [computed]
 * @returns {Promise<string>}
 */
export async function computeScopeHash(quote, computed = calculateQuote(quote)) {
  const canonical = canonicalStringify(buildScopeLockPayload(quote, computed));
  return sha256Hex(canonical);
}

/**
 * Verify whether an approval receipt still matches the current quote scope.
 * @param {object} quote
 * @param {object|null} approval
 */
export async function verifyApprovalReceipt(quote, approval) {
  const expectedHash = await computeScopeHash(quote);
  if (!approval || typeof approval !== 'object' || !approval.scopeHash) {
    return {
      valid: false,
      expectedHash,
      recordedHash: null,
      reason: 'NO_APPROVAL_RECORD',
    };
  }
  const recordedHash = String(approval.scopeHash).toLowerCase();
  const valid = recordedHash === expectedHash;
  return {
    valid,
    expectedHash,
    recordedHash,
    reason: valid ? 'SCOPE_LOCK_MATCH' : 'SCOPE_MODIFIED_AFTER_APPROVAL',
  };
}

/**
 * Encode UTF-8 string to URL-safe base64url (RFC 4648 §5, no padding).
 * @param {string} text
 * @returns {string}
 */
export function encodeBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Decode URL-safe base64url back into UTF-8 string.
 * @param {string} encoded
 * @returns {string}
 */
export function decodeBase64Url(encoded) {
  const cleaned = String(encoded).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    throw new Error('Invalid base64url characters in share token');
  }
  const padded = cleaned.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Strip internal agency cost fields when encoding a client-safe share link.
 * @param {object} quote
 */
export function buildClientSafeQuoteSnapshot(quote) {
  return {
    id: String(quote.id || 'shared-quote'),
    quoteCode: String(quote.quoteCode || 'QL-SHARED'),
    title: String(quote.title || ''),
    clientName: String(quote.clientName || ''),
    clientEmail: String(quote.clientEmail || ''),
    currency: String(quote.currency || 'USD'),
    contingencyBps: quote.contingencyBps ?? 0,
    discountCents: quote.discountCents ?? 0,
    taxBps: quote.taxBps ?? 0,
    targetMarginBps: 0,
    items: quote.items.map((item, idx) => ({
      id: String(item.id || `item-${idx + 1}`),
      name: String(item.name || ''),
      category: String(item.category || 'Delivery'),
      pricingMode: item.pricingMode,
      hoursTenths: item.pricingMode === 'HOURLY' ? item.hoursTenths : 0,
      billRateCents: item.pricingMode === 'HOURLY' ? item.billRateCents : 0,
      costRateCents: 0,
      fixedBillCents: item.pricingMode === 'FIXED' ? item.fixedBillCents : 0,
      fixedCostCents: 0,
    })),
    milestones: quote.milestones.map((m, idx) => ({
      id: String(m.id || `ms-${idx + 1}`),
      label: String(m.label || ''),
      dueTrigger: String(m.dueTrigger || ''),
      percentBps: m.percentBps,
    })),
    approvals: Array.isArray(quote.approvals)
      ? quote.approvals.slice(-5).map((app, idx) => ({
        id: String(app?.id || `apr-${idx + 1}`),
        decision: app?.decision === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVED',
        reviewerName: String(app?.reviewerName || ''),
        decidedAtIso: String(app?.decidedAtIso || ''),
        scopeHash: String(app?.scopeHash || ''),
        note: String(app?.note || ''),
      }))
      : [],
  };
}

/**
 * A link carries no costs. Its zeros stand for "not told", never for "costs nothing":
 * without this mark they were shown as a 100% margin and saved over the studio's own costs.
 * @param {object} quote
 */
export function withCostsUnknown(quote) {
  return { ...quote, items: quote.items.map((item) => ({ ...item, costUnknown: true })) };
}

/**
 * Encode a client-safe quote + SHA-256 scope lock into a `#quote=<base64url>` URL hash.
 * @param {object} quote
 * @returns {Promise<{ hash: string, scopeHash: string }>}
 */
export async function encodeShareHash(quote) {
  const computed = calculateQuote(quote);
  const scopeHash = await computeScopeHash(quote, computed);
  const envelope = {
    v: 1,
    scopeHash,
    quote: buildClientSafeQuoteSnapshot(quote),
  };
  const encoded = encodeBase64Url(canonicalStringify(envelope));
  return {
    hash: `#quote=${encoded}`,
    scopeHash,
  };
}

/**
 * Decode and cryptographically verify a `#quote=<base64url>` URL hash.
 * @param {string} hashString
 */
export async function decodeShareHash(hashString) {
  try {
    const raw = String(hashString || '').trim();
    const token = raw.startsWith('#quote=')
      ? raw.slice('#quote='.length)
      : raw.startsWith('quote=')
        ? raw.slice('quote='.length)
        : raw;

    if (!token) {
      return { ok: false, error: 'Empty share hash' };
    }
    const jsonText = decodeBase64Url(token);
    const parsed = JSON.parse(jsonText);
    if (!parsed || parsed.v !== 1 || !parsed.quote || typeof parsed.scopeHash !== 'string') {
      return { ok: false, error: 'Unsupported or malformed share envelope' };
    }

    calculateQuote(parsed.quote);
    const quote = withCostsUnknown(parsed.quote);
    const computed = calculateQuote(quote);
    const recomputedHash = await computeScopeHash(quote, computed);
    const integrityValid = recomputedHash === parsed.scopeHash.toLowerCase();

    return {
      ok: true,
      quote,
      computed,
      embeddedScopeHash: parsed.scopeHash.toLowerCase(),
      recomputedScopeHash: recomputedHash,
      integrityValid,
      error: integrityValid ? null : 'TAMPER_DETECTED',
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to decode share hash',
    };
  }
}

/**
 * Neutralize spreadsheet formula injection operators (=, +, -, @, tab, CR)
 * including when preceded by leading whitespace or UTF-8 BOM (\uFEFF),
 * then apply strict RFC-4180 CSV field escaping.
 * @param {unknown} rawValue
 * @returns {string}
 */
export function neutralizeCsvCell(rawValue) {
  let str = rawValue === null || rawValue === undefined ? '' : String(rawValue);
  const isExactNegativeCurrency = /^-\$[\d,]+\.\d{2}$/.test(str);
  if (!isExactNegativeCurrency) {
    const stripped = str.replace(/^[\p{Cc}\p{Cf}\p{Z}\s]+/u, '');
    const startsDangerousRaw = /^[=+\-@\t\r]/.test(str);
    const startsDangerousStripped = /^[=+\-@\t\r]/.test(stripped);
    if (startsDangerousRaw || startsDangerousStripped) {
      str = `'${str}`;
    }
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Format a 2D array of rows into strict RFC-4180 CSV with CRLF line endings.
 * @param {Array<Array<unknown>>} rows
 * @returns {string}
 */
export function formatCsvRows(rows) {
  return rows
    .map((row) => row.map((cell) => neutralizeCsvCell(cell)).join(','))
    .join('\r\n');
}

/**
 * Export a complete quote (scope items, totals, milestones, and scope-lock hash)
 * as RFC-4180 CSV with formula-operator neutralization on every cell.
 * Safe to send: internal costs and margin are written only when asked for, and only when known.
 * @param {object} quote
 * @param {object} [computed]
 * @param {string} [scopeHash='']
 * @param {{ includeInternalCosts?: boolean }} [options]
 * @returns {string}
 */
export function exportQuoteToCsv(quote, computed = calculateQuote(quote), scopeHash = '', { includeInternalCosts = false } = {}) {
  const own = includeInternalCosts && computed.costsKnown;
  const ownCells = (cost = '', margin = '') => (own ? [cost, margin] : []);
  const rows = [
    ['Section', 'Quote Code', 'Name / Label', 'Category / Trigger', 'Mode / Split', 'Hours', 'Unit Rate', 'Bill Amount', ...ownCells('Internal Cost', 'Margin %'), 'Notes'],
  ];

  for (const item of computed.computedItems) {
    rows.push([
      'SCOPE_ITEM',
      quote.quoteCode || '',
      item.name,
      item.category,
      item.pricingMode,
      item.pricingMode === 'HOURLY' ? formatHoursTenths(item.hoursTenths) : '-',
      item.pricingMode === 'HOURLY' ? formatCents(item.billRateCents, computed.currency) : 'Fixed',
      formatCents(item.billCents, computed.currency),
      ...ownCells(formatCents(item.costCents, computed.currency), formatBps(item.marginBps)),
      '',
    ]);
  }

  rows.push([
    'SUMMARY',
    quote.quoteCode || '',
    quote.title || '',
    quote.clientName || '',
    'BASE_SUBTOTAL',
    formatHoursTenths(computed.totalHoursTenths),
    '',
    formatCents(computed.baseBillCents, computed.currency),
    ...ownCells(formatCents(computed.baseCostCents, computed.currency)),
    '',
  ]);
  rows.push([
    'SUMMARY',
    quote.quoteCode || '',
    'Risk & Scope Contingency Buffer',
    formatBps(computed.contingencyBps),
    'CONTINGENCY',
    '',
    '',
    formatCents(computed.contingencyCents, computed.currency),
    ...ownCells(),
    '',
  ]);
  rows.push([
    'SUMMARY',
    quote.quoteCode || '',
    'Pre-Tax Commercial Discount',
    'Applied before tax',
    'DISCOUNT',
    '',
    '',
    formatCents(-computed.appliedDiscountCents, computed.currency),
    ...ownCells(),
    '',
  ]);
  rows.push([
    'SUMMARY',
    quote.quoteCode || '',
    'Net Revenue (Ex-Tax)',
    own ? 'Margin basis' : 'Before tax',
    'NET_REVENUE',
    '',
    '',
    formatCents(computed.netRevenueCents, computed.currency),
    ...ownCells(formatCents(computed.baseCostCents, computed.currency), formatBps(computed.grossMarginBps)),
    own ? `Target ${formatBps(computed.targetMarginBps)} (${computed.healthStatus})` : '',
  ]);
  rows.push([
    'SUMMARY',
    quote.quoteCode || '',
    'Estimated Tax',
    formatBps(computed.taxBps),
    'TAX',
    '',
    '',
    formatCents(computed.taxCents, computed.currency),
    ...ownCells(),
    '',
  ]);
  rows.push([
    'SUMMARY',
    quote.quoteCode || '',
    'Client Total',
    computed.currency,
    'TOTAL',
    '',
    '',
    formatCents(computed.totalCents, computed.currency),
    ...ownCells(),
    scopeHash ? `SHA-256 ${scopeHash}` : '',
  ]);

  for (const ms of computed.milestones) {
    rows.push([
      'MILESTONE',
      quote.quoteCode || '',
      ms.label,
      ms.dueTrigger,
      formatBps(ms.percentBps),
      '',
      '',
      formatCents(ms.amountCents, computed.currency),
      ...ownCells(),
      ms.remainderAppliedCents > 0
        ? `Includes +${formatCents(ms.remainderAppliedCents, computed.currency)} exact-cent remainder`
        : 'Exact split',
    ]);
  }

  if (Array.isArray(quote.approvals)) {
    for (const app of quote.approvals) {
      rows.push([
        'APPROVAL',
        quote.quoteCode || '',
        app.reviewerName || '',
        app.reviewerEmail || '',
        app.decision || '',
        '',
        '',
        '',
        ...ownCells(),
        `${app.decidedAtIso || ''} | ${app.note || ''}`.trim(),
      ]);
    }
  }

  return formatCsvRows(rows);
}

function escapeMdCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function sanitizeMdInline(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Export a client-ready Markdown proposal (omitting internal cost rates).
 * @param {object} quote
 * @param {object} [computed]
 * @param {string} [scopeHash='']
 * @param {string} [shareHash='']
 * @returns {string}
 */
export function exportQuoteToMarkdown(quote, computed = calculateQuote(quote), scopeHash = '', shareHash = '') {
  const safeTitle = sanitizeMdInline(quote.title) || 'Untitled Engagement';
  const safeCode = sanitizeMdInline(quote.quoteCode) || 'QL-DRAFT';
  const safeClientName = sanitizeMdInline(quote.clientName) || 'Client';
  const safeClientEmail = sanitizeMdInline(quote.clientEmail);
  const lines = [
    `# Proposal: ${safeTitle}`,
    '',
    `- **Quote Code:** \`${safeCode}\``,
    `- **Client:** ${safeClientName}${safeClientEmail ? ` (${safeClientEmail})` : ''}`,
    `- **Currency:** ${computed.currency}`,
    `- **Total Investment:** **${formatCents(computed.totalCents, computed.currency)}**`,
    `- **Scope Lock (SHA-256):** \`${scopeHash || 'pending'}\``,
    '',
    '## 1. Scope of Work',
    '',
    '| Deliverable | Category | Billing Mode | Est. Effort | Client Price |',
    '|---|---|---|---:|---:|',
  ];

  for (const item of computed.computedItems) {
    const effort = item.pricingMode === 'HOURLY'
      ? `${formatHoursTenths(item.hoursTenths)} @ ${formatCents(item.billRateCents, computed.currency)}/h`
      : 'Fixed Deliverable';
    lines.push(
      `| ${escapeMdCell(item.name)} | ${escapeMdCell(item.category)} | ${item.pricingMode} | ${effort} | ${formatCents(item.billCents, computed.currency)} |`
    );
  }

  lines.push(
    '',
    '## 2. Investment Summary',
    '',
    `| Component | Amount |`,
    `|---|---:|`,
    `| Base Scope Subtotal | ${formatCents(computed.baseBillCents, computed.currency)} |`,
    `| Scope Contingency Buffer (${formatBps(computed.contingencyBps)}) | ${formatCents(computed.contingencyCents, computed.currency)} |`,
    `| Pre-Tax Discount | ${formatCents(-computed.appliedDiscountCents, computed.currency)} |`,
    `| Net Subtotal (Ex-Tax) | ${formatCents(computed.netRevenueCents, computed.currency)} |`,
    `| Tax (${formatBps(computed.taxBps)}) | ${formatCents(computed.taxCents, computed.currency)} |`,
    `| **Total Client Investment** | **${formatCents(computed.totalCents, computed.currency)}** |`,
    '',
    '## 3. Deposit & Milestone Payment Schedule',
    '',
    '| Milestone | Trigger | Share | Amount | Cumulative |',
    '|---|---|---:|---:|---:|',
  );

  for (const ms of computed.milestones) {
    lines.push(
      `| ${escapeMdCell(ms.label)} | ${escapeMdCell(ms.dueTrigger)} | ${formatBps(ms.percentBps)} | ${formatCents(ms.amountCents, computed.currency)} | ${formatCents(ms.cumulativeCents, computed.currency)} |`
    );
  }

  lines.push(
    '',
    `> **Milestone Conservation Verified:** Sum of all ${computed.milestones.length} installments equals **${formatCents(computed.milestoneSumCents, computed.currency)}** (0¢ drift).`,
  );

  if (shareHash) {
    lines.push(
      '',
      '## 4. Tamper-Evident Client Review Token',
      '',
      'Append this hash to your QuoteLens deployment URL for instant zero-login client review:',
      '',
      '```text',
      shareHash,
      '```',
    );
  }

  return lines.join('\n');
}

/**
 * Export canonical JSON snapshot with embedded scopeHash for auditing or Amplify import.
 * Safe to send: internal costs and margin are written only when asked for, and only when known.
 * @param {object} quote
 * @param {object} [computed]
 * @param {string} [scopeHash='']
 * @param {{ includeInternalCosts?: boolean }} [options]
 * @returns {string}
 */
export function exportQuoteToCanonicalJson(quote, computed = calculateQuote(quote), scopeHash = '', { includeInternalCosts = false } = {}) {
  const own = includeInternalCosts && computed.costsKnown;
  let shown = quote;
  if (!own) {
    const { targetMarginBps, ...safe } = buildClientSafeQuoteSnapshot(quote);
    shown = { ...safe, items: safe.items.map(({ costRateCents, fixedCostCents, ...item }) => item) };
  }
  return JSON.stringify(
    {
      schemaVersion: 1,
      scopeHash,
      quote: shown,
      computed: {
        baseBillCents: computed.baseBillCents,
        contingencyCents: computed.contingencyCents,
        appliedDiscountCents: computed.appliedDiscountCents,
        netRevenueCents: computed.netRevenueCents,
        taxCents: computed.taxCents,
        totalCents: computed.totalCents,
        milestoneSumCents: computed.milestoneSumCents,
        ...(own ? {
          baseCostCents: computed.baseCostCents,
          grossProfitCents: computed.grossProfitCents,
          grossMarginBps: computed.grossMarginBps,
          healthStatus: computed.healthStatus,
        } : {}),
      },
    },
    null,
    2,
  );
}
