/**
 * QuoteLens Studio UI Controller
 * Strict DOM safety: uses ONLY document.createElement / textContent (no raw HTML string sinks).
 */

import {
  calculateQuote,
  formatBps,
  formatCents,
  formatHoursTenths,
  parseDollarsToCents,
  parseHoursToTenths,
  parsePercentToBps,
} from './src/engine/quote-math.mjs';
import {
  computeScopeHash,
  decodeShareHash,
  encodeShareHash,
  exportQuoteToCanonicalJson,
  exportQuoteToCsv,
  exportQuoteToMarkdown,
  verifyApprovalReceipt,
} from './src/engine/share-codec.mjs';
import {
  createQuoteStore,
  detectAmplifyOutputs,
} from './src/engine/amplify-adapter.mjs';
import {
  createBlankQuote,
  getTemplateByKey,
  getTemplates,
} from './src/engine/templates.mjs';

const THEME_KEY = 'quotelens.v1.theme';

const state = {
  store: null,
  savedQuotes: [],
  quote: getTemplateByKey('webapp-mvp'),
  computed: null,
  scopeHash: '',
  activeTab: 'builder',
  exportFormat: 'csv',
  /** The open link, or null. `working`: the maker looks at the quote being worked on, not at one that came in. */
  link: null,
  /** The figures of the saved quote this one started from: what differs is not kept yet. */
  asKept: null,
  /** Quotes with typed figures that something else was loaded over, each with its `asKept`. */
  aside: [],
  exportWithCosts: false,
  lastShareUrl: '',
};

// Where the client looks, or a page may be stored for the client, the studio's figures are taken out
// of the page into this drawer. Hidden in the page, "Save page as" still wrote them into the file.
const drawer = document.createDocumentFragment();
const taken = [];

function byId(id) {
  return document.getElementById(id) || drawer.getElementById(id);
}

function clearElement(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function showToast(message) {
  const bar = byId('toast-bar');
  bar.textContent = message;
  bar.classList.remove('hidden');
  window.clearTimeout(showToast._timer);
  showToast._timer = window.setTimeout(() => {
    bar.classList.add('hidden');
  }, 3600);
}

function centsToInputValue(cents) {
  return (cents / 100).toFixed(2);
}

function bpsToInputValue(bps) {
  return (bps / 100).toFixed(2).replace(/\.00$/, '');
}

function tenthsToInputValue(tenths) {
  return (tenths / 10).toFixed(1).replace(/\.0$/, '');
}

/** The amount in a box. When it is rounded or cut to the highest one allowed, the note under the box says what counts. */
function amountIn(box, parse, format, highest = Infinity) {
  const amount = Math.min(highest, parse(box.value || '0'));
  const counted = format(amount);
  if (Number(box.value.replace(/[$,%\s]/g, '')) !== Number(counted)) box.dataset.amountCounted = counted;
  return amount;
}

function getMilestoneTotalBps(milestones) {
  return milestones.reduce((acc, m) => acc + (Number(m.percentBps) || 0), 0);
}

/** Costs and margin are the studio's: never on a client link, and not told by a quote that came through one. */
function showsOwnFigures() {
  return !state.link && state.computed !== null && state.computed.costsKnown;
}

/**
 * 'client': a link is open. 'preview': the studio looks at what the client gets.
 * Both take everything marked `studio-only` out of the page; 'studio' puts it back in its place.
 */
function applyView() {
  const view = state.link ? 'client' : state.activeTab === 'approval' ? 'preview' : 'studio';
  document.documentElement.dataset.view = view;
  for (const { node, place } of taken.splice(0)) {
    if (place.isConnected) place.replaceWith(node);
    else node.remove();
  }
  if (view === 'studio') return;
  for (const node of document.querySelectorAll('.studio-only')) {
    const place = document.createComment('');
    node.replaceWith(place);
    drawer.appendChild(node);
    taken.push({ node, place });
  }
}

const TYPED = ['quoteCode', 'title', 'clientName', 'clientEmail', 'currency', 'contingencyBps',
  'discountCents', 'taxBps', 'targetMarginBps', 'targetTold', 'items', 'milestones'];
const typedIn = (quote) => JSON.stringify(TYPED.map((field) => quote[field]));

/**
 * The boxes in both tables write into the quote they were drawn for. So the quote is replaced only here,
 * together with its boxes; before, everything typed into them after a save went nowhere.
 */
async function setQuote(quote, { asKept = typedIn(quote) } = {}) {
  state.quote = JSON.parse(JSON.stringify(quote));
  state.asKept = asKept;
  syncMetadataInputs();
  renderScopeItemsTable();
  renderMilestonesTable();
  renderSavedQuotesSelect();
  if (getMilestoneTotalBps(state.quote.milestones) !== 10000) {
    // No totals can be worked out yet; those on the screen belong to the quote before.
    for (const id of ['kpi-total', 'kpi-net-rev', 'kpi-margin', 'kpi-overrun']) byId(id).textContent = '—';
    for (const id of ['kpi-hash', 'approval-scope-hash', 'tamper-status-badge']) byId(id).textContent = '—';
    for (const id of ['kpi-cost-sub', 'kpi-breakeven', 'waterfall-list', 'client-preview-body', 'export-preview', 'approval-history-list']) clearElement(byId(id));
    byId('tamper-status-badge').className = 'badge badge-info';
    byId('tamper-alert-box').classList.add('hidden');
    byId('client-preview-code').textContent = state.quote.quoteCode || 'QL-DRAFT';
  }
  await recomputeAndRenderDynamic();
}

function hasUnsaved() {
  return state.asKept !== null && typedIn(state.quote) !== state.asKept;
}

/** Did the open link come in, or is it the maker's own preview of the quote being worked on? */
const cameIn = () => state.link !== null && !state.link.working;

/** The figures changed on a link that came in, as a quote of the studio's, still to be saved. */
async function editTakenOffLink() {
  const quote = await state.store.placeLinkEdit(state.link.quote, state.quote);
  const stored = await state.store.getQuote(quote.id);
  return { quote, asKept: stored ? typedIn(stored) : '' };
}

/** What is typed and not saved stays within reach when something else is loaded over it. */
async function putAsideUnsaved() {
  if (!hasUnsaved()) return '';
  const left = cameIn() ? await editTakenOffLink() : { quote: state.quote, asKept: state.asKept };
  const { quote } = left;
  state.aside.unshift(left);
  return `. Your changes to ${quote.quoteCode || 'the last quote'} are not saved. You'll find them under Saved Quotes.`;
}

function setActiveTab(tabName) {
  state.activeTab = tabName;
  applyView();
  const tabButtons = document.querySelectorAll('.tab-btn');
  for (const btn of tabButtons) {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  const panels = [
    ['builder', byId('panel-builder')],
    ['milestones', byId('panel-milestones')],
    ['approval', byId('panel-approval')],
    ['export', byId('panel-export')],
  ];
  for (const [key, panel] of panels) {
    const active = key === tabName;
    panel.classList.toggle('active', active);
    panel.classList.toggle('hidden', !active);
  }
}

function syncMetadataInputs() {
  byId('input-quote-code').value = state.quote.quoteCode || '';
  byId('input-title').value = state.quote.title || '';
  byId('input-client-name').value = state.quote.clientName || '';
  byId('input-client-email').value = state.quote.clientEmail || '';
  byId('input-currency').value = state.quote.currency || 'USD';
  byId('input-contingency').value = bpsToInputValue(state.quote.contingencyBps ?? 0);
  byId('input-discount').value = centsToInputValue(state.quote.discountCents ?? 0);
  byId('input-tax').value = bpsToInputValue(state.quote.taxBps ?? 0);
  const targetNotTold = state.quote.targetMarginBps === 0 && !state.quote.targetTold && state.quote.items.some((item) => item.costUnknown);
  byId('input-target-margin').value = targetNotTold ? '' : bpsToInputValue(state.quote.targetMarginBps ?? 4500);
  for (const id of ['input-contingency', 'input-discount', 'input-tax', 'input-target-margin']) {
    // The note under a box is about what was typed for the quote before; a warning would hold back this one.
    const box = byId(id);
    box.setAttribute('aria-invalid', 'false');
    box.setCustomValidity('');
    if (box.nextElementSibling?.classList.contains('amount-warning')) box.nextElementSibling.hidden = true;
  }
}

function renderSavedQuotesSelect() {
  const select = byId('saved-quotes-select');
  clearElement(select);
  const placeholder = createEl('option', null, `Saved Quotes (${state.savedQuotes.length})`);
  placeholder.value = '';
  select.appendChild(placeholder);
  state.aside.forEach(({ quote: q }, index) => {
    const opt = createEl('option', null, `Not saved: ${q.quoteCode || 'DRAFT'} — ${q.title || 'Untitled'}`);
    opt.value = `aside:${index}`;
    select.appendChild(opt);
  });
  for (const q of state.savedQuotes) {
    const opt = createEl('option', null, `${q.quoteCode || 'DRAFT'} — ${q.title || 'Untitled'}`);
    opt.value = q.id;
    if (q.id === state.quote.id) {
      opt.selected = true;
    }
    select.appendChild(opt);
  }
}

function renderScopeItemsTable() {
  const tbody = byId('scope-items-tbody');
  clearElement(tbody);

  state.quote.items.forEach((item, index) => {
    const tr = createEl('tr');
    tr.dataset.itemIndex = String(index);

    // Deliverable Name
    const tdName = createEl('td');
    const nameInput = createEl('input', 'input-wide');
    nameInput.type = 'text';
    nameInput.value = item.name || '';
    nameInput.setAttribute('aria-label', `Deliverable ${index + 1} name`);
    nameInput.addEventListener('input', (e) => {
      item.name = e.target.value;
      recomputeAndRenderDynamic();
    });
    tdName.appendChild(nameInput);

    // Category
    const tdCat = createEl('td');
    const catInput = createEl('input');
    catInput.type = 'text';
    catInput.value = item.category || '';
    catInput.setAttribute('aria-label', `Deliverable ${index + 1} category`);
    catInput.addEventListener('input', (e) => {
      item.category = e.target.value;
      recomputeAndRenderDynamic();
    });
    tdCat.appendChild(catInput);

    // Mode
    const tdMode = createEl('td');
    const modeSelect = createEl('select');
    modeSelect.setAttribute('aria-label', `Deliverable ${index + 1} pricing mode`);
    const optHourly = createEl('option', null, 'HOURLY');
    optHourly.value = 'HOURLY';
    const optFixed = createEl('option', null, 'FIXED');
    optFixed.value = 'FIXED';
    modeSelect.appendChild(optHourly);
    modeSelect.appendChild(optFixed);
    modeSelect.value = item.pricingMode;
    modeSelect.addEventListener('change', (e) => {
      item.pricingMode = e.target.value === 'FIXED' ? 'FIXED' : 'HOURLY';
      if (item.told?.[item.pricingMode]) {
        // Typed before for this mode, a 0 included: nothing is worked out over it.
      } else if (item.pricingMode === 'FIXED' && item.fixedBillCents === 0 && item.billRateCents > 0) {
        item.fixedBillCents = Math.round((item.hoursTenths * item.billRateCents) / 10);
        if (!item.costUnknown && !item.fixedCostCents) item.fixedCostCents = Math.round((item.hoursTenths * item.costRateCents) / 10);
      } else if (item.pricingMode === 'HOURLY' && item.hoursTenths === 0) {
        item.hoursTenths = 100;
        item.billRateCents = item.billRateCents || 15000;
        if (!item.costUnknown) item.costRateCents = item.costRateCents || 7500;
      }
      renderScopeItemsTable();
      recomputeAndRenderDynamic();
    });
    tdMode.appendChild(modeSelect);

    // Hours
    const tdHours = createEl('td');
    if (item.pricingMode === 'HOURLY') {
      const hoursInput = createEl('input');
      hoursInput.type = 'text';
    hoursInput.inputMode = 'decimal';
      hoursInput.min = '0';
      hoursInput.step = '0.5';
      hoursInput.value = tenthsToInputValue(item.hoursTenths);
      hoursInput.setAttribute('aria-label', `Deliverable ${index + 1} hours`);
      hoursInput.addEventListener('input', (e) => {
        try {
          item.hoursTenths = amountIn(e.target, parseHoursToTenths, tenthsToInputValue);
          item.told = { ...item.told, HOURLY: true };
          recomputeAndRenderDynamic();
        } catch (err) {
          e.target.dataset.amountError = err.message;
        }
      });
      tdHours.appendChild(hoursInput);
    } else {
      tdHours.textContent = 'Fixed';
      tdHours.className = 'muted';
    }

    // Bill Rate / Fixed Bill
    const tdBill = createEl('td');
    const billInput = createEl('input');
    billInput.type = 'text';
    billInput.inputMode = 'decimal';
    billInput.min = '0';
    billInput.step = '5';
    billInput.value = centsToInputValue(item.pricingMode === 'HOURLY' ? item.billRateCents : item.fixedBillCents);
    billInput.setAttribute('aria-label', `Deliverable ${index + 1} bill amount`);
    billInput.addEventListener('input', (e) => {
      try {
        const cents = amountIn(e.target, parseDollarsToCents, centsToInputValue);
        if (item.pricingMode === 'HOURLY') {
          item.billRateCents = cents;
        } else {
          item.fixedBillCents = cents;
        }
        item.told = { ...item.told, [item.pricingMode]: true };
        recomputeAndRenderDynamic();
      } catch (err) {
        e.target.dataset.amountError = err.message;
      }
    });
    tdBill.appendChild(billInput);

    // Cost Rate / Fixed Cost
    const tdCost = createEl('td', 'studio-only');
    const costInput = createEl('input');
    costInput.type = 'text';
    costInput.inputMode = 'decimal';
    costInput.min = '0';
    costInput.step = '5';
    costInput.value = item.costUnknown ? '' : centsToInputValue(item.pricingMode === 'HOURLY' ? item.costRateCents : item.fixedCostCents);
    costInput.setAttribute('aria-label', `Deliverable ${index + 1} internal cost`);
    costInput.addEventListener('input', (e) => {
      try {
        const cents = amountIn(e.target, parseDollarsToCents, centsToInputValue);
        if (item.pricingMode === 'HOURLY') {
          item.costRateCents = cents;
        } else {
          item.fixedCostCents = cents;
        }
        item.told = { ...item.told, [item.pricingMode]: true };
        if (item.costUnknown !== undefined) item.costUnknown = e.target.value.trim() === '';
        recomputeAndRenderDynamic();
      } catch (err) {
        e.target.dataset.amountError = err.message;
      }
    });
    tdCost.appendChild(costInput);

    // Computed Price + Margin cells (updated live by updateRowComputedCells)
    const tdPrice = createEl('td', 'num');
    tdPrice.dataset.cell = 'bill';
    const tdMargin = createEl('td', 'num studio-only');
    tdMargin.dataset.cell = 'margin';

    // Remove button
    const tdAction = createEl('td', 'num');
    const removeBtn = createEl('button', 'btn btn-danger btn-sm', 'Remove');
    removeBtn.type = 'button';
    removeBtn.disabled = state.quote.items.length <= 1;
    removeBtn.addEventListener('click', () => {
      if (state.quote.items.length <= 1) return;
      state.quote.items.splice(index, 1);
      renderScopeItemsTable();
      recomputeAndRenderDynamic();
    });
    tdAction.appendChild(removeBtn);

    tr.append(tdName, tdCat, tdMode, tdHours, tdBill, tdCost, tdPrice, tdMargin, tdAction);
    tbody.appendChild(tr);
  });
  applyView();
}

function renderMilestonesTable() {
  const tbody = byId('milestones-tbody');
  clearElement(tbody);

  state.quote.milestones.forEach((ms, index) => {
    const tr = createEl('tr');
    tr.dataset.milestoneIndex = String(index);

    const tdLabel = createEl('td');
    const labelInput = createEl('input', 'input-wide');
    labelInput.type = 'text';
    labelInput.value = ms.label || '';
    labelInput.setAttribute('aria-label', `Milestone ${index + 1} label`);
    labelInput.addEventListener('input', (e) => {
      ms.label = e.target.value;
      recomputeAndRenderDynamic();
    });
    tdLabel.appendChild(labelInput);

    const tdTrigger = createEl('td');
    const triggerInput = createEl('input', 'input-wide');
    triggerInput.type = 'text';
    triggerInput.value = ms.dueTrigger || '';
    triggerInput.setAttribute('aria-label', `Milestone ${index + 1} payment trigger`);
    triggerInput.addEventListener('input', (e) => {
      ms.dueTrigger = e.target.value;
      recomputeAndRenderDynamic();
    });
    tdTrigger.appendChild(triggerInput);

    const tdPct = createEl('td');
    const pctInput = createEl('input');
    pctInput.type = 'text';
    pctInput.inputMode = 'decimal';
    pctInput.min = '0';
    pctInput.max = '100';
    pctInput.step = '0.01';
    pctInput.value = bpsToInputValue(ms.percentBps);
    pctInput.setAttribute('aria-label', `Milestone ${index + 1} split percent`);
    pctInput.addEventListener('input', (e) => {
      try {
        ms.percentBps = amountIn(e.target, parsePercentToBps, bpsToInputValue);
        recomputeAndRenderDynamic();
      } catch (err) {
        e.target.dataset.amountError = err.message;
      }
    });
    tdPct.appendChild(pctInput);

    const tdAmount = createEl('td', 'num');
    tdAmount.dataset.msCell = 'amount';

    const tdRem = createEl('td', 'num');
    tdRem.dataset.msCell = 'remainder';

    const tdCum = createEl('td', 'num');
    tdCum.dataset.msCell = 'cumulative';

    const tdAct = createEl('td', 'num');
    const removeBtn = createEl('button', 'btn btn-danger btn-sm', 'Remove');
    removeBtn.type = 'button';
    removeBtn.disabled = state.quote.milestones.length <= 1;
    removeBtn.addEventListener('click', () => {
      if (state.quote.milestones.length <= 1) return;
      state.quote.milestones.splice(index, 1);
      renderMilestonesTable();
      recomputeAndRenderDynamic();
    });
    tdAct.appendChild(removeBtn);

    tr.append(tdLabel, tdTrigger, tdPct, tdAmount, tdRem, tdCum, tdAct);
    tbody.appendChild(tr);
  });
}

function updateWaterfall(computed) {
  const list = byId('waterfall-list');
  clearElement(list);
  const cur = computed.currency;
  const own = computed.costsKnown;
  const rows = [
    ['Base Scope Subtotal', formatCents(computed.baseBillCents, cur), false],
    [`Contingency Buffer (${formatBps(computed.contingencyBps)})`, formatCents(computed.contingencyCents, cur), false],
    ['Pre-Tax Discount', formatCents(-computed.appliedDiscountCents, cur), false],
    [showsOwnFigures() ? 'Net Revenue (Margin Basis, Ex-Tax)' : 'Net Revenue (Ex-Tax)', formatCents(computed.netRevenueCents, cur), false],
    [`Tax (${formatBps(computed.taxBps)})`, formatCents(computed.taxCents, cur), false],
    ['Client Total Investment', formatCents(computed.totalCents, cur), true],
  ];
  const ownRows = own ? [
    ['Internal Delivery Cost', formatCents(computed.baseCostCents, cur), false],
    ['Projected Gross Profit', formatCents(computed.grossProfitCents, cur), false],
    ['Blended Bill / Cost Rate', computed.totalHoursTenths > 0
      ? `${formatCents(computed.blendedBillRateCents, cur)}/h vs ${formatCents(computed.blendedCostRateCents, cur)}/h`
      : 'Fixed-Scope Only', false],
    ['Break-Even / Overrun Buffer', `${formatHoursTenths(computed.breakEvenHoursTenths)} break-even · +${formatHoursTenths(computed.overrunBufferHoursTenths)} buffer`, false],
  ] : [['Internal Delivery Cost', 'Not entered yet', false]];

  for (const [label, value, isTotal] of [...rows, ...ownRows]) {
    const row = createEl('div', isTotal ? 'waterfall-row total' : 'waterfall-row');
    if (ownRows.some(([name]) => name === label)) row.classList.add('studio-only');
    row.append(createEl('dt', null, label), createEl('dd', null, value));
    list.appendChild(row);
  }

  const healthBadge = byId('waterfall-health');
  healthBadge.className = 'badge studio-only';
  if (!own) {
    healthBadge.classList.add('hidden');
    healthBadge.textContent = '';
  } else if (computed.healthStatus === 'HEALTHY') {
    healthBadge.classList.add('badge-ok');
    healthBadge.textContent = `Healthy (+${formatBps(computed.marginGapBps)} vs target)`;
  } else if (computed.healthStatus === 'WATCH') {
    healthBadge.classList.add('badge-warn');
    healthBadge.textContent = `Watch (${formatBps(computed.marginGapBps)} vs target)`;
  } else {
    healthBadge.classList.add('badge-danger');
    healthBadge.textContent = `At Risk (${formatBps(computed.marginGapBps)} vs target)`;
  }
}

function updateMilestoneOutputs(computed, totalBps) {
  const alertEl = byId('milestone-validation');
  const alertText = byId('milestone-validation-text');
  const balanceBtn = byId('btn-balance-milestones');
  const bar = byId('milestone-bar');
  clearElement(bar);

  if (totalBps !== 10000 || !computed) {
    alertEl.className = 'alert alert-warn';
    alertText.textContent = `Milestone splits currently sum to ${formatBps(totalBps)}. Adjust splits to equal 100.00% to lock exact-cent deposits.`;
    balanceBtn.classList.remove('hidden');
    return;
  }

  alertEl.className = 'alert alert-ok';
  alertText.textContent = `Split sum: 100.00% — All ${computed.milestones.length} installments sum to ${formatCents(computed.milestoneSumCents, computed.currency)} (0¢ drift).`;
  balanceBtn.classList.add('hidden');

  const rows = byId('milestones-tbody').querySelectorAll('tr');
  computed.milestones.forEach((ms, idx) => {
    const tr = rows[idx];
    if (tr) {
      const amtCell = tr.querySelector('[data-ms-cell="amount"]');
      const remCell = tr.querySelector('[data-ms-cell="remainder"]');
      const cumCell = tr.querySelector('[data-ms-cell="cumulative"]');
      if (amtCell) amtCell.textContent = formatCents(ms.amountCents, computed.currency);
      if (remCell) {
        remCell.textContent = ms.remainderAppliedCents > 0
          ? `+${formatCents(ms.remainderAppliedCents, computed.currency)}`
          : '0¢';
      }
      if (cumCell) cumCell.textContent = formatCents(ms.cumulativeCents, computed.currency);
    }

    if (ms.percentBps > 0) {
      const seg = createEl('div', `milestone-segment ms-color-${idx % 5}`, `${ms.label} (${formatBps(ms.percentBps)})`);
      seg.style.width = `${ms.percentBps / 100}%`;
      bar.appendChild(seg);
    }
  });
}

function renderClientPreview(computed) {
  byId('client-preview-code').textContent = state.quote.quoteCode || 'QL-DRAFT';
  const container = byId('client-preview-body');
  clearElement(container);

  const cur = computed.currency;
  const heading = createEl('h3', null, state.quote.title || 'Untitled Engagement');
  const clientMeta = createEl(
    'p',
    'muted',
    `Prepared for ${state.quote.clientName || 'Client'}${state.quote.clientEmail ? ` (${state.quote.clientEmail})` : ''} · Currency: ${cur}`,
  );
  container.append(heading, clientMeta);

  // Scope table (client-safe: NO internal cost rates!)
  container.appendChild(createEl('h3', null, 'Included Deliverables'));
  const scopeTable = createEl('table', 'data-table');
  const thead = createEl('thead');
  const htr = createEl('tr');
  htr.append(
    createEl('th', null, 'Deliverable'),
    createEl('th', null, 'Billing'),
    createEl('th', 'num', 'Client Price'),
  );
  thead.appendChild(htr);
  scopeTable.appendChild(thead);

  const tbody = createEl('tbody');
  for (const item of computed.computedItems) {
    const tr = createEl('tr');
    const effort = item.pricingMode === 'HOURLY'
      ? `${formatHoursTenths(item.hoursTenths)} @ ${formatCents(item.billRateCents, cur)}/h`
      : 'Fixed Fee';
    tr.append(
      createEl('td', null, item.name || 'Deliverable'),
      createEl('td', null, effort),
      createEl('td', 'num', formatCents(item.billCents, cur)),
    );
    tbody.appendChild(tr);
  }
  scopeTable.appendChild(tbody);
  container.appendChild(scopeTable);

  // Totals summary
  container.appendChild(createEl('h3', null, 'Payment Summary & Milestones'));
  const summary = createEl('dl', 'waterfall-list');
  const summaryRows = [
    ['Base Scope', formatCents(computed.baseBillCents, cur), false],
    [`Contingency Buffer (${formatBps(computed.contingencyBps)})`, formatCents(computed.contingencyCents, cur), false],
    ['Discount', formatCents(-computed.appliedDiscountCents, cur), false],
    [`Tax (${formatBps(computed.taxBps)})`, formatCents(computed.taxCents, cur), false],
    ['Total Client Investment', formatCents(computed.totalCents, cur), true],
  ];
  for (const [label, val, isTotal] of summaryRows) {
    const row = createEl('div', isTotal ? 'waterfall-row total' : 'waterfall-row');
    row.append(createEl('dt', null, label), createEl('dd', null, val));
    summary.appendChild(row);
  }
  container.appendChild(summary);

  const msList = createEl('ul', 'audit-list');
  msList.style.marginTop = '0.75rem';
  for (const ms of computed.milestones) {
    const li = createEl('li', 'audit-item');
    li.append(
      createEl('strong', null, `${ms.label} — ${formatCents(ms.amountCents, cur)} (${formatBps(ms.percentBps)})`),
      createEl('span', 'muted', ms.dueTrigger),
    );
    msList.appendChild(li);
  }
  container.appendChild(msList);
}

async function renderApprovalStatusAndLedger() {
  byId('approval-scope-hash').textContent = state.scopeHash;
  const list = byId('approval-history-list');
  clearElement(list);

  const approvals = Array.isArray(state.quote.approvals) ? state.quote.approvals : [];
  const badge = byId('tamper-status-badge');
  const alertBox = byId('tamper-alert-box');

  if (approvals.length === 0) {
    badge.className = 'badge badge-info';
    badge.textContent = 'Awaiting Client Decision';
    alertBox.classList.add('hidden');
    const emptyLi = createEl('li', 'audit-item', 'No client decisions recorded yet. Record an approval above to bind it to this SHA-256 hash.');
    list.appendChild(emptyLi);
    return;
  }

  const latest = approvals[approvals.length - 1];
  const check = await verifyApprovalReceipt(state.quote, latest);

  if (check.valid) {
    badge.className = latest.decision === 'APPROVED' ? 'badge badge-ok' : 'badge badge-warn';
    badge.textContent = latest.decision === 'APPROVED' ? 'APPROVAL MATCHES THIS QUOTE' : 'CHANGES REQUESTED';
    alertBox.className = latest.decision === 'APPROVED' ? 'alert alert-ok' : 'alert alert-warn';
    alertBox.textContent = `Latest ${latest.decision} receipt, signed as ${latest.reviewerName}, matches this quote's SHA-256 checksum. It does not show who typed the name.`;
  } else {
    badge.className = 'badge badge-danger';
    badge.textContent = 'TAMPER / DRIFT DETECTED';
    alertBox.className = 'alert alert-danger';
    alertBox.textContent = `SCOPE CHANGED AFTER APPROVAL: Current hash (${check.expectedHash.slice(0, 12)}…) differs from signed receipt (${String(check.recordedHash).slice(0, 12)}…). Client re-approval required.`;
  }

  for (const rec of [...approvals].reverse()) {
    const li = createEl('li', 'audit-item');
    const header = createEl(
      'strong',
      null,
      `${rec.decision} · ${rec.reviewerName}${rec.reviewerEmail ? ` (${rec.reviewerEmail})` : ''}`,
    );
    const meta = createEl('span', 'muted', `${rec.decidedAtIso} · Hash: ${String(rec.scopeHash || '').slice(0, 16)}…`);
    li.append(header, meta);
    if (rec.note) {
      li.appendChild(createEl('span', null, rec.note));
    }
    list.appendChild(li);
  }
}

function renderExportPreview() {
  if (!state.computed) return;
  const preview = byId('export-preview');
  const meta = byId('export-meta');
  const format = state.exportFormat;

  const canHoldCosts = format !== 'markdown' && showsOwnFigures();
  const withCosts = canHoldCosts && state.exportWithCosts;
  const costNote = withCosts ? 'Has your costs and margin. Keep this file to yourself.' : 'Internal costs omitted';
  byId('export-costs-choice').classList.toggle('hidden', !canHoldCosts);
  byId('export-include-costs').checked = withCosts;
  preview.classList.toggle('studio-only', withCosts);

  let text = '';
  if (format === 'csv') {
    text = exportQuoteToCsv(state.quote, state.computed, state.scopeHash, { includeInternalCosts: withCosts });
    meta.textContent = `${text.split('\r\n').length} RFC-4180 rows · Formula-injection neutralized`;
  } else if (format === 'markdown') {
    const hashToken = state.lastShareUrl ? state.lastShareUrl.slice(state.lastShareUrl.indexOf('#quote=')) : '';
    text = exportQuoteToMarkdown(state.quote, state.computed, state.scopeHash, hashToken);
    meta.textContent = `${text.length} chars · Internal cost rates omitted`;
  } else {
    text = exportQuoteToCanonicalJson(state.quote, state.computed, state.scopeHash, { includeInternalCosts: withCosts });
    meta.textContent = `${text.length} bytes · Canonical Amplify-ready JSON`;
  }
  if (format !== 'markdown' && !state.link) meta.textContent += ` · ${costNote}`;
  preview.textContent = text;
  applyView();
}

async function recomputeAndRenderDynamic() {
  const totalBps = getMilestoneTotalBps(state.quote.milestones);
  byId('client-preview-stale').classList.toggle('hidden', totalBps === 10000);
  if (totalBps !== 10000) {
    byId('client-preview-stale').textContent = `The installments add up to ${formatBps(totalBps)}, not 100%.${byId('client-preview-body').hasChildNodes() ? ' Below is the last complete version of this quote.' : ''}`;
    state.computed = null;
    updateMilestoneOutputs(null, totalBps);
    return;
  }

  const computed = calculateQuote(state.quote);
  state.computed = computed;
  state.scopeHash = await computeScopeHash(state.quote, computed);

  const cur = computed.currency;
  const own = computed.costsKnown;
  byId('kpi-total').textContent = formatCents(computed.totalCents, cur);
  byId('kpi-total-sub').textContent = `${computed.milestones.length} milestones · 0¢ drift`;
  byId('kpi-net-rev').textContent = formatCents(computed.netRevenueCents, cur);
  byId('kpi-cost-sub').textContent = own
    ? `Internal cost: ${formatCents(computed.baseCostCents, cur)}`
    : 'Internal cost: not entered yet';
  byId('kpi-margin').textContent = own ? formatBps(computed.grossMarginBps) : '—';
  byId('kpi-overrun').textContent = own ? formatHoursTenths(computed.overrunBufferHoursTenths) : '—';
  byId('kpi-breakeven').textContent = own ? `Break-even: ${formatHoursTenths(computed.breakEvenHoursTenths)}` : '';
  byId('kpi-hash').textContent = state.scopeHash.slice(0, 12);
  byId('kpi-status').textContent = `Status: ${state.quote.status || 'DRAFT'}`;

  const kpiBadge = byId('kpi-margin-badge');
  kpiBadge.className = 'badge';
  if (!own) {
    kpiBadge.classList.add('hidden');
    kpiBadge.textContent = '';
  } else if (computed.healthStatus === 'HEALTHY') {
    kpiBadge.classList.add('badge-ok');
    kpiBadge.textContent = `Healthy (Target ${formatBps(computed.targetMarginBps)})`;
  } else if (computed.healthStatus === 'WATCH') {
    kpiBadge.classList.add('badge-warn');
    kpiBadge.textContent = `Watch (Target ${formatBps(computed.targetMarginBps)})`;
  } else {
    kpiBadge.classList.add('badge-danger');
    kpiBadge.textContent = `At Risk (Target ${formatBps(computed.targetMarginBps)})`;
  }

  // Update line item computed cells in-place without losing input focus
  const itemRows = byId('scope-items-tbody').querySelectorAll('tr');
  const marginCells = [...document.querySelectorAll('[data-cell="margin"]'), ...drawer.querySelectorAll('[data-cell="margin"]')];
  computed.computedItems.forEach((ci, idx) => {
    const tr = itemRows[idx];
    if (!tr) return;
    const billCell = tr.querySelector('[data-cell="bill"]');
    const marginCell = marginCells[idx];
    if (billCell) billCell.textContent = formatCents(ci.billCents, cur);
    if (marginCell) marginCell.textContent = ci.costUnknown ? '—' : formatBps(ci.marginBps);
  });

  updateWaterfall(computed);
  updateMilestoneOutputs(computed, totalBps);
  renderClientPreview(computed);
  renderExportPreview();
  await renderApprovalStatusAndLedger();
}

/**
 * Show another quote. `link`: it came through this link; without one an open link is left.
 * `carried`: what was typed before is in `quote` or saved already, so nothing has to be put aside.
 * Returns the sentence that says what was put aside, or ''.
 */
async function loadQuoteIntoEditor(quote, { switchToTab = null, asKept, link = null, carried = false } = {}) {
  const note = carried ? '' : await putAsideUnsaved();
  state.link = link;
  byId('shared-mode-banner').classList.toggle('hidden', !link);
  if (!link && window.location.hash.startsWith('#quote=')) {
    window.history.replaceState(null, '', window.location.pathname);
  }
  state.exportWithCosts = false;
  state.lastShareUrl = '';
  byId('share-link-output').value = '';
  await setQuote(quote, { asKept });
  if (switchToTab) {
    setActiveTab(switchToTab);
  }
  return note;
}

/** Open the link in the address bar. `working`: the studio's quote it was just made from. */
async function applyHashIfPresent(working = null) {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#quote=')) {
    if (hash === '' && state.link) await exitLink(); // the browser's Back button
    return false;
  }
  const decoded = await decodeShareHash(hash);
  if (!decoded.ok) {
    showToast(`Invalid share link: ${decoded.error}`);
    return false;
  }
  // A link of the studio's own is another view of the studio's quote. The costs stay with the quote
  // and are not shown, so whatever is typed and kept while the link is open is kept with them.
  const own = working || await state.store.getOwnQuote(decoded.quote);
  const shown = working || (own ? { ...own, approvals: decoded.quote.approvals } : decoded.quote);
  byId('shared-banner-text').textContent = decoded.integrityValid
    ? `Link intact: this quote matches its checksum (SHA-256 ${decoded.recomputedScopeHash.slice(0, 12)}…). Anyone can make a new link, so this does not show who made it.`
    : 'WARNING: Share link payload failed SHA-256 integrity verification (tamper detected)!';
  const note = await loadQuoteIntoEditor(shown, {
    switchToTab: 'approval',
    link: { quote: decoded.quote, working: Boolean(working) },
    asKept: working ? state.asKept : undefined,
    carried: Boolean(working),
  });
  if (note) showToast(note.slice(2));
  return true;
}

/** Leave the link. A figure typed while it was open comes along, still to be saved. */
async function exitLink() {
  let next = { quote: state.quote, asKept: state.asKept };
  if (cameIn() && hasUnsaved()) {
    next = await editTakenOffLink();
  } else if (cameIn()) {
    const quote = await state.store.getLatestOwnQuote(state.link.quote) || state.savedQuotes[0] || getTemplateByKey('webapp-mvp');
    const stored = await state.store.getQuote(quote.id);
    next = { quote, asKept: stored ? typedIn(stored) : '' };
  }
  await loadQuoteIntoEditor(next.quote, { switchToTab: 'builder', asKept: next.asKept, carried: true });
}

function applyTheme(theme) {
  const resolved = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = resolved;
  byId('btn-theme-toggle').textContent = resolved === 'dark' ? 'Light Mode' : 'Dark Mode';
  try {
    window.localStorage.setItem(THEME_KEY, resolved);
  } catch {
    // Ignore restricted storage
  }
}

/** What came by link is taken in, never saved over the studio's own quote. */
async function takeInOpenLink() {
  const { quote: saved, added, kept, asSent } = await state.store.takeInSharedQuote(state.quote);
  state.savedQuotes = await state.store.listQuotes();
  state.aside = state.aside.filter(({ quote }) => typedIn(quote) !== typedIn(saved)); // came back with the answer
  await loadQuoteIntoEditor(saved, { switchToTab: 'approval', carried: true });
  const code = saved.quoteCode;
  if (!kept) {
    showToast(`Imported ${code} into local studio.`);
  } else if (added > 0) {
    const what = added === 1 ? 'the decision' : `${added} decisions`;
    showToast(asSent
      ? `Added ${what} to ${code}, with the figures you had when you sent the link.`
      : `Added ${what} to ${code}. Your prices and costs are unchanged.`);
  } else {
    showToast(asSent
      ? `Saved ${code} with the figures you had when you sent the link.`
      : `No new decision for ${code}. Your saved quote is unchanged.`);
  }
}

/**
 * The quote on the screen, ready to be saved. If other figures were saved under its name since it was
 * loaded, it becomes a second quote: neither version is written over the other. Decisions are never dropped.
 */
async function readyToKeep() {
  const stored = await state.store.getQuote(state.quote.id);
  if (!stored?.updatedAtIso) return { quote: state.quote, beside: false };
  if (![state.asKept, typedIn(state.quote)].includes(typedIn(stored))) {
    return { quote: { ...state.quote, id: `${state.quote.id}-${Date.now().toString(36)}` }, beside: true };
  }
  const added = (state.quote.approvals || []).filter((a) => !stored.approvals.some((b) => b.id === a.id));
  return { quote: { ...state.quote, status: stored.status, approvals: [...stored.approvals, ...added] }, beside: false };
}

/** Save Quote and Import: what is on the screen is what is kept, whichever way it got there. */
async function keepQuoteOnScreen({ switchToTab = null } = {}) {
  if (getMilestoneTotalBps(state.quote.milestones) !== 10000) {
    showToast('Fix milestone splits to equal 100.00% before saving.');
    return;
  }
  if (cameIn() && !hasUnsaved()) {
    await takeInOpenLink();
    return;
  }
  const ready = cameIn() ? null : await readyToKeep();
  const { quote: saved, beside } = ready
    ? { quote: await state.store.saveQuote(ready.quote), beside: ready.beside }
    : await state.store.keepLinkEdit(state.link.quote, state.quote);
  state.savedQuotes = await state.store.listQuotes();
  if (state.link) await loadQuoteIntoEditor(saved, { switchToTab, carried: true });
  else await setQuote(saved);
  showToast(beside
    ? `Saved as a second ${saved.quoteCode}. The other one has different figures and stays as it is.`
    : `Saved ${saved.quoteCode} (${state.store.getModeInfo().mode})`);
}

/** One at a time, so that a double click keeps one quote; and a quote that could not be kept says so. */
let keeping = false;
async function orSayWhyNot(keep) {
  if (keeping) return;
  keeping = true;
  try {
    await keep();
  } catch (err) {
    showToast(`Not saved: ${err.name === 'QuotaExceededError' ? 'this browser has no storage left' : err.message}.`);
  } finally {
    keeping = false;
  }
}

function wireEvents() {
  // Tabs
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  }

  // Template buttons
  for (const btn of document.querySelectorAll('[data-template]')) {
    btn.addEventListener('click', async () => {
      const tpl = getTemplateByKey(btn.dataset.template);
      // A template always has the same id: the next client's quote must not be saved over the last one's.
      if ((await state.store.getQuote(tpl.id))?.updatedAtIso) tpl.id += `-${Date.now().toString(36)}`;
      const note = await loadQuoteIntoEditor(tpl);
      showToast(`Loaded template: ${tpl.templateName}${note}`);
    });
  }

  // New blank quote
  byId('btn-new-quote').addEventListener('click', async () => {
    const fresh = createBlankQuote();
    const note = await loadQuoteIntoEditor(fresh, { switchToTab: 'builder' });
    showToast(`Created new quote ${fresh.quoteCode}${note}`);
  });

  // Saved quotes dropdown
  byId('saved-quotes-select').addEventListener('change', async (e) => {
    const id = e.target.value;
    if (!id) return;
    if (id.startsWith('aside:')) {
      const [{ quote: back, asKept }] = state.aside.splice(Number(id.slice('aside:'.length)), 1);
      const note = await loadQuoteIntoEditor(back, { asKept });
      showToast(`${back.quoteCode} is back. It is not saved yet${note || '.'}`);
      return;
    }
    const found = await state.store.getQuote(id);
    if (found) {
      const note = await loadQuoteIntoEditor(found);
      showToast(`Loaded saved quote ${found.quoteCode}${note}`);
    }
  });

  // Theme toggle
  byId('btn-theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  // Metadata inputs
  byId('input-quote-code').addEventListener('input', (e) => {
    state.quote.quoteCode = e.target.value;
    recomputeAndRenderDynamic();
  });
  byId('input-title').addEventListener('input', (e) => {
    state.quote.title = e.target.value;
    recomputeAndRenderDynamic();
  });
  byId('input-client-name').addEventListener('input', (e) => {
    state.quote.clientName = e.target.value;
    recomputeAndRenderDynamic();
  });
  byId('input-client-email').addEventListener('input', (e) => {
    state.quote.clientEmail = e.target.value;
    recomputeAndRenderDynamic();
  });
  byId('input-currency').addEventListener('change', (e) => {
    state.quote.currency = e.target.value;
    recomputeAndRenderDynamic();
  });
  byId('input-contingency').addEventListener('input', (e) => {
    try {
      state.quote.contingencyBps = amountIn(e.target, parsePercentToBps, bpsToInputValue, 10000);
      recomputeAndRenderDynamic();
    } catch (err) { e.target.dataset.amountError = err.message; }
  });
  byId('input-discount').addEventListener('input', (e) => {
    try {
      state.quote.discountCents = amountIn(e.target, parseDollarsToCents, centsToInputValue);
      recomputeAndRenderDynamic();
    } catch (err) { e.target.dataset.amountError = err.message; }
  });
  byId('input-tax').addEventListener('input', (e) => {
    try {
      state.quote.taxBps = amountIn(e.target, parsePercentToBps, bpsToInputValue, 5000);
      recomputeAndRenderDynamic();
    } catch (err) { e.target.dataset.amountError = err.message; }
  });
  byId('input-target-margin').addEventListener('input', (e) => {
    try {
      state.quote.targetMarginBps = amountIn(e.target, parsePercentToBps, bpsToInputValue, 9500);
      state.quote.targetTold = e.target.value.trim() !== '';
      recomputeAndRenderDynamic();
    } catch (err) { e.target.dataset.amountError = err.message; }
  });

  // Save quote
  byId('btn-save-quote').addEventListener('click', () => orSayWhyNot(keepQuoteOnScreen));

  // Add hourly / fixed scope item
  byId('btn-add-hourly').addEventListener('click', () => {
    state.quote.items.push({
      id: `it-${Date.now()}`,
      name: 'Additional Engineering Sprint',
      category: 'Engineering',
      pricingMode: 'HOURLY',
      hoursTenths: 100,
      billRateCents: 15500,
      costRateCents: 7500,
      fixedBillCents: 0,
      fixedCostCents: 0,
    });
    renderScopeItemsTable();
    recomputeAndRenderDynamic();
  });

  byId('btn-add-fixed').addEventListener('click', () => {
    state.quote.items.push({
      id: `it-${Date.now()}`,
      name: 'Fixed Deliverable Module',
      category: 'Deliverable',
      pricingMode: 'FIXED',
      hoursTenths: 0,
      billRateCents: 0,
      costRateCents: 0,
      fixedBillCents: 180000,
      fixedCostCents: 80000,
    });
    renderScopeItemsTable();
    recomputeAndRenderDynamic();
  });

  // Milestone presets
  const PRESETS = {
    '40-30-30': [
      { id: 'ms-p1', label: 'Kickoff Deposit', dueTrigger: 'Upon proposal signature', percentBps: 4000 },
      { id: 'ms-p2', label: 'Midpoint Review', dueTrigger: 'Staging acceptance', percentBps: 3000 },
      { id: 'ms-p3', label: 'Final Handover', dueTrigger: 'Production launch', percentBps: 3000 },
    ],
    '50-25-25': [
      { id: 'ms-p1', label: 'Mobilization Deposit', dueTrigger: 'Contract kickoff', percentBps: 5000 },
      { id: 'ms-p2', label: 'Draft Delivery', dueTrigger: 'Review sign-off', percentBps: 2500 },
      { id: 'ms-p3', label: 'Final Acceptance', dueTrigger: 'Handover complete', percentBps: 2500 },
    ],
    '50-50': [
      { id: 'ms-p1', label: 'Kickoff Deposit', dueTrigger: 'Upon approval', percentBps: 5000 },
      { id: 'ms-p2', label: 'Final Launch', dueTrigger: 'Upon launch verification', percentBps: 5000 },
    ],
    thirds: [
      { id: 'ms-p1', label: 'Phase 1 Deposit', dueTrigger: 'Project kickoff', percentBps: 3334 },
      { id: 'ms-p2', label: 'Phase 2 Delivery', dueTrigger: 'Mid-sprint milestone', percentBps: 3333 },
      { id: 'ms-p3', label: 'Phase 3 Handover', dueTrigger: 'Final sign-off', percentBps: 3333 },
    ],
  };

  for (const btn of document.querySelectorAll('[data-preset]')) {
    btn.addEventListener('click', () => {
      const preset = PRESETS[btn.dataset.preset];
      if (!preset) return;
      state.quote.milestones = JSON.parse(JSON.stringify(preset));
      renderMilestonesTable();
      recomputeAndRenderDynamic();
      showToast(`Applied milestone preset: ${btn.textContent}`);
    });
  }

  byId('btn-add-milestone').addEventListener('click', () => {
    state.quote.milestones.push({
      id: `ms-${Date.now()}`,
      label: `Milestone ${state.quote.milestones.length + 1}`,
      dueTrigger: 'Upon milestone verification',
      percentBps: 0,
    });
    renderMilestonesTable();
    recomputeAndRenderDynamic();
  });

  byId('btn-balance-milestones').addEventListener('click', () => {
    const ms = state.quote.milestones;
    if (ms.length === 0) return;
    const sumBeforeLast = ms.slice(0, -1).reduce((acc, m) => acc + (Number(m.percentBps) || 0), 0);
    const remaining = Math.max(0, 10000 - sumBeforeLast);
    ms[ms.length - 1].percentBps = remaining;
    renderMilestonesTable();
    recomputeAndRenderDynamic();
    showToast('Balanced final milestone to 100.00%.');
  });

  // Share link generation
  byId('btn-generate-link').addEventListener('click', async () => {
    if (!state.computed) {
      showToast('Resolve milestone split sum to 100.00% first.');
      return;
    }
    const { hash, scopeHash } = await encodeShareHash(state.quote);
    if (!cameIn() || hasUnsaved()) await state.store.keepSentQuote(state.quote); // an older link passed on is not newer for it
    const baseUrl = `${window.location.origin}${window.location.pathname}`;
    const fullUrl = `${baseUrl}${hash}`;
    state.lastShareUrl = fullUrl;
    byId('share-link-output').value = fullUrl;
    byId('approval-scope-hash').textContent = scopeHash;
    renderExportPreview();
    showToast('Generated tamper-evident client share link.');
  });

  byId('btn-copy-link').addEventListener('click', async () => {
    const val = byId('share-link-output').value;
    if (!val) {
      showToast('Click Generate Link first.');
      return;
    }
    try {
      await navigator.clipboard.writeText(val);
      showToast('Copied share link to clipboard.');
    } catch {
      byId('share-link-output').select();
      showToast('Link selected — press Ctrl/Cmd+C to copy.');
    }
  });

  byId('btn-open-hash').addEventListener('click', async () => {
    if (!state.computed) return;
    const { hash } = await encodeShareHash(state.quote);
    let working = state.quote;
    if (cameIn()) {
      const edit = hasUnsaved() ? await editTakenOffLink() : null;
      working = edit && edit.quote;
      if (edit) state.asKept = edit.asKept;
    }
    if (working) await state.store.keepSentQuote(working);
    // Without a hashchange event: the link would be opened a second time, as one that came in.
    if (window.location.hash !== hash) window.history.pushState(null, '', hash);
    await applyHashIfPresent(working);
  });

  // Shared preview banner actions
  byId('btn-import-shared').addEventListener('click', () => orSayWhyNot(() => keepQuoteOnScreen({ switchToTab: 'approval' })));

  byId('btn-exit-shared').addEventListener('click', exitLink);

  // Approval submission
  byId('approval-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.computed) {
      showToast('Resolve milestone split sum to 100.00% before recording approval.');
      return;
    }
    const reviewerName = byId('input-reviewer-name').value.trim();
    const reviewerEmail = byId('input-reviewer-email').value.trim();
    const decision = byId('input-decision').value;
    const note = byId('input-decision-note').value.trim();

    if (!reviewerName) {
      showToast('Reviewer name is required.');
      return;
    }

    await orSayWhyNot(async () => {
      const editedFrom = cameIn() && hasUnsaved() ? state.link.quote : null;
      const { quote: ready } = cameIn() ? state : await readyToKeep();
      const { quote: signed, approval } = await state.store.recordApproval(ready, {
        reviewerName,
        reviewerEmail,
        decision,
        note,
      }, { shared: cameIn(), editedFrom });
      if (editedFrom) state.link.quote = signed;
      state.savedQuotes = await state.store.listQuotes();
      byId('input-decision-note').value = '';
      await setQuote(signed);
      showToast(`Recorded ${approval.decision} bound to SHA-256 ${approval.scopeHash.slice(0, 12)}…`);
    });
  });

  // Export format switching
  for (const btn of document.querySelectorAll('.export-format-btn')) {
    btn.addEventListener('click', () => {
      state.exportFormat = btn.dataset.exportFormat;
      for (const other of document.querySelectorAll('.export-format-btn')) {
        const active = other === btn;
        other.classList.toggle('active', active);
        other.classList.toggle('btn-secondary', active);
        other.classList.toggle('btn-ghost', !active);
      }
      renderExportPreview();
    });
  }

  byId('export-include-costs').addEventListener('change', (e) => {
    state.exportWithCosts = e.target.checked;
    renderExportPreview();
  });

  byId('btn-download-export').addEventListener('click', () => {
    if (!state.computed) return;
    const content = byId('export-preview').textContent || '';
    const safeCode = (state.quote.quoteCode || 'quotelens').replace(/[^A-Za-z0-9_-]/g, '-')
      + (byId('export-include-costs').checked ? '-INTERNAL' : '');
    const ext = state.exportFormat === 'csv' ? 'csv' : state.exportFormat === 'markdown' ? 'md' : 'json';
    const mime = state.exportFormat === 'csv'
      ? 'text/csv;charset=utf-8'
      : state.exportFormat === 'markdown'
        ? 'text/markdown;charset=utf-8'
        : 'application/json;charset=utf-8';
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${safeCode}.${ext}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${safeCode}.${ext}`);
  });

  byId('btn-copy-export').addEventListener('click', async () => {
    const content = byId('export-preview').textContent || '';
    try {
      await navigator.clipboard.writeText(content);
      showToast(`Copied ${state.exportFormat.toUpperCase()} export to clipboard.`);
    } catch {
      showToast('Clipboard permission unavailable in this browser context.');
    }
  });

  window.addEventListener('hashchange', () => {
    applyHashIfPresent();
  });

  // Closing or reloading the page: the browser asks before typed figures are gone.
  window.addEventListener('beforeunload', (e) => {
    if (hasUnsaved() || state.aside.length > 0) e.preventDefault();
  });
}

function resolveAmplifyClient(amplifyOutputs) {
  if (!amplifyOutputs || typeof globalThis === 'undefined') {
    return null;
  }
  const injected = globalThis.__QUOTELENS_AMPLIFY_CLIENT__;
  return injected && injected.models && injected.models.Quote ? injected : null;
}

async function init() {
  try {
    const savedTheme = window.localStorage.getItem(THEME_KEY);
    if (savedTheme === 'light' || savedTheme === 'dark') {
      applyTheme(savedTheme);
    }
  } catch {
    // Default dark theme
  }

  const amplifyOutputs = await detectAmplifyOutputs();
  const amplifyClient = resolveAmplifyClient(amplifyOutputs);
  state.store = createQuoteStore({
    amplifyOutputs,
    amplifyClient,
    seedQuotes: getTemplates(),
  });

  const modeInfo = state.store.getModeInfo();
  const modeBadge = byId('mode-badge');
  modeBadge.textContent = modeInfo.label;
  modeBadge.className = modeInfo.mode === 'AMPLIFY_CLOUD' ? 'badge badge-ok' : 'badge badge-info';
  byId('amplify-mode-detail').textContent = modeInfo.detail;

  state.savedQuotes = await state.store.listQuotes();
  wireEvents();

  const loadedFromHash = await applyHashIfPresent();
  if (!loadedFromHash) {
    const initial = state.savedQuotes[0] || getTemplateByKey('webapp-mvp');
    await loadQuoteIntoEditor(initial);
  }
}

init();

// Amounts are typed as text so that 9,99 reaches the engine and is refused with a visible note,
// instead of the browser's number box silently reading it as 999 (December 18, 2026).
// While a box holds an unclear amount, the quote keeps the value the box had when it was entered
// (not a half-typed one), and saving, sharing, signing and export wait until it is fixed.
const amountAtFocus = new WeakMap();
let replayingAmount = false;
const isAmountBox = (t) => t instanceof HTMLInputElement && t.inputMode === 'decimal';
document.addEventListener('focusin', (e) => {
  const t = e.target;
  if (isAmountBox(t) && t.getAttribute('aria-invalid') !== 'true') amountAtFocus.set(t, t.value);
});
document.addEventListener('input', (e) => {
  if (!isAmountBox(e.target)) return;
  delete e.target.dataset.amountError;
  delete e.target.dataset.amountCounted;
}, true);
document.addEventListener('input', (e) => {
  const t = e.target;
  if (replayingAmount || !isAmountBox(t)) return;
  const msg = t.dataset.amountError || '';
  const counted = t.dataset.amountCounted;
  let kept = '';
  if (msg) {
    const typed = t.value;
    kept = amountAtFocus.has(t) ? amountAtFocus.get(t) : '';
    replayingAmount = true;
    try {
      t.value = kept;
      t.dispatchEvent(new Event('input', { bubbles: true }));
    } finally {
      t.value = typed;
      replayingAmount = false;
    }
  }
  t.setAttribute('aria-invalid', msg ? 'true' : 'false');
  t.setCustomValidity(msg);
  let note = t.nextElementSibling;
  if (!note || !note.classList.contains('amount-warning')) {
    note = document.createElement('small');
    note.className = 'amount-warning';
    note.setAttribute('role', 'status');
    t.insertAdjacentElement('afterend', note);
  }
  note.textContent = msg ? `${msg}. Until it is fixed, the quote keeps ${kept || '0'}.`
    : counted ? `The quote counts ${counted}.` : '';
  note.hidden = !note.textContent;
});
const HELD_WHILE_UNCLEAR = ['btn-save-quote', 'btn-import-shared', 'btn-generate-link', 'btn-copy-link', 'btn-open-hash',
  'btn-submit-approval', 'btn-download-export', 'btn-copy-export', 'btn-balance-milestones'];
document.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest('button') : null;
  if (!btn || !HELD_WHILE_UNCLEAR.includes(btn.id)) return;
  const unclearBox = 'input[inputmode="decimal"][aria-invalid="true"]';
  const unclear = document.querySelector(unclearBox) || drawer.querySelector(unclearBox);
  if (!unclear) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const name = unclear.getAttribute('aria-label')
    || unclear.closest('label')?.querySelector('span')?.textContent?.trim() || 'an amount';
  let held = btn.nextElementSibling;
  if (!held || !held.classList.contains('amount-held')) {
    held = document.createElement('small');
    held.className = 'amount-warning amount-held';
    held.setAttribute('role', 'alert');
    btn.insertAdjacentElement('afterend', held);
  }
  held.hidden = false;
  // The note can stand where the client looks: it names a private box without repeating what is in it.
  const what = unclear.closest('.studio-only') ? name : `"${unclear.value}" in ${name}`;
  held.textContent = `Not done: ${what} is unclear. Fix it first (use a dot for decimals).`;
  if (unclear.offsetParent) { unclear.focus(); unclear.reportValidity(); }
}, true);
document.addEventListener('input', () => {
  if (document.querySelector('input[inputmode="decimal"][aria-invalid="true"]')) return;
  document.querySelectorAll('.amount-held').forEach((n) => { n.hidden = true; });
});
