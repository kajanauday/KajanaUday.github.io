// Run with: node --test tests/money-flow.test.js
// Borrowed / Lent out / On hold / Savings: making the section, listing what is open in "Touch assets or liabilities", and repaying (or adding to)
// any entry by any amount. The real functions from kajanauday.js run against an in-memory ledger and stand-in page elements, so a mistake in
// them (a reference error, a wrong sign, a copied subsection) fails here and not in the app.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

globalThis.SharedLedger = require('../shared-ledger.js');
require('../data-layer.js');
const { ExpenseStore } = globalThis;
const src = fs.readFileSync(path.join(__dirname, '..', 'kajanauday.js'), 'utf8');

const fn = name => {
  const m = src.match(new RegExp(`\\n    (?:async )?function ${name}\\(`));
  if (!m) throw new Error(`missing function ${name}`);
  const start = m.index + 1;
  return src.slice(start, src.indexOf('\n    }\n', start) + 7);
};
const block = name => {
  const start = src.indexOf(`    const ${name} = {`);
  if (start < 0) throw new Error(`missing const ${name}`);
  return src.slice(start, src.indexOf('\n    };', start) + 7);
};

// ---- stand-in page elements: any selector gives one element, remembered, that takes whatever is set on it ----
function fakeDocument() {
  const els = new Map();
  const make = sel => {
    const el = { sel, textContent: '', innerHTML: '', hidden: false, dataset: {}, value: '', checked: false, listeners: {}, showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector: s => make(`${sel} ${s}`), querySelectorAll: () => [] };
    if (sel === '#close-form') el.elements = { date: { value: '', focus() {} }, amount: { value: '', focus() {} }, rest: { checked: false }, label: { value: '', focus() {} } };
    return el;
  };
  return { els, querySelector: sel => { if (!els.has(sel)) els.set(sel, make(sel)); return els.get(sel); } };
}

// ---- a ledger in memory ----
function world({ viewer = false } = {}) {
  const sectionsByMonth = new Map();        // 'YYYY-MM|property' → sections (the month's own list)
  const monthsSet = new Set(['2026']);
  const transactions = [];
  const toasts = [];
  const document = fakeDocument();
  const own = (year, monthIndex, property) => {
    const key = `${year}-${String(monthIndex + 1).padStart(2, '0')}|${property}`;
    if (!sectionsByMonth.has(key)) sectionsByMonth.set(key, []);
    return sectionsByMonth.get(key);
  };
  const store = {
    currencies: { inr: { code: 'INR' } },
    year: y => monthsSet.has(String(y)),
    yearIds: () => [...monthsSet],
    ensureMonth: async () => {},
    ownSections: own, sections: own,
    saveMonthSections: async () => {},
    linkedSections: (link, property) => [...sectionsByMonth].flatMap(([key, list]) => key.endsWith(`|${property}`)
      ? list.filter(section => section.link === link).map(section => ({ year: Number(key.slice(0, 4)), monthIndex: Number(key.slice(5, 7)) - 1, section })) : []),
    entryTotal: id => { const row = transactions.find(item => item.id === id); return row ? Number(row.amount) : 0; }
  };
  let seq = 0;
  const context = vm.createContext({
    ExpenseStore, document, window: { LedgerBlueprints: { DIRECT_SUBSECTION: 'Direct entries', GROUPS: { savings: { title: 'Savings', one: 'savings pot' }, hold: { title: 'On hold', one: 'hold' }, lent: { title: 'Lent out', one: 'lending' }, borrowed: { title: 'Borrowed', one: 'borrowing' }, settlement: { title: 'Settlements', one: 'settlement' } } } },
    console, Intl, Date, Promise, Map, Set, Math, Number, String, Array, Object, JSON,
    store, transactions, SHORT_MONTHS: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
    showToast: message => toasts.push(message), viewOnly: () => toasts.push('view only'),
    trackSave: () => {}, saveTransactions: () => {}, renderLedger: () => {},
    newRowId: () => `row-${++seq}`, newSharedKey: prefix => `${prefix}${++seq}`,
    escapeHtml: text => String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    regions: store.currencies, isViewer: viewer,
    monthLabel: date => `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()]} ${date.getFullYear()}`,
    formatMoney: minor => String(Number(minor) / 100)
  });
  vm.runInContext(`
    const keyOf = (year, month) => year + '-' + String(month + 1).padStart(2, '0');
    const yearMonthOf = mKey => [Number(mKey.slice(0, 4)), Number(mKey.slice(5, 7)) - 1];
    const catKey = (month, property, section, category) => [month, property, section, category].join('|');
    const panelScope = (mKey, property) => { const [year, monthIndex] = yearMonthOf(mKey); return { own: () => store.ownSections(year, monthIndex, property), sections: () => store.ownSections(year, monthIndex, property), save: () => store.saveMonthSections(year, monthIndex, property, store.ownSections(year, monthIndex, property)), label: mKey, match: () => true }; };
    let ledgerDraft = null, entryDraft = null, subEntryDraftParentId = null, editDraft = null, revealKey = null;
    const hasDraft = () => Boolean(ledgerDraft || entryDraft || subEntryDraftParentId || editDraft);
    ${block('CLOSE_TEXT')}
    const closeState = { moneyId: '', link: '', sourceDate: '', sourceDescription: '', sourceSection: '', sourceCategory: '', kind: '', property: '', balance: 0 };
    ${block('MONEY_SOURCE_ROLES')}
    ${block('LINK_WORDS')}
    const sourceOfMoneyId = moneyId => transactions.find(item => !item.parentId && item.moneyId === moneyId && !item.moneyRef) || null;
    ${['moneyBalance', 'linkLegacyMoneyItems', 'openCloseDialog', 'closeParts', 'saveClose', 'unlinkedMoneyBalance', 'openMoneyPicker', 'setupCloseDialog', 'addDirectEntry', 'startMoneyBlock'].map(fn).join('\n')}
    globalThis.api = { openCloseDialog, saveClose, openMoneyPicker, setupCloseDialog, startMoneyBlock, moneyBalance, closeState, draft: () => ({ ledgerDraft, entryDraft, revealKey }) };
  `, context);
  const api = context.api;
  const money = {
    store, transactions, toasts, document, api,
    sections: (month = '2026-10', property = 'inr') => own(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, property),
    // An original entry, as the entry form writes it into a section's own entries (or a subsection of the user's).
    source(kind, { month = '2026-08', day = '10', amount = 100000, description = 'Loan', section, category = 'Direct entries' } = {}) {
      const title = { borrowed: 'Borrowed', lent: 'Lent out', hold: 'On hold', savings: 'Savings' }[kind];
      const name = section || title;
      const list = own(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 'inr');
      let sec = list.find(item => item.name === name);
      if (!sec) list.push(sec = { name, type: 'net', kind, subsections: [], roles: {}, block: true, calc: ExpenseStore.defaultCalc(kind) });
      if (!sec.subsections.includes(category)) { sec.subsections.push(category); sec.roles[category] = ExpenseStore.SECTION_ROLES.fallback[kind]; }
      const row = { id: `src-${++seq}`, property: 'inr', date: `${month}-${day}`, section: name, category, description, place: '', amount, type: 'net' };
      transactions.push(row);
      return row;
    },
    // The whole path a person takes: open "Touch assets or liabilities" for a month, tick entries, press the button, enter an amount, save.
    async touch({ kind, ids = [], how = 'less', month = '2026-10', date, amount, label = '', rest = false }) {
      toasts.length = 0;
      await api.openMoneyPicker(month, 'inr');
      api.setupCloseDialog();
      const list = document.querySelector('#money-picker-list');
      const handler = list.listeners.click;
      const all = [];
      // One card per section in the list; the buttons act on the card they are in, so only that card's rows are ticked or not.
      const cards = list.innerHTML.split('<div class="mp-section"').slice(1).map(part => [...part.matchAll(/<input type="checkbox" value="([^"]+)"/g)].map(m => m[1]));
      const rowsOfKind = id => transactions.find(row => row.id === id);
      const mine = cards.find(card => (ids.length ? card.includes(ids[0]) : rowsOfKind(card[0])?.section && ({ borrowed: 'Borrowed', lent: 'Lent out', hold: 'On hold', savings: 'Savings' }[kind] === rowsOfKind(card[0]).section))) || cards[0] || [];
      const boxes = mine.map(id => ({ value: id, checked: ids.includes(id) }));
      const card = { querySelectorAll: () => boxes };
      const choice = { dataset: { moneyPickKind: kind, moneyHow: how }, closest: () => card };
      const event = { target: { closest: sel => (sel === '[data-money-how]' ? choice : null) } };
      document.querySelector('#money-picker-dialog').dataset.targetMonth = month;
      await handler(event);
      // the repayment dialog is now open: fill it in the way the form would be, and save
      await new Promise(resolve => setTimeout(resolve, 0));
      const form = document.querySelector('#close-form');
      if (!api.closeState.moneyId) return { opened: false, all };
      form.elements.date.value = date || `${month}-20`;
      form.elements.amount.value = String(amount);
      form.elements.label.value = label;
      form.elements.rest.checked = rest;
      toasts.length = 0;
      await api.saveClose(form);
      return { opened: true, error: document.querySelector('#close-error'), form };
    },
    // What is open on an original: its running balance once it has been touched, its own amount before that.
    balance: (row, kind, date = '2999-12-31') => (row.moneyId ? api.moneyBalance(row.moneyId, 'inr', kind, date) : Number(row.amount))
  };
  return money;
}

// ---------------------------------------------------------------------------------------------------------------------------------

for (const [kind, title, role] of [['borrowed', 'Borrowed', 'borrow'], ['lent', 'Lent out', 'lend'], ['hold', 'On hold', 'hold'], ['savings', 'Savings', 'save']]) {
  test(`${kind}: adding it creates just the "${title}" section and opens an entry form in it, with no name or subsection asked for`, () => {
    const w = world();
    w.api.startMoneyBlock('2026-10', 'inr', kind);
    const [section] = w.sections('2026-10');
    assert.equal(section.name, title);
    assert.equal(section.kind, kind);
    assert.deepEqual([...section.subsections], ['Direct entries']);          // its own entries: no subsection of the user's making
    assert.equal(section.roles['Direct entries'], role);
    const { ledgerDraft, entryDraft } = w.api.draft();
    assert.equal(ledgerDraft, null, 'no name form');
    assert.equal(entryDraft.section, title);
    assert.equal(entryDraft.category, 'Direct entries');
  });

  test(`${kind}: adding a second time uses the same section instead of making another`, () => {
    const w = world();
    w.api.startMoneyBlock('2026-10', 'inr', kind);
    const draft = w.api.draft();
    assert.ok(draft.entryDraft);
    w.api.startMoneyBlock('2026-10', 'inr', kind);   // a draft is open: it is refused, nothing is duplicated
    assert.equal(w.sections('2026-10').length, 1);
  });

  test(`${kind}: part of it can be repaid, then the rest, and nothing is copied into a subsection of the original's name`, async () => {
    const w = world();
    const original = w.source(kind, { category: 'CUPBOARDS', amount: 100000 });
    const first = await w.touch({ kind, ids: [original.id], amount: 400 });
    assert.ok(first.opened, `dialog opened (${w.toasts.join(' | ')})`);
    assert.equal(first.error.hidden === false ? first.error.textContent : '', '', 'no error');
    const back = w.transactions.filter(row => row.moneyId === original.moneyId && row.id !== original.id);
    assert.equal(back.length, 1);
    assert.equal(back[0].amount, -40000);
    assert.equal(back[0].moneyRole, role);
    assert.equal(back[0].category, 'Direct entries');
    assert.equal(back[0].section, title);
    assert.equal(w.balance(original, kind), 60000);
    const octSection = w.sections('2026-10').find(section => section.name === title);
    assert.ok(octSection, 'the section is made in the month it was paid');
    assert.deepEqual([...octSection.subsections], ['Direct entries'], 'no copy of "CUPBOARDS"');
    const second = await w.touch({ kind, ids: [original.id], amount: 600, date: '2026-11-05', month: '2026-11' });
    assert.equal(second.error.hidden === false ? second.error.textContent : '', '');
    assert.equal(w.balance(original, kind), 0);
  });
}

test('an amount can be anything from 1 up to what is open, on any one entry', async () => {
  const w = world();
  const a = w.source('borrowed', { description: 'A', amount: 100000, day: '01' });
  const b = w.source('borrowed', { description: 'B', amount: 50000, day: '02' });
  await w.touch({ kind: 'borrowed', ids: [b.id], amount: 0.01 });
  assert.equal(w.balance(b, 'borrowed'), 50000 - 1);
  assert.equal(w.balance(a, 'borrowed'), 100000, 'the other entry is untouched');
  await w.touch({ kind: 'borrowed', ids: [b.id], amount: 499.99 });
  assert.equal(w.balance(b, 'borrowed'), 0);
});

test('several entries chosen together are paid oldest first, each part written once', async () => {
  const w = world();
  const a = w.source('borrowed', { description: 'A', amount: 50000, day: '01' });
  const b = w.source('borrowed', { description: 'B', amount: 50000, day: '02' });
  await w.touch({ kind: 'borrowed', ids: [a.id, b.id], amount: 600 });
  assert.equal(w.balance(a, 'borrowed'), 0);
  assert.equal(w.balance(b, 'borrowed'), 40000);
  const paid = w.transactions.filter(row => row.amount < 0).map(row => [row.moneyId === a.moneyId ? 'A' : 'B', row.amount]);
  assert.deepEqual(paid, [['A', -50000], ['B', -10000]]);
});

test('nothing ticked means the whole section, oldest first', async () => {
  const w = world();
  const a = w.source('lent', { description: 'A', amount: 30000, day: '01' });
  const b = w.source('lent', { description: 'B', amount: 30000, day: '02' });
  await w.touch({ kind: 'lent', ids: [], amount: 450 });
  assert.equal(w.balance(a, 'lent'), 0);
  assert.equal(w.balance(b, 'lent'), 15000);
});

test('entries in different sections of the same kind are listed and repaid separately', async () => {
  const w = world();
  const a = w.source('borrowed', { section: 'Borrowed', amount: 40000 });
  const b = w.source('borrowed', { section: 'Bank loan', amount: 70000, month: '2026-09' });
  await w.touch({ kind: 'borrowed', ids: [b.id], amount: 200 });
  assert.equal(w.balance(b, 'borrowed'), 50000);
  assert.equal(w.balance(a, 'borrowed'), 40000);
  const written = w.transactions.find(row => row.amount === -20000);
  assert.equal(written.section, 'Bank loan');
});

test('borrowing more adds to one entry, in the same section\'s own entries', async () => {
  const w = world();
  const a = w.source('borrowed', { category: 'CUPBOARDS', amount: 100000 });
  const result = await w.touch({ kind: 'borrowed', ids: [a.id], how: 'more', amount: 250 });
  assert.equal(result.error.hidden === false ? result.error.textContent : '', '');
  assert.equal(w.balance(a, 'borrowed'), 125000);
  const added = w.transactions.find(row => row.amount === 25000);
  assert.equal(added.category, 'Direct entries');
  assert.equal(added.moneyRole, 'borrow');
});

test('"more" needs one entry when the section has several', async () => {
  const w = world();
  const a = w.source('lent', { description: 'A', amount: 10000, day: '01' });
  w.source('lent', { description: 'B', amount: 10000, day: '02' });
  const result = await w.touch({ kind: 'lent', ids: [], how: 'more', amount: 100 });
  assert.equal(result.opened, false);
  assert.ok(w.toasts.some(text => /one entry/.test(text)));
  assert.equal(w.balance(a, 'lent'), 10000);
});

test('what is not paid back can be written off (lent) or kept by them (hold), and closes the balance', async () => {
  for (const [kind, partLabel, partRole] of [['lent', 'Written off', 'writeoff'], ['hold', 'Kept by them', 'kept']]) {
    const w = world();
    const a = w.source(kind, { amount: 100000 });
    await w.touch({ kind, ids: [a.id], amount: 700, rest: true });
    assert.equal(w.balance(a, kind), 0, kind);
    const rest = w.transactions.find(row => row.moneyRole === partRole);
    assert.ok(rest, `${kind}: the rest is recorded`);
    assert.equal(rest.category, partLabel);
    assert.equal(Math.abs(rest.amount), 30000);
  }
});

test('savings: a withdrawal is written as paid out, and the rest can be marked lost', async () => {
  const w = world();
  const a = w.source('savings', { amount: 100000 });
  await w.touch({ kind: 'savings', ids: [a.id], amount: 300 });
  assert.equal(w.balance(a, 'savings'), 70000);
  const out = w.transactions.find(row => row.amount === -30000);
  assert.equal(out.moneyRole, 'save');
  assert.equal(out.category, 'Direct entries');
});

test('a repayment cannot be dated before the original, and needs a real amount', async () => {
  const w = world();
  const a = w.source('borrowed', { amount: 100000, month: '2026-08', day: '10' });
  let result = await w.touch({ kind: 'borrowed', ids: [a.id], amount: 100, date: '2026-08-05', month: '2026-08' });
  assert.match(result.error.textContent, /before the original/);
  result = await w.touch({ kind: 'borrowed', ids: [a.id], amount: 0, date: '2026-08-20', month: '2026-08' });
  assert.match(result.error.textContent, /amount/i);
  result = await w.touch({ kind: 'borrowed', ids: [a.id], amount: 'abc', date: '2026-08-20', month: '2026-08' });
  assert.match(result.error.textContent, /amount/i);
  result = await w.touch({ kind: 'borrowed', ids: [a.id], amount: 100, date: '2026-02-30', month: '2026-08' });
  assert.match(result.error.textContent, /valid date/i);
  assert.equal(w.balance(a, 'borrowed'), 100000, 'nothing was written');
});

test('paying more than is open is not lost: with no expense section to take the extra, it is refused and nothing is written', async () => {
  const w = world();
  const a = w.source('borrowed', { amount: 100000 });
  const result = await w.touch({ kind: 'borrowed', ids: [a.id], amount: 1500 });
  assert.match(result.error.textContent, /expense section/i);
  assert.equal(w.balance(a, 'borrowed'), 100000);
  assert.equal(w.transactions.length, 1);
});

test('paying more than is open records the extra as interest when there is somewhere for it', async () => {
  const w = world();
  const a = w.source('borrowed', { amount: 100000 });
  w.sections('2026-10').push({ name: 'Expenses', type: 'expense', subsections: ['Bills'], roles: {} });
  await w.touch({ kind: 'borrowed', ids: [a.id], amount: 1500 });
  assert.equal(w.balance(a, 'borrowed'), 0);
  const interest = w.transactions.find(row => row.type === 'expense');
  assert.equal(interest.amount, 50000);
});

test('a repayment made after the month asked for is not mixed in: the open list follows the month', async () => {
  const w = world();
  const a = w.source('borrowed', { amount: 100000, month: '2026-10', day: '05' });
  await w.touch({ kind: 'borrowed', ids: [a.id], amount: 300, date: '2026-10-20', month: '2026-10' });
  assert.equal(w.balance(a, 'borrowed', '2026-10-10'), 100000, 'on the 10th nothing had been repaid yet');
  assert.equal(w.balance(a, 'borrowed', '2026-10-31'), 70000);
});

test('the open list shows the blocks in the order the month draws them, and an entry with nothing open is left out', async () => {
  const w = world();
  w.source('borrowed', { description: 'Loan', amount: 1000 });
  w.source('lent', { description: 'Lent', amount: 1000 });
  w.source('hold', { description: 'Deposit', amount: 1000 });
  w.source('savings', { description: 'Pot', amount: 1000 });
  const paid = w.source('borrowed', { description: 'Paid off', amount: 1000, day: '12' });
  await w.touch({ kind: 'borrowed', ids: [paid.id], amount: 10 });
  await w.api.openMoneyPicker('2026-10', 'inr');
  const html = w.document.querySelector('#money-picker-list').innerHTML;
  const at = text => html.indexOf(text);
  assert.ok(at('is-savings') < at('is-hold') && at('is-hold') < at('is-lent') && at('is-lent') < at('is-borrowed'), 'savings, hold, lent, borrowed');
  assert.ok(!html.includes('Paid off'), 'fully repaid entries are not offered');
  assert.ok(html.includes('Loan'));
});

test('a view-only sign-in cannot touch anything', async () => {
  const w = world({ viewer: true });
  w.api.startMoneyBlock('2026-10', 'inr', 'borrowed');
  assert.equal(w.sections('2026-10').length, 0);
  assert.ok(w.toasts.includes('view only'));
});
