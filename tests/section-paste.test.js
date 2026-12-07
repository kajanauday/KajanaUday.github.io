// Copying or cutting a whole section (Borrowed, Lent out, Savings, On hold, Income, Expenses) and pasting it on a section of
// another kind. The real copy / cut / paste code of kajanauday.js runs here against an in-memory ledger, so a paste that quietly
// does nothing (it once looked the destination up by the copied section's own name, and said "Already there") fails here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

globalThis.SharedLedger = require('../shared-ledger.js');
require('../data-layer.js');
const { ExpenseStore } = globalThis;
const src = fs.readFileSync(path.join(__dirname, '..', 'kajanauday.js'), 'utf8');

// The part of kajanauday.js that holds copy, cut and paste, from its heading comment to the row menu's.
const from = src.indexOf('    // ---- Copy and paste:');
const to = src.indexOf('    // ---- Row menu:');
assert.ok(from > 0 && to > from, 'the copy / paste part of kajanauday.js was not found');
const pasteCode = src.slice(from, to);

function world() {
  const lists = new Map(); // 'YYYY-MM|property' → that month's own sections
  const own = (year, monthIndex, property) => {
    const key = `${year}-${String(monthIndex + 1).padStart(2, '0')}|${property}`;
    if (!lists.has(key)) lists.set(key, []);
    return lists.get(key);
  };
  const transactions = [];
  const toasts = [];
  const store = { currencies: { inr: { code: 'INR' }, jpy: { code: 'JPY' } }, ownSections: own, sections: own, saveMonthSections: async () => {}, eventName: () => '', events: {} };
  const context = vm.createContext({
    ExpenseStore, store, transactions, console, Intl, Date, Map, Set, Math, Number, String, Array, Object, JSON,
    window: { LedgerBlueprints: { DIRECT_SUBSECTION: 'Direct entries', GROUPS: {} } },
    CSS: { escape: text => String(text) }, document: { querySelector: () => null, querySelectorAll: () => [] },
    moneyPageOpen: () => false,
    showToast: message => toasts.push(message), viewOnly: () => toasts.push('view only'),
    saveTransactions: () => {}, renderLedger: () => {}, regions: store.currencies, isViewer: false,
    assignSeries: () => {}, newSharedKey: prefix => `${prefix}x`, clearPicks: () => {}, ledgerCtx: { today: () => '2026-12-01' }
  });
  vm.runInContext(`
    const yearMonthOf = mKey => [Number(mKey.slice(0, 4)), Number(mKey.slice(5, 7)) - 1];
    const catKey = (...parts) => parts.join('|');
    const panelScope = (mKey, property) => {
      const [year, monthIndex] = yearMonthOf(mKey);
      return { label: mKey, isEvent: false, own: () => store.ownSections(year, monthIndex, property), sections: () => store.ownSections(year, monthIndex, property),
        save: () => {}, fields: { property }, match: item => item.property === property && String(item.date).slice(0, 7) === mKey };
    };
    let editDraft = null, ledgerDraft = null, entryDraft = null, subEntryDraftParentId = null, revealKey = null;
    const hasDraft = () => false;
    ${pasteCode}
    globalThis.api = { copySections, paste, pasteFits, cutRow, get clipboard() { return clipboard; } };
  `, context);
  const sections = (month, property = 'inr') => own(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, property);
  return { transactions, toasts, sections, api: context.api };
}

const FALLBACK = ExpenseStore.SECTION_ROLES.fallback;

// A month with a Borrowed section holding one subsection and one 5,000 entry, plus an ordinary Expenses and Income section.
function ledger() {
  const w = world();
  const mine = w.sections('2026-08');
  mine.push({ name: 'Borrowed', type: 'net', kind: 'borrowed', block: true, subsections: ['Friend loan'], roles: { 'Friend loan': FALLBACK.borrowed }, calc: ExpenseStore.defaultCalc('borrowed') });
  mine.push({ name: 'Expenses', type: 'expense', subsections: ['Food'] });
  mine.push({ name: 'Income', type: 'income', subsections: ['Salary'] });
  w.transactions.push(
    { id: 'b1', property: 'inr', date: '2026-08-10', section: 'Borrowed', category: 'Friend loan', description: 'From Ravi', place: '', amount: 500000, type: 'net' },
    { id: 'e1', property: 'inr', date: '2026-08-12', section: 'Expenses', category: 'Food', description: 'Lunch', place: '', amount: 30000, type: 'expense' },
    { id: 'i1', property: 'inr', date: '2026-08-01', section: 'Income', category: 'Salary', description: 'Pay', place: '', amount: 9000000, type: 'income' }
  );
  return w;
}
const expensesTarget = (month = '2026-08', property = 'inr') => ({ kind: 'section', mKey: month, property, type: 'expense', section: null });
const incomeTarget = (month = '2026-08', property = 'inr') => ({ kind: 'section', mKey: month, property, type: 'income', section: null });
const netTarget = (name, month = '2026-08', property = 'inr') => ({ kind: 'section', mKey: month, property, type: 'net', section: name });

test('a Borrowed section copied and pasted on Expenses of the same month adds its subsections there', () => {
  const w = ledger();
  w.api.copySections('2026-08', 'inr', 'net', 'Borrowed');
  assert.ok(w.api.pasteFits(expensesTarget()), 'Paste is offered on Expenses');
  w.api.paste(expensesTarget(), false);
  const expenses = w.sections('2026-08').find(s => s.type === 'expense');
  assert.deepEqual(expenses.subsections, ['Food', 'Friend loan']);
  assert.equal(w.sections('2026-08').filter(s => s.name === 'Borrowed').length, 1, 'Borrowed itself is not duplicated');
  assert.ok(!w.toasts.some(t => /Already there/.test(t)), w.toasts.join(' | '));
});

test('with entries, the entries arrive in Expenses as copies, the original left alone', () => {
  const w = ledger();
  w.api.copySections('2026-08', 'inr', 'net', 'Borrowed');
  w.api.paste(expensesTarget(), true);
  const copy = w.transactions.find(t => t.type === 'expense' && t.description === 'From Ravi');
  assert.ok(copy, 'a copied entry is in Expenses');
  assert.equal(copy.section, 'Expenses');
  assert.equal(copy.category, 'Friend loan');
  assert.equal(Math.abs(copy.amount), 500000, 'the figure keeps its size');
  assert.ok(copy.id !== 'b1');
  const original = w.transactions.find(t => t.id === 'b1');
  assert.equal(original.type, 'net');
  assert.equal(original.section, 'Borrowed');
});

test('a Borrowed section also lands in another month\'s Expenses', () => {
  const w = ledger();
  w.sections('2026-09').push({ name: 'Expenses', type: 'expense', subsections: [] });
  w.api.copySections('2026-08', 'inr', 'net', 'Borrowed');
  w.api.paste(expensesTarget('2026-09'), true);
  assert.deepEqual(w.sections('2026-09')[0].subsections, ['Friend loan']);
  const copy = w.transactions.find(t => t.type === 'expense' && t.description === 'From Ravi');
  assert.equal(copy.date.slice(0, 7), '2026-09');
});

test('Expenses and Income copied onto a Borrowed section go into it, with a role for each subsection', () => {
  const w = ledger();
  w.api.copySections('2026-08', 'inr', 'expense', undefined);
  w.api.paste(netTarget('Borrowed'), true);
  const borrowed = w.sections('2026-08').find(s => s.name === 'Borrowed');
  assert.deepEqual(borrowed.subsections, ['Friend loan', 'Food']);
  assert.ok(borrowed.roles.Food, 'the pasted subsection has a role');
  const lunch = w.transactions.find(t => t.description === 'Lunch' && t.type === 'net');
  assert.ok(lunch, 'the Lunch entry arrived as a settlement row');
  assert.equal(lunch.section, 'Borrowed');
  assert.equal(w.transactions.filter(t => t.description === 'Lunch').length, 2, 'original kept');
});

test('Income copied onto Expenses goes into Expenses', () => {
  const w = ledger();
  w.api.copySections('2026-08', 'inr', 'income', undefined);
  w.api.paste(expensesTarget(), false);
  assert.deepEqual(w.sections('2026-08').find(s => s.type === 'expense').subsections, ['Food', 'Salary']);
  assert.ok(!w.sections('2026-08').some(s => s.type === 'income' && s.subsections.length > 1));
});

test('a section pasted on its own kind behaves as before', () => {
  const w = ledger();
  w.sections('2026-09').push({ name: 'Expenses', type: 'expense', subsections: ['Rent'] });
  w.api.copySections('2026-08', 'inr', 'expense', undefined);
  w.api.paste(expensesTarget('2026-09'), true);
  assert.deepEqual(w.sections('2026-09')[0].subsections, ['Rent', 'Food']);
  assert.equal(w.transactions.filter(t => t.description === 'Lunch').length, 2);
});

test('a copy cannot land in a closed section, and nothing is changed', () => {
  const w = ledger();
  w.sections('2026-08').find(s => s.type === 'expense').closed = true;
  w.api.copySections('2026-08', 'inr', 'net', 'Borrowed');
  w.api.paste(expensesTarget(), true);
  assert.deepEqual(w.sections('2026-08').find(s => s.type === 'expense').subsections, ['Food']);
  assert.ok(w.toasts.some(t => /closed/i.test(t)), w.toasts.join(' | '));
});

test('a copy pasted where there is no section of that kind says so', () => {
  const w = ledger();
  w.sections('2026-09').push({ name: 'Income', type: 'income', subsections: [] });
  w.api.copySections('2026-08', 'inr', 'net', 'Borrowed');
  w.api.paste(expensesTarget('2026-09'), true);
  assert.ok(w.toasts.some(t => /no expense section/i.test(t)), w.toasts.join(' | '));
});

test('a Borrowed section cut and moved onto Expenses takes its subsections and entries with it', () => {
  const w = ledger();
  w.api.cutRow({ kind: 'section', mKey: '2026-08', property: 'inr', type: 'net', section: 'Borrowed', kindOf: 'borrowed', label: 'Borrowed' });
  assert.equal(w.api.clipboard?.mode, 'cut', w.toasts.join(' | '));
  assert.ok(w.api.pasteFits(expensesTarget()), 'Move is offered on Expenses');
  w.api.paste(expensesTarget(), true);
  const month = w.sections('2026-08');
  assert.deepEqual(month.find(s => s.type === 'expense').subsections, ['Food', 'Friend loan']);
  assert.ok(!month.some(s => s.name === 'Borrowed'), 'the cut section is gone from where it was');
  const moved = w.transactions.find(t => t.id === 'b1');
  assert.equal(moved.type, 'expense');
  assert.equal(moved.section, 'Expenses');
  assert.equal(moved.category, 'Friend loan');
  assert.equal(w.api.clipboard, null);
  assert.ok(!w.toasts.some(t => /no longer available/.test(t)), w.toasts.join(' | '));
});
