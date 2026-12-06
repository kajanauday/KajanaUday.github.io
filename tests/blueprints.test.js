// Run with: node --test tests/blueprints.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
require('../component-blueprints.js');

test('zero custom-section totals render as dots in both group and section headings', () => {
  const section = {
    categories: {},
    _meta: {
      id: 'Loan',
      kind: 'lent',
      stats: { income: 0, expenses: 0, balance: 43847 },
      subsections: [],
      entries: 1
    }
  };
  const html = globalThis.LedgerBlueprints.GroupBlock(
    'lent',
    [section],
    { mKey: '2026_11', property: 'INR' },
    { ledgerDraft: null, editDraft: null },
    { esc: String, fmt: amount => amount }
  );

  assert.equal((html.match(/title="Income">·<\/span>/g) || []).length, 2);
  assert.equal((html.match(/title="Expenses">·<\/span>/g) || []).length, 2);
  assert.equal((html.match(/title="Balance">43847<\/span>/g) || []).length, 2);
});

test('currency panel headers show savings, held, lent, and borrowed balances', () => {
  const html = globalThis.LedgerBlueprints.CurrencyPanel(
    {
      _meta: {
        id: 'INR', name: 'India', code: 'INR', color: 'india',
        income: 1000, expense: 400, closing: 600,
        holdings: { saved: 100, held: 200, lent: 300, borrowed: 400 }
      },
      sections: {}
    },
    { mKey: '2026_11' },
    { ledgerDraft: null, editDraft: null, entryDraft: null },
    { esc: String, fmt: amount => String(amount), keyOf: () => '2026_11', dayLabel: String }
  );

  assert.match(html, /title="Savings: 100" aria-label="Savings: 100">100<\/span>/);
  assert.match(html, /title="On hold: 200" aria-label="On hold: 200">200<\/span>/);
  assert.match(html, /title="Lent out: 300" aria-label="Lent out: 300">300<\/span>/);
  assert.match(html, /title="Borrowed: 400" aria-label="Borrowed: 400">400<\/span>/);
});

test('a fully repaid borrow shows what was repaid, marked distinct from an open balance', () => {
  const html = globalThis.LedgerBlueprints.CurrencyPanel(
    {
      _meta: {
        id: 'INR', name: 'India', code: 'INR', color: 'india',
        income: 1000, expense: 400, closing: 600,
        holdings: { saved: 0, held: 0, lent: 0, borrowed: 0, repaidBorrowed: 500 }
      },
      sections: {}
    },
    { mKey: '2026_11' },
    { ledgerDraft: null, editDraft: null, entryDraft: null },
    { esc: String, fmt: amount => String(amount), keyOf: () => '2026_11', dayLabel: String }
  );

  assert.match(html, /class="holding borrowed is-repaid" title="Paid back: 500" aria-label="Paid back: 500">✓ 500<\/span>/);
  assert.doesNotMatch(html, /class="holding borrowed is-zero"/);
});

test('a still-open borrow is shown as owed, not as repaid, even with repaidBorrowed set from an earlier debt', () => {
  const html = globalThis.LedgerBlueprints.CurrencyPanel(
    {
      _meta: {
        id: 'INR', name: 'India', code: 'INR', color: 'india',
        income: 1000, expense: 400, closing: 600,
        holdings: { saved: 0, held: 0, lent: 0, borrowed: 250, repaidBorrowed: 500 }
      },
      sections: {}
    },
    { mKey: '2026_11' },
    { ledgerDraft: null, editDraft: null, entryDraft: null },
    { esc: String, fmt: amount => String(amount), keyOf: () => '2026_11', dayLabel: String }
  );

  assert.match(html, /title="Borrowed: 250" aria-label="Borrowed: 250">250<\/span>/);
  assert.doesNotMatch(html, /is-repaid/);
});

test('a context-created original can override its subsection default role for one entry', () => {
  const html = globalThis.LedgerBlueprints.EntryForm(
    { mKey: '2026-10', property: 'inr', type: 'net', category: 'Interest', sectionName: 'Borrowed', moneyRole: 'borrow' },
    { esc: String }
  );
  assert.match(html, /data-money-role="borrow"/);
});

test('money source entries keep an icon-only link and hide the status label', () => {
  const statuses = [
    ['borrowed', 'borrow', 'settled'],
    ['lent', 'lend', 'partial'],
    ['hold', 'hold', 'settled'],
    ['savings', 'save', 'partial']
  ];
  statuses.forEach(([kind, role, status]) => {
    const html = globalThis.LedgerBlueprints.EntryRow({
      id: `source-${kind}`, date: '2026-08-01', description: `${kind} source`, place: '',
      amount: 100000, type: 'net', property: 'JPY', moneyRole: role, moneyStatus: status,
      _meta: { total: 100000, children: 0 }, subEntries: []
    }, { mKey: '2026-08', type: 'net', property: 'JPY', moneyKind: kind, moneyRole: role }, {
      expandedEntries: new Set(), editDraft: null, subEntryDraftParentId: null
    }, {
      esc: String, fmt: amount => String(amount), dayLabel: String
    });
    assert.match(html, new RegExp(`class="money-tag is-${kind} is-first"[^>]*data-money-pane[^>]*aria-label="Open this entry in Money"[^>]*><i class="ti ti-briefcase"`));
    assert.doesNotMatch(html, /money-tag-status|Returned|Repaid|Withdrawn|Partly/);
  });
});

test('a buffered amount is a read-only status in the month ledger', () => {
  const previous = globalThis.ExpenseStore;
  globalThis.ExpenseStore = { sectionState: () => ({ key: 'open', label: 'Open', title: 'Still open' }) };
  try {
    const html = globalThis.LedgerBlueprints.StateCapsule(
      { kind: 'borrowed', buffered: true, bufferLeft: 2500 },
      { esc: String, exact: amount => String(amount) },
      { mKey: '2026-10', property: 'inr', section: 'Loan' }
    );
    assert.match(html, /<span class="ledger-state is-buffered"[^>]*>Buffered<\/span>/);
    assert.doesNotMatch(html, /<button|data-lend-buffer|is-lendable/);
  } finally {
    if (previous === undefined) delete globalThis.ExpenseStore;
    else globalThis.ExpenseStore = previous;
  }
});
