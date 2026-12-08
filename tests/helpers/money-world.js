// Shared by the money tests: the real functions of kajanauday.js for Borrowed / Lent out / On hold / Savings, run against an in-memory ledger
// and stand-in page elements.
// Borrowed / Lent out / On hold / Savings: Money-pane section creation, choosing historical originals from a scoped picker, and repaying (or adding to)
// an amount. The real functions from kajanauday.js run against an in-memory ledger and stand-in page elements, so a mistake in
// them (a reference error, a wrong sign, a copied subsection) fails here and not in the app.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

globalThis.SharedLedger = require('../../shared-ledger.js');
require('../../data-layer.js');
require('../../component-blueprints.js');
const { ExpenseStore } = globalThis;
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'kajanauday.js'), 'utf8');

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

const constLine = name => { const m = src.match(new RegExp(`\\n    const ${name} = .*\\n`)); if (!m) throw new Error(`missing const ${name}`); return m[0]; };

// ---- stand-in page elements: any selector gives one element, remembered, that takes whatever is set on it ----
function fakeDocument() {
  const els = new Map();
  const make = sel => {
    const classes = new Set();
    const el = { sel, textContent: '', innerHTML: '', hidden: false, dataset: {}, value: '', checked: false, listeners: {}, style: {}, setAttribute() {}, classList: { add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, toggle(name, force) { if (force ?? !classes.has(name)) classes.add(name); else classes.delete(name); }, contains(name) { return classes.has(name); } }, scrollIntoView() {}, showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector: s => make(`${sel} ${s}`), querySelectorAll: () => [] };
    if (sel === '#close-form') el.elements = {
      date: { value: '', focus() {} }, amount: { value: '', disabled: false, focus() {} },
      paymentMode: { value: 'full' }, remainderTreatment: { value: 'carry' }, label: { value: '', focus() {} }
    };
    if (sel === '#topic-close-form') el.elements = {
      date: { value: '' }, treatment: { value: '', innerHTML: '' }
    };
    return el;
  };
  return { els, addEventListener() {}, querySelectorAll: () => [], querySelector: sel => { if (!els.has(sel)) els.set(sel, make(sel)); return els.get(sel); } };
}

// ---- a ledger in memory ----
function world({ viewer = false } = {}) {
  const sectionsByMonth = new Map();        // 'YYYY-MM|property' → sections (the month's own list)
  const monthsSet = new Set(['2026', String(new Date().getFullYear())]);
  const transactions = [];
  const toasts = [];
  const confirmations = [];
  const trashList = [];
  const document = fakeDocument();
  const own = (year, monthIndex, property) => {
    const key = `${year}-${String(monthIndex + 1).padStart(2, '0')}|${property}`;
    if (!sectionsByMonth.has(key)) sectionsByMonth.set(key, []);
    return sectionsByMonth.get(key);
  };
  const store = {
    currencies: { inr: { code: 'INR' }, jpy: { code: 'JPY' } },
    year: y => monthsSet.has(String(y)),
    yearIds: () => [...monthsSet],
    ensureMonth: async () => {}, ensureAllYears: async () => {},
    ownSections: own, sections: own,
    saveMonthSections: async () => {},
    trashList,
    addTrash: async item => { trashList.unshift({ ...item, id: `trash-${trashList.length + 1}` }); },
    removeTrash: async id => { const at = trashList.findIndex(item => item.id === id); if (at >= 0) trashList.splice(at, 1); },
    realSettleList: () => [], repaySignature: () => null,
    linkedSections: (link, property) => [...sectionsByMonth].flatMap(([key, list]) => key.endsWith(`|${property}`)
      ? list.filter(section => section.link === link).map(section => ({ year: Number(key.slice(0, 4)), monthIndex: Number(key.slice(5, 7)) - 1, section })) : []),
    entryTotal: id => {
      const row = transactions.find(item => item.id === id);
      if (!row) return 0;
      const notes = transactions.filter(item => item.parentId === id);
      return notes.length ? notes.reduce((sum, item) => sum + Number(item.amount), 0) : Number(row.amount);
    }
  };
  store.transactions = transactions;
  store.items = (year, property, monthIndex) => transactions.filter(item => item.property === property && item.date.startsWith(`${year}-${String(monthIndex + 1).padStart(2, '0')}`));
  store.monthTotals = () => ({ income: 0, expenses: 0, closing: 0, carried: 0, holdings: { saved: 0, held: 0, lent: 0, borrowed: 0, repaidBorrowed: 0 } });
  store.blockNames = () => ({});
  store.blockCalcs = () => ({});
  store.carriedFrom = () => '';
  store.eventName = () => '';
  store.monthCurrencies = () => Object.keys(store.currencies);
  store.monthNode = year => monthsSet.has(String(year)) ? { metadata: { entries: 1 } } : null;
  store.country = ExpenseStore.prototype.country;
  store.groupIntoSections = ExpenseStore.prototype.groupIntoSections;
  store.buildSection = ExpenseStore.prototype.buildSection;
  store.buildEntry = ExpenseStore.prototype.buildEntry;
  store.currencies.inr.name = 'India';
  store.currencies.inr.color = 'india';
  store.currencies.jpy.name = 'Japan';
  store.currencies.jpy.color = 'japan';
  let seq = 0;
  const context = vm.createContext({
    ExpenseStore, document, window: { scrollTo() {}, addEventListener() {}, confirm: message => { confirmations.push(message); return true; }, LedgerBlueprints: globalThis.LedgerBlueprints },
    location: { hash: '' }, history: { pushState() {}, back() {} },
    console, Intl, Date, Promise, Map, Set, Math, Number, String, Array, Object, JSON, setTimeout, clearTimeout,
    currentMonth: new Date(2026, 9, 1),
    store, transactions, sectionsByMonth, SHORT_MONTHS: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
    showToast: message => toasts.push(message), viewOnly: () => toasts.push('view only'),
    trackSave: () => {}, saveTransactions: () => {}, renderLedger: () => {},
    newRowId: () => `row-${++seq}`, newSharedKey: prefix => `${prefix}${++seq}`,
    escapeHtml: text => String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    regions: store.currencies, isViewer: viewer,
    exactMoney: (minor) => (Math.abs(Number(minor || 0)) / 100).toFixed(2).replace(/\.00$/, ''),
    ppDay: date => { const [y, m, d] = String(date).split('-'); return d + '.' + m + '.' + y.slice(-2); },
    peoplePageOpen: () => false, closePeoplePage: () => {}, groupsPageOpen: () => false, closeGroupsPage: () => {}, markTopBar: () => {},
    deleteRow: ({ entryId }) => { for (let i = transactions.length - 1; i >= 0; i--) if (transactions[i].id === entryId || transactions[i].parentId === entryId) transactions.splice(i, 1); },
    monthLabel: date => `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()]} ${date.getFullYear()}`,
    formatMoney: minor => String(Number(minor) / 100),
    ledgerCtx: {
      fmt: minor => String(Number(minor) / 100), compact: minor => String(Number(minor) / 100),
      esc: text => String(text ?? ''), dayLabel: date => date, keyOf: (year, month) => `${year}-${String(month + 1).padStart(2, '0')}`,
      catKey: (...parts) => parts.join('|'), monthLabel: date => `${date.getMonth() + 1}/${date.getFullYear()}`,
      regions: store.currencies, sharedSeries: () => null, groupMarks: () => '', payerStats: () => ({ targets: [] }),
      receiverStats: () => ({ due: 0, paid: 0 }), linkJumps: () => [], repayUse: () => null,
      sharedOwed: () => null, sharedPaid: () => [], exact: minor => String(Number(minor) / 100), today: () => '2026-10-01'
    }
  });
  vm.runInContext(`
    const keyOf = (year, month) => year + '-' + String(month + 1).padStart(2, '0');
    const yearMonthOf = mKey => [Number(mKey.slice(0, 4)), Number(mKey.slice(5, 7)) - 1];
    const catKey = (month, property, section, category) => [month, property, section, category].join('|');
    const markPicks = () => {};
    const B = () => window.LedgerBlueprints;
    const expandedEntries = new Set(), expandedMonths = new Set(), monthCurrencies = new Map();
    let currencyView = 'both';
    const setCurrencyView = value => { currencyView = value; };
    const renderState = () => ({ expandedEntries, expandedMonths, monthCurrencies: {}, currencyView, ledgerDraft, entryDraft, subEntryDraftParentId, editDraft, sortModes, moneyKind: mpState.open ? mpState.kind : '' });
    const ledgerRenderer = {
      monthOrder: year => [...new Set([9, ...[...sectionsByMonth.keys()].filter(key => key.startsWith(String(year) + '-')).map(key => Number(key.slice(5, 7)) - 1), ...transactions.filter(item => item.date.startsWith(String(year) + '-')).map(item => Number(item.date.slice(5, 7)) - 1)])].sort((a, b) => b - a),
      monthSummary: (year, month, currencies, isFuture) => B().MonthSummary(currencies.map(property => ({ property, income: 0, expense: 0, balance: 0, saved: 0, held: 0, lent: 0, borrowed: 0 })), { isFuture, daysAway: 0, slots: currencies }, ledgerCtx)
    };
    const panelScope = (mKey, property) => { const [year, monthIndex] = yearMonthOf(mKey); return { own: () => store.ownSections(year, monthIndex, property), sections: () => store.ownSections(year, monthIndex, property), save: () => store.saveMonthSections(year, monthIndex, property, store.ownSections(year, monthIndex, property)), label: mKey, match: () => true }; };
    let ledgerDraft = null, entryDraft = null, subEntryDraftParentId = null, editDraft = null, revealKey = null;
    const hasDraft = () => Boolean(ledgerDraft || entryDraft || subEntryDraftParentId || editDraft);
    ${block('CLOSE_TEXT')}
    const closeState = { moneyId: '', link: '', sourceDate: '', sourceDescription: '', sourceSection: '', sourceCategory: '', kind: '', property: '', balance: 0 };
    ${block('MONEY_SOURCE_ROLES')}
    ${block('LINK_WORDS')}
    ${block('MONEY_PAGES')}
    ${block('MP_WORDS')}
    ${block('MP_HINT')}
    ${constLine('mpState')}
    const NEW_SECTION = '__new__';
    ${constLine('moneyPageEl')}
    ${constLine('moneyPageOpen')}
    ${constLine('mpToday')}
    ${constLine('realDateText')}
    ${constLine('moneyBoxByKey')}
    ${constLine('moneyKindForTopic')}
    let topicCloseState = null;
    let moneyTopicClipboard = null;
    const sourceOfMoneyId = moneyId => transactions.find(item => !item.parentId && item.moneyId === moneyId && !item.moneyRef) || null;
    const clipboard = null;
    const pasteFits = () => null;
    const sortModes = {};
    function renderTrashDialog() {}
    ${            ['moneyBalance', 'linkLegacyMoneyItems', 'syncHoldIncome', 'openCloseDialog', 'writeMoney', 'closeOpenTotal', 'saveClose', 'unlinkedMoneyBalance', 'openMoneyPicker', 'setupCloseDialog', 'addDirectEntry', 'stampMoneyLink', 'dateFromForm', 'saveEntryDraft', 'ppWhereChanged', 'moneyDir', 'moneyDelta', 'moneyBoxes', 'moneyEntryFormHtml', 'moneySubFormHtml', 'moneyNoteFormHtml', 'moneyRowHtml', 'moneyBoxHtml', 'moneyNewPaneHtml', 'renderMoneyPage', 'moneySectionIn', 'moneyMonthFor', 'moneyCreateSection', 'moneyAddEntry', 'moneyAddSubsection', 'moneyEdit', 'moneySaveNote', 'moneyCopyContent', 'moneyPasteContent', 'moneyRename', 'moneySetCardClosed', 'topicCloseChoices', 'openMoneyTopicClose', 'saveMoneyTopicClose', 'moneyDeleteCard', 'moneyPageTarget', 'openMoneyPage', 'closeMoneyPage', 'openMoneyPageForEntry', 'setupMoneyPage', 'moneyKindForLedgerSection', 'moneyKindForLedgerEntry', 'moneyKindForLedgerForm', 'menuActions', 'deleteRow', 'releasePayments', 'updateTrashBadge', 'restoreTrash'].map(fn).join('\n')}
    globalThis.api = { mp: { setupMoneyPage, mpState, moneyBoxes, moneyBoxHtml, renderMoneyPage, moneyAddEntry, moneyAddSubsection, moneyCreateSection, moneyEdit, moneySaveNote, moneyRename, moneySetCardClosed, topicCloseChoices, openMoneyTopicClose, saveMoneyTopicClose, moneyDeleteCard, moneyPageTarget, openMoneyPage, closeMoneyPage, openMoneyPageForEntry, moneyNewPaneHtml, moneyEntryFormHtml }, openCloseDialog, saveClose, saveEntryDraft, openMoneyPicker, setupCloseDialog, moneyBalance, moneyKindForLedgerForm, menuActions, closeState, deleteRow, restoreTrash, setCurrencyView, draft: () => ({ ledgerDraft, entryDraft, revealKey }) };
  `, context);
  const api = context.api;
  const money = {
    store, transactions, toasts, confirmations, document, api,
    sections: (month = '2026-10', property = 'inr') => own(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, property),
    // An original entry, as the entry form writes it into a section's own entries (or a subsection of the user's).
    source(kind, { month = '2026-08', day = '10', amount = 100000, description = 'Loan', place = '', section, category = 'Direct entries' } = {}) {
      const title = { borrowed: 'Borrowed', lent: 'Lent out', hold: 'On hold', savings: 'Savings' }[kind];
      const name = section || title;
      const list = own(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 'inr');
      let sec = list.find(item => item.name === name);
      if (!sec) list.push(sec = { name, type: 'net', kind, subsections: [], roles: {}, block: true, calc: ExpenseStore.defaultCalc(kind) });
      if (!sec.subsections.includes(category)) { sec.subsections.push(category); sec.roles[category] = ExpenseStore.SECTION_ROLES.fallback[kind]; }
      const row = { id: `src-${++seq}`, property: 'inr', date: `${month}-${day}`, section: name, category, description, place, amount, type: 'net' };
      transactions.push(row);
      return row;
    },
    // The whole path a person takes: choose a Money-pane action, choose historical entries, enter an amount, save.
    async touch({ kind, ids = [], how = 'less', month = '2026-10', date, amount, label = '', paymentMode = 'partial', remainderTreatment = 'carry', where = null, targetDate = '', selection = null, global = false }) {
      toasts.length = 0;
      await api.openMoneyPicker(month, 'inr', { kind, how, where, targetDate, selection, global });
      api.setupCloseDialog();
      const list = document.querySelector('#money-picker-list');
      const handler = list.listeners.click;
      const all = [];
      // One card per section in the list; the buttons act on the card they are in, so only that card's rows are ticked or not.
      const cards = list.innerHTML.split('<div class="mp-section"').slice(1).map(part => [...part.matchAll(/<input type="checkbox" value="([^"]+)"/g)].map(m => m[1]));
      const rowsOfKind = id => transactions.find(row => row.id === id);
      const mine = cards.find(card => (ids.length ? card.includes(ids[0]) : rowsOfKind(card[0])?.section && ({ borrowed: 'Borrowed', lent: 'Lent out', hold: 'On hold', savings: 'Savings' }[kind] === rowsOfKind(card[0]).section))) || cards[0] || [];
      const presetIds = [...list.innerHTML.matchAll(/<input type="checkbox" value="([^"]+)" checked/g)].map(match => match[1]);
      const chosenIds = ids.length ? ids : selection ? presetIds : [];
      const available = global ? cards.flat() : mine;
      const boxes = available.map(id => ({ value: id, checked: chosenIds.includes(id) }));
      if (global) list.querySelectorAll = () => boxes;
      const card = { querySelectorAll: () => boxes };
      const choice = { dataset: { moneyPickKind: kind, moneyHow: how, ...(global ? { moneyHowGlobal: how } : {}) }, closest: () => card };
      const event = { target: { closest: sel => (sel === '[data-money-how], [data-money-how-global]' ? choice : null) } };
      document.querySelector('#money-picker-dialog').dataset.targetMonth = month;
      await handler(event);
      // the repayment dialog is now open: fill it in the way the form would be, and save
      await new Promise(resolve => setTimeout(resolve, 0));
      const form = document.querySelector('#close-form');
      if (!api.closeState.moneyId) return { opened: false, all };
      const initialDialogState = {
        paymentMode: form.elements.paymentMode.value,
        amountDisabled: form.elements.amount.disabled,
        remainderHidden: document.querySelector('#close-remainder-choice').hidden
      };
      form.elements.date.value = date || `${month}-20`;
      form.elements.amount.value = String(amount);
      form.elements.label.value = label;
      form.elements.paymentMode.value = paymentMode;
      form.elements.remainderTreatment.value = remainderTreatment;
      toasts.length = 0;
      await api.saveClose(form);
      return { opened: true, error: document.querySelector('#close-error'), form, initialDialogState };
    },
    // What is open on an original: its running balance once it has been touched, its own amount before that.
    balance: (row, kind, date = '2999-12-31') => (row.moneyId ? api.moneyBalance(row.moneyId, 'inr', kind, date) : Number(row.amount))
  };
  return money;
}

module.exports = { world, ExpenseStore };
