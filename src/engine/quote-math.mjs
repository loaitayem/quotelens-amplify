/**
 * QuoteLens Core Financial & Margin Engine (Zero Dependencies)
 *
 * All monetary amounts are exact safe-integer cents.
 * All rates/percentages are exact safe-integer basis points (10000 bps = 100.00%).
 * All hourly quantities are exact safe-integer tenths of an hour (10 = 1.0 hr).
 * Zero IEEE-754 floating-point arithmetic is used in monetary calculations.
 */

const CURRENCY_PREFIX = Object.freeze({
  USD: '$',
  EUR: 'EUR ',
  GBP: 'GBP ',
  CAD: 'CAD ',
  AUD: 'AUD ',
});

/**
 * Exact half-up integer division using BigInt: rounds .5 away from zero.
 * @param {number|bigint} numerator
 * @param {number|bigint} denominator
 * @returns {number}
 */
export function roundHalfUpDiv(numerator, denominator) {
  const n = typeof numerator === 'bigint' ? numerator : BigInt(Math.trunc(numerator));
  const d = typeof denominator === 'bigint' ? denominator : BigInt(Math.trunc(denominator));
  if (d === 0n) {
    throw new RangeError('Division by zero in roundHalfUpDiv');
  }
  const negative = (n < 0n) !== (d < 0n);
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  const rounded = (2n * absN + absD) / (2n * absD);
  const signed = negative ? -rounded : rounded;
  const result = Number(signed);
  if (!Number.isSafeInteger(result)) {
    throw new RangeError('Numeric overflow in roundHalfUpDiv');
  }
  return result;
}

/**
 * Parse a decimal string/number into an exact integer scaled by 10^scale
 * without floating-point drift (half-up rounding on extra fractional digits).
 * @param {string|number} raw
 * @param {number} scale
 * @param {{ allowNegative?: boolean, label?: string }} [options]
 * @returns {number}
 */
export function parseScaledDecimal(raw, scale, options = {}) {
  const { allowNegative = false, label = 'value' } = options;
  if (raw === null || raw === undefined || raw === '') {
    return 0;
  }
  if (typeof raw === 'number' && !Number.isFinite(raw)) {
    throw new RangeError(`Invalid non-finite ${label}`);
  }
  const text = String(raw).trim();
  // A comma is accepted only as a thousands mark in groups of three (1,200.50).
  // 9,99 or 1.200,50 are refused, never guessed (Horizon Tower, December 18, 2026).
  if (text.includes(',') && !/^[+-]?\$?\s?\d{1,3}(?:,\d{3})+(?:\.\d*)?\s?%?$/.test(text)) {
    throw new RangeError(`Unclear ${label}: ${text}. Use a dot for decimals, e.g. 9.99`);
  }
  const cleaned = text.replace(/[$,%\s]/g, '');
  if (cleaned === '') {
    return 0;
  }
  const match = /^([+-])?(\d+)(?:\.(\d*))?$|^([+-])?\.(\d+)$/.exec(cleaned);
  if (!match) {
    throw new RangeError(`Invalid decimal format for ${label}: ${String(raw)}`);
  }
  const signChar = match[1] || match[4] || '+';
  const wholePart = match[2] || '0';
  const fracPart = match[3] ?? match[5] ?? '';
  if (signChar === '-' && !allowNegative) {
    throw new RangeError(`Negative ${label} is not allowed`);
  }

  const paddedFrac = fracPart.padEnd(scale + 1, '0');
  const keptFrac = scale > 0 ? paddedFrac.slice(0, scale) : '';
  const roundDigit = Number(paddedFrac.charAt(scale) || '0');
  let magnitude = BigInt(`${wholePart}${keptFrac}`);
  if (roundDigit >= 5) {
    magnitude += 1n;
  }
  const signed = signChar === '-' ? -magnitude : magnitude;
  const out = Number(signed);
  if (!Number.isSafeInteger(out)) {
    throw new RangeError(`Overflow parsing ${label}`);
  }
  return out;
}

export function parseDollarsToCents(raw, options = {}) {
  return parseScaledDecimal(raw, 2, { label: 'dollar amount', ...options });
}

export function parsePercentToBps(raw, options = {}) {
  return parseScaledDecimal(raw, 2, { label: 'percentage', ...options });
}

export function parseHoursToTenths(raw, options = {}) {
  return parseScaledDecimal(raw, 1, { label: 'hours', ...options });
}

function assertSafeInt(value, label, { min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
  if (value < min || value > max) {
    throw new RangeError(`${label} out of range [${min}, ${max}]: ${value}`);
  }
  return value;
}

/**
 * Deterministic currency formatting from exact integer cents.
 * @param {number} cents
 * @param {string} [currency='USD']
 * @returns {string}
 */
export function formatCents(cents, currency = 'USD') {
  assertSafeInt(cents, 'cents');
  const prefix = CURRENCY_PREFIX[currency] || `${currency} `;
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remCents = String(abs % 100).padStart(2, '0');
  const grouped = String(dollars).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${prefix}${grouped}.${remCents}`;
}

/**
 * Deterministic basis-point formatting (e.g., 4250 -> "42.50%").
 * @param {number} bps
 * @returns {string}
 */
export function formatBps(bps) {
  assertSafeInt(bps, 'bps');
  const sign = bps < 0 ? '-' : '';
  const abs = Math.abs(bps);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}%`;
}

/**
 * Deterministic tenths-of-an-hour formatting (e.g., 125 -> "12.5h").
 * @param {number} tenths
 * @returns {string}
 */
export function formatHoursTenths(tenths) {
  assertSafeInt(tenths, 'hoursTenths');
  const sign = tenths < 0 ? '-' : '';
  const abs = Math.abs(tenths);
  const whole = Math.floor(abs / 10);
  const frac = abs % 10;
  return `${sign}${whole}.${frac}h`;
}

/**
 * Compute exact integer cents for a single scope line item.
 * @param {object} item
 */
export function computeLineItem(item) {
  if (!item || typeof item !== 'object') {
    throw new TypeError('Scope item must be an object');
  }
  const pricingMode = item.pricingMode === 'FIXED' ? 'FIXED' : item.pricingMode === 'HOURLY' ? 'HOURLY' : null;
  if (!pricingMode) {
    throw new RangeError(`Unsupported pricingMode: ${String(item.pricingMode)}`);
  }

  let billCents = 0;
  let costCents = 0;
  let hoursTenths = 0;

  if (pricingMode === 'HOURLY') {
    hoursTenths = assertSafeInt(item.hoursTenths ?? 0, 'hoursTenths', { min: 0 });
    const billRateCents = assertSafeInt(item.billRateCents ?? 0, 'billRateCents', { min: 0 });
    const costRateCents = assertSafeInt(item.costRateCents ?? 0, 'costRateCents', { min: 0 });
    billCents = roundHalfUpDiv(BigInt(hoursTenths) * BigInt(billRateCents), 10n);
    costCents = roundHalfUpDiv(BigInt(hoursTenths) * BigInt(costRateCents), 10n);
  } else {
    billCents = assertSafeInt(item.fixedBillCents ?? 0, 'fixedBillCents', { min: 0 });
    costCents = assertSafeInt(item.fixedCostCents ?? 0, 'fixedCostCents', { min: 0 });
  }

  const grossProfitCents = billCents - costCents;
  const marginBps = billCents > 0
    ? roundHalfUpDiv(BigInt(grossProfitCents) * 10000n, BigInt(billCents))
    : 0;

  return {
    id: String(item.id || ''),
    name: String(item.name || '').trim(),
    category: String(item.category || 'Delivery').trim(),
    pricingMode,
    hoursTenths,
    billRateCents: pricingMode === 'HOURLY' ? item.billRateCents : 0,
    costRateCents: pricingMode === 'HOURLY' ? item.costRateCents : 0,
    fixedBillCents: pricingMode === 'FIXED' ? item.fixedBillCents : 0,
    fixedCostCents: pricingMode === 'FIXED' ? item.fixedCostCents : 0,
    costUnknown: item.costUnknown === true,
    billCents,
    costCents,
    grossProfitCents,
    marginBps,
  };
}

/**
 * Allocate totalCents across milestones so that sum(amountCents) === totalCents
 * with zero floating-point or 1-cent drift. Remainder cents are allocated
 * deterministically to the final milestone with percentBps > 0.
 * @param {number} totalCents
 * @param {Array<object>} milestones
 */
export function allocateMilestones(totalCents, milestones) {
  assertSafeInt(totalCents, 'totalCents', { min: 0 });
  if (!Array.isArray(milestones) || milestones.length === 0) {
    throw new RangeError('At least one milestone is required');
  }

  let totalBps = 0;
  let lastNonZeroIndex = -1;
  const validated = milestones.map((m, idx) => {
    const percentBps = assertSafeInt(m.percentBps, `milestone[${idx}].percentBps`, { min: 0, max: 10000 });
    totalBps += percentBps;
    if (percentBps > 0) {
      lastNonZeroIndex = idx;
    }
    return {
      id: String(m.id || `ms-${idx + 1}`),
      label: String(m.label || `Milestone ${idx + 1}`).trim(),
      dueTrigger: String(m.dueTrigger || 'Upon completion').trim(),
      percentBps,
    };
  });

  if (totalBps !== 10000) {
    throw new RangeError(`Milestone percentages must sum to 100.00% (10000 bps), got ${formatBps(totalBps)}`);
  }

  const totalBig = BigInt(totalCents);
  let sumFloorCents = 0;
  const floors = validated.map((m) => {
    const floorVal = Number((totalBig * BigInt(m.percentBps)) / 10000n);
    sumFloorCents += floorVal;
    return floorVal;
  });

  const remainderCents = totalCents - sumFloorCents;
  const targetIdx = lastNonZeroIndex >= 0 ? lastNonZeroIndex : validated.length - 1;

  let cumulativeCents = 0;
  return validated.map((m, idx) => {
    const remainderAppliedCents = idx === targetIdx ? remainderCents : 0;
    const amountCents = floors[idx] + remainderAppliedCents;
    cumulativeCents += amountCents;
    return {
      ...m,
      amountCents,
      remainderAppliedCents,
      cumulativeCents,
    };
  });
}

/**
 * Calculate the complete QuoteLens financial model from a quote object.
 * Discount ordering: Discount applies BEFORE tax.
 * Margin basis: Gross margin is computed on net revenue excluding pass-through tax.
 * @param {object} quote
 */
export function calculateQuote(quote) {
  if (!quote || typeof quote !== 'object') {
    throw new TypeError('Quote must be an object');
  }
  if (!Array.isArray(quote.items) || quote.items.length === 0) {
    throw new RangeError('Quote must contain at least one scope item');
  }

  const contingencyBps = assertSafeInt(quote.contingencyBps ?? 0, 'contingencyBps', { min: 0, max: 10000 });
  const discountCents = assertSafeInt(quote.discountCents ?? 0, 'discountCents', { min: 0 });
  const taxBps = assertSafeInt(quote.taxBps ?? 0, 'taxBps', { min: 0, max: 5000 });
  const targetMarginBps = assertSafeInt(quote.targetMarginBps ?? 4000, 'targetMarginBps', { min: 0, max: 9500 });

  const computedItems = quote.items.map((item) => computeLineItem(item));

  let baseBillCents = 0;
  let baseCostCents = 0;
  let totalHoursTenths = 0;
  let hourlyBillCents = 0;
  let hourlyCostCents = 0;

  for (const item of computedItems) {
    baseBillCents += item.billCents;
    baseCostCents += item.costCents;
    totalHoursTenths += item.hoursTenths;
    if (item.pricingMode === 'HOURLY') {
      hourlyBillCents += item.billCents;
      hourlyCostCents += item.costCents;
    }
  }

  const contingencyCents = roundHalfUpDiv(BigInt(baseBillCents) * BigInt(contingencyBps), 10000n);
  const preDiscountSubtotalCents = baseBillCents + contingencyCents;
  const appliedDiscountCents = Math.min(discountCents, preDiscountSubtotalCents);
  const discountedSubtotalCents = preDiscountSubtotalCents - appliedDiscountCents;
  const netRevenueCents = discountedSubtotalCents;
  const taxCents = roundHalfUpDiv(BigInt(discountedSubtotalCents) * BigInt(taxBps), 10000n);
  const totalCents = discountedSubtotalCents + taxCents;

  const grossProfitCents = netRevenueCents - baseCostCents;
  const grossMarginBps = netRevenueCents > 0
    ? roundHalfUpDiv(BigInt(grossProfitCents) * 10000n, BigInt(netRevenueCents))
    : 0;

  const meetsTargetMargin = grossMarginBps >= targetMarginBps;
  const marginGapBps = grossMarginBps - targetMarginBps;

  const blendedBillRateCents = totalHoursTenths > 0
    ? roundHalfUpDiv(BigInt(netRevenueCents) * 10n, BigInt(totalHoursTenths))
    : 0;
  const blendedCostRateCents = totalHoursTenths > 0
    ? roundHalfUpDiv(BigInt(baseCostCents) * 10n, BigInt(totalHoursTenths))
    : 0;

  const breakEvenHoursTenths = netRevenueCents > 0 && totalHoursTenths > 0
    ? roundHalfUpDiv(BigInt(baseCostCents) * BigInt(totalHoursTenths), BigInt(netRevenueCents))
    : 0;

  const overrunBufferHoursTenths = blendedCostRateCents > 0 && grossProfitCents > 0
    ? Number((BigInt(grossProfitCents) * 10n) / BigInt(blendedCostRateCents))
    : 0;

  let healthStatus = 'AT_RISK';
  if (grossProfitCents > 0 && grossMarginBps >= targetMarginBps) {
    healthStatus = 'HEALTHY';
  } else if (grossProfitCents > 0 && grossMarginBps >= targetMarginBps - 500) {
    healthStatus = 'WATCH';
  }

  const milestones = allocateMilestones(totalCents, quote.milestones);
  const milestoneSumCents = milestones.reduce((acc, m) => acc + m.amountCents, 0);

  return {
    currency: String(quote.currency || 'USD'),
    computedItems,
    // False for a quote that came through a link: its zero costs mean "not told", so no margin may be shown.
    costsKnown: computedItems.every((item) => !item.costUnknown),
    totalHoursTenths,
    hourlyBillCents,
    hourlyCostCents,
    baseBillCents,
    baseCostCents,
    contingencyBps,
    contingencyCents,
    preDiscountSubtotalCents,
    requestedDiscountCents: discountCents,
    appliedDiscountCents,
    discountedSubtotalCents,
    netRevenueCents,
    taxBps,
    taxCents,
    totalCents,
    grossProfitCents,
    grossMarginBps,
    targetMarginBps,
    meetsTargetMargin,
    marginGapBps,
    blendedBillRateCents,
    blendedCostRateCents,
    breakEvenHoursTenths,
    overrunBufferHoursTenths,
    healthStatus,
    milestones,
    milestoneSumCents,
  };
}
