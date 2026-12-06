// Run with: node --test tests/currency-view.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
require('../shared-ledger.js');
require('../data-layer.js');
require('../component-blueprints.js');
require('../renderer-engine.js');

const currencies = ['INR', 'JPY'];
const currencyIds = ['inr', 'jpy'];
const state = currencyView => ({
  currencyView,
  expandedMonths: new Set(),
  monthCurrencies: {}
});
const store = {
  currencyKeys: () => currencies,
  monthCurrencies: () => currencies,
  monthNode: () => ({ metadata: { entries: 1 } }),
  monthTotals: (_year, _month, property) => ({
    income: property === 'INR' ? 100 : 200,
    expenses: 10,
    closing: 90,
    entries: 1,
    holdings: { saved: 1, held: 2, lent: 3, borrowed: 4, repaidBorrowed: 0 }
  }),
  isLoaded: () => false,
  country: (_year, _month, property) => ({ _meta: { id: property } })
};
const ctx = {
  fmt: (amount, property) => `${property} ${amount}`,
  compact: amount => String(amount),
  keyOf: (year, month) => `${year}-${String(month + 1).padStart(2, '0')}`,
  monthLabel: date => date.toLocaleDateString('en', { month: 'long', year: 'numeric' }),
  esc: value => String(value),
  regions: {
    INR: { code: 'INR', color: 'india' },
    JPY: { code: 'JPY', color: 'japan' }
  }
};

function monthHtml(currencyView) {
  const renderer = new LedgerRenderer(store, ctx);
  return renderer.monthBlock(2026, 0, state(currencyView));
}

test('both-currency mode keeps both seven-item month summaries', () => {
  const html = monthHtml('both');
  assert.match(html, /data-month-currency="INR"/);
  assert.match(html, /data-month-currency="JPY"/);
  assert.equal((html.match(/class="ms-kv/g) || []).length, 14);
});

for (const currency of currencies) {
  test(`${currency}-only mode renders only that currency and its seven summary items`, () => {
    const html = monthHtml(currency);
    const other = currency === 'INR' ? 'JPY' : 'INR';
    assert.match(html, new RegExp(`data-month-currency="${currency}"`));
    assert.doesNotMatch(html, new RegExp(`data-month-currency="${other}"`));
    assert.equal((html.match(/class="ms-kv/g) || []).length, 7);
    assert.match(html, new RegExp(`class="ms-code">${currency}<`));
  });
}

test('single-currency mode limits an expanded month to the selected panel', () => {
  const originalPanel = globalThis.LedgerBlueprints.CurrencyPanel;
  globalThis.LedgerBlueprints.CurrencyPanel = country => `<div data-panel="${country._meta.id}"></div>`;
  try {
    const renderer = new LedgerRenderer({ ...store, isLoaded: () => true }, ctx);
    const html = renderer.monthBlock(2026, 0, {
      ...state('JPY'),
      expandedMonths: new Set(['2026-01'])
    });
    assert.match(html, /data-panel="JPY"/);
    assert.doesNotMatch(html, /data-panel="INR"/);
  } finally {
    globalThis.LedgerBlueprints.CurrencyPanel = originalPanel;
  }
});

test('single-currency mode filters the year summary', () => {
  const yearStore = {
    ...store,
    yearCurrencies: () => currencies,
    yearTotals: (_year, property) => ({ income: property === 'JPY' ? 200 : 100, expenses: 10, closing: 90 }),
    yearHoldings: () => ({ open: { saved: 1, held: 2, lent: 3, borrowed: 4 }, own: { repaidBorrowed: 0 } }),
    year: () => ({ metadata: { entries: 2 } })
  };
  const html = new LedgerRenderer(yearStore, ctx).yearCard(2026, state('INR'));
  assert.match(html, /data-month-currency="INR"/);
  assert.doesNotMatch(html, /data-month-currency="JPY"/);
  assert.equal((html.match(/class="ms-kv/g) || []).length, 7);
});

test('single-currency mode filters special-card summaries', () => {
  const eventStore = {
    ...store,
    eventCurrencies: () => currencies,
    ownEventSections: () => {},
    eventCountry: (_id, property) => ({ _meta: { id: property, income: 100, expense: 10, closing: 90 } }),
    eventItems: () => [{}]
  };
  const html = new LedgerRenderer(eventStore, ctx).eventBlock({ id: 'trip', name: 'Trip' }, 2026, state('JPY'));
  assert.match(html, /data-month-currency="JPY"/);
  assert.doesNotMatch(html, /data-month-currency="INR"/);
});

test('display-code selection resolves lowercase currency IDs', () => {
  const lowercaseStore = {
    ...store,
    currencyKeys: () => currencyIds,
    monthCurrencies: () => currencyIds
  };
  const lowercaseCtx = {
    ...ctx,
    regions: {
      inr: { code: 'INR', color: 'india' },
      jpy: { code: 'JPY', color: 'japan' }
    }
  };
  const html = new LedgerRenderer(lowercaseStore, lowercaseCtx).monthBlock(2026, 0, state('INR'));
  assert.match(html, /data-month-currency="inr"/);
  assert.doesNotMatch(html, /data-month-currency="jpy"/);
  assert.match(html, /class="ms-code">INR</);
  assert.equal((html.match(/class="ms-kv/g) || []).length, 7);
});
