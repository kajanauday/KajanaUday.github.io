// Run with: node --test tests/ledger-search.test.js
// Dates can be searched directly or used as inclusive bounds alongside description searches.
const test = require('node:test');
const assert = require('node:assert/strict');
require('../ledger-search.js');

const row = (id, date, description) => ({
  id, date, year: Number(date.slice(0, 4)), kind: 'entry', description, comment: '',
  type: 'net', amount: 100, property: 'JPY', category: 'Food', section: 'Home',
  eventName: '', where: 'March', crumbs: 'Home › Food', jump: {}
});

const rows = [
  row('before', '2026-03-09', 'Groceries'),
  row('first', '2026-03-10', 'Groceries'),
  row('middle', '2026-03-15', 'Train'),
  row('last', '2026-03-20', 'Groceries'),
  row('after', '2026-03-21', 'Groceries')
];

test('search terms can match a full date or a year-month', () => {
  const exact = LedgerSearch.results(rows, [{ kind: 'typed', text: '2026-03-15' }]);
  const month = LedgerSearch.results(rows, [{ kind: 'typed', text: '2026-03' }]);
  const wheelFormat = LedgerSearch.results(rows, [{ kind: 'typed', text: '15-03-26' }]);

  assert.deepEqual(exact.entries.map(item => item.id), ['middle']);
  assert.deepEqual(month.entries.map(item => item.id), ['after', 'last', 'middle', 'first', 'before']);
  assert.deepEqual(wheelFormat.entries.map(item => item.id), ['middle']);
});

test('date bounds are inclusive and combine with description search', () => {
  const found = LedgerSearch.results(rows, [{ kind: 'typed', text: 'Groceries' }], {
    from: '2026-03-10',
    to: '2026-03-20'
  });

  assert.deepEqual(found.entries.map(item => item.id), ['last', 'first']);
});

test('a date range can show matching rows without a text query', () => {
  const found = LedgerSearch.results(rows, [], {
    from: '2026-03-15',
    to: '2026-03-15',
    includeAll: true
  });

  assert.deepEqual(found.entries.map(item => item.id), ['middle']);
  assert.deepEqual(found.subsections, []);
});

test('a single selected date, in either field, matches that date only', () => {
  const from = LedgerSearch.results(rows, [], { from: '2026-03-15', includeAll: true });
  const to = LedgerSearch.results(rows, [], { to: '2026-03-15', includeAll: true });

  assert.deepEqual(from.entries.map(item => item.id), ['middle']);
  assert.deepEqual(to.entries.map(item => item.id), ['middle']);
});

test('description search is case-insensitive and stays inside the selected dates', () => {
  const found = LedgerSearch.results(rows, [{ kind: 'typed', text: 'gRoCeRiEs' }], {
    from: '2026-03-10',
    to: '2026-03-20'
  });

  assert.deepEqual(found.entries.map(item => item.id), ['last', 'first']);
});

test('search results retain the month, section, subsection and entry names', () => {
  const found = LedgerSearch.results(rows, [{ kind: 'typed', text: 'Groceries' }]);
  const html = LedgerSearch.resultsHtml(found, [{ kind: 'typed', text: 'Groceries' }], {
    esc: String, fmt: String, dayLabel: String, regions: {}
  });

  assert.match(html, /search-month-card/);
  assert.match(html, /search-ledger-section/);
  assert.match(html, /search-ledger-subsection/);
  assert.match(html, /Home/);
  assert.match(html, /Food/);
  assert.match(html, /Groceries/);
});
