// Run with: node --test tests/money-page.test.js
// Money topics: one standalone card per topic and currency, joined across entry dates with Debit/Credit lanes, subsections and notes.
// The real functions from kajanauday.js run against an
// in-memory ledger (tests/helpers/money-world.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/money-world.js');

// [kind, page title, icon, the cash role, the direction of the ORIGINAL ('out' = money leaves me), of the one that takes from it]
const KINDS = [['lent', 'Lending', 'arrow-up-right', 'lend', 'out', 'in'], ['borrowed', 'Borrowing', 'arrow-down-left', 'borrow', 'in', 'out'], ['hold', 'On hold', 'lock', 'hold', 'out', 'in'], ['savings', 'Savings', 'pig-money', 'save', 'out', 'in']];
const open = async (w, kind, focus = '') => { w.api.mp.mpState.kind = kind; await w.api.mp.openMoneyPage(kind, { focus }); return w; };
const html = (w, id) => w.document.querySelector(id).innerHTML;
const box = (w, kind, name = 'Ravi') => w.api.mp.moneyBoxes(kind).find(item => item.name === name);
function topicContext(w, { key, kind, side = 'debit', sub = '', id = '' }) {
  const page = w.document.querySelector('#money-page');
  w.api.mp.setupMoneyPage();
  const boxEl = { dataset: { mpKey: key, mpKind: kind } };
  const subEl = sub ? { dataset: { mpSub: sub } } : null;
  const rowEl = id ? { dataset: { mpRow: id, mpSub: sub, mpSide: side } } : null;
  const sideEl = { dataset: { topicSide: side } };
  page.listeners.contextmenu({
    target: { closest: selector => ({
      'input, select, textarea, form': null,
      '.month-block': null,
      '.mp-box': boxEl,
      '#mp-boxes, #mp-empty': null,
      '[data-mp-sub]': subEl,
      '.mp-row': rowEl,
      '[data-topic-side]': sideEl
    })[selector] ?? null },
    preventDefault() {}
  });
  return w.document.querySelector('#mp-menu').innerHTML;
}
async function topicMenuAction(w, action, { key, kind, side = 'debit', sub = '', id = '' }) {
  const button = { dataset: { mpAct: action, key, kind, side, sub, id } };
  await w.document.querySelector('#money-page').listeners.click({
    target: { closest: selector => selector === '[data-mp-act]' ? button : null }
  });
}

for (const [kind, title, icon, role, firstDir, lessDir] of KINDS) {
  test(`${kind}: entries across months render in one standalone topic card`, async () => {
    const w = world();
    w.source(kind, { section: 'Ravi', description: 'First', amount: 100000, month: '2026-08', day: '10' });
    w.source(kind, { section: 'Ravi', description: 'Second', amount: -30000, month: '2026-10', day: '05' });
    w.source(kind, { section: 'Asha', description: 'Other person', amount: 50000, month: '2026-09', day: '01' });
    await open(w, kind);
    const page = html(w, '#mp-boxes');
    assert.doesNotMatch(page, /month-block|data-month-key|month-summary/);
    assert.equal((page.match(/data-mp-key="inr\|Ravi"/g) || []).length, 1, 'one card per topic, not per month');
    assert.match(page, /data-topic-side="debit"/);
    assert.match(page, /data-topic-side="credit"/);
    assert.match(page, /class="mp-sum-debit"/);
    assert.match(page, /class="mp-sum-credit"/);
    assert.match(page, /class="mp-sum-balance"/);
    assert.match(page, /data-mp-row="[^"]+"[^>]*>[\s\S]*?First/);
    assert.match(page, /data-mp-row="[^"]+"[^>]*>[\s\S]*?Second/);
    assert.match(page, /data-mp-side="debit"/);
    assert.match(page, /data-mp-side="credit"/);
    const topic = box(w, kind, 'Ravi');
    assert.equal(topic.debit, kind === 'borrowed' ? 30000 : 100000);
    assert.equal(topic.credit, kind === 'borrowed' ? 100000 : 30000);
    assert.equal(topic.balance, 70000);
    assert.equal(role.length > 0 && title.length > 0, true);
  });

  test(`${kind}: adding an entry from a box writes it to that month's section, in the direction chosen`, async () => {
    const w = world();
    w.source(kind, { section: 'Ravi', amount: 100000, month: '2026-08', day: '10' });
    await open(w, kind);
    let r = await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-10-12', description: 'Taken from it', place: 'Bank transfer', amount: -25000 });
    assert.equal(r.error, undefined, r.error);
    const added = w.transactions.find(row => row.description === 'Taken from it');
    assert.equal(added.amount, -25000);
    assert.equal(added.section, 'Ravi');
    assert.equal(added.category, 'Direct entries');
    assert.equal(added.moneyRole, role);
    assert.equal(added.place, 'Bank transfer');
    assert.doesNotMatch(html(w, '#mp-boxes'), /data-toggle-entry[^>]*>[\s\S]*?ti-notes/, 'entries without notes have no note symbol');
    const section = w.sections('2026-10').find(item => item.name === 'Ravi');
    assert.ok(section, 'the same section is made in that month');
    assert.equal(section.kind, kind);
    assert.equal(section.type, 'net');
    assert.equal(section.roles['Direct entries'], role);
    r = await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-10-20', description: 'Original again', amount: 5000 });
    assert.equal(w.transactions.find(row => row.description === 'Original again').amount, 5000);
    assert.equal(box(w, kind).balance, 100000 - 25000 + 5000);
  });

  test(`${kind}: a subsection groups entries, month by month, and the month card gets only its own entries`, async () => {
    const w = world();
    w.source(kind, { section: 'Chit fund', category: 'Scheme A', amount: 40000, month: '2026-08', day: '03' });
    await open(w, kind);
    await w.api.mp.moneyAddEntry({ key: 'inr|Chit fund', date: '2026-10-03', description: 'Oct instalment', amount: 40000, choice: 'Scheme A' });
    await w.api.mp.moneyAddEntry({ key: 'inr|Chit fund', date: '2026-10-04', description: 'In a new group', amount: 1000, choice: '__new__', typed: 'Scheme B' });
    const aug = w.sections('2026-08').find(item => item.name === 'Chit fund');
    const oct = w.sections('2026-10').find(item => item.name === 'Chit fund');
    assert.ok(aug && oct);
    assert.deepEqual([...oct.subsections].sort(), ['Scheme A', 'Scheme B']);
    assert.equal(oct.roles['Scheme B'], role);
    const octEntries = w.transactions.filter(row => row.section === 'Chit fund' && row.date.startsWith('2026-10'));
    const augEntries = w.transactions.filter(row => row.section === 'Chit fund' && row.date.startsWith('2026-08'));
    assert.equal(octEntries.length, 2);
    assert.equal(augEntries.length, 1, 'August keeps only its own entry');
    const page = html(w, '#mp-boxes');
    w.api.mp.renderMoneyPage();
    const rendered = html(w, '#mp-boxes');
    assert.ok(rendered.includes('Scheme A') && rendered.includes('Scheme B'), 'subsection headings');
    assert.equal((box(w, kind, 'Chit fund').rows.length), 3);
    assert.ok(page.length > 0);
  });

  test(`${kind}: a new topic is made and shows up empty`, async () => {
    const w = world();
    await open(w, kind);
    const r = await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Goa trip', date: '2026-10-03', kind, mode: kind === 'borrowed' ? 'borrowed' : 'outgoing' });
    assert.equal(r.error, undefined, r.error);
    const section = w.sections('2026-10').find(item => item.name === 'Goa trip');
    assert.equal(section.kind, kind);
    assert.equal(section.topicMode, kind === 'borrowed' ? 'borrowed' : 'outgoing');
    assert.equal(section.type, 'net');
    assert.equal(box(w, kind, 'Goa trip').rows.length, 0);
    w.api.mp.renderMoneyPage();
    assert.ok(html(w, '#mp-boxes').includes('Goa trip'));
    assert.match(html(w, '#mp-boxes'), /Debit/);
    assert.match(html(w, '#mp-boxes'), /Credit/);
    const again = await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Goa trip', date: '2026-10-20', kind, mode: kind === 'borrowed' ? 'borrowed' : 'outgoing' });
    assert.match(again.message, /already/);
    assert.equal(w.sections('2026-10').filter(item => item.name === 'Goa trip').length, 1);
  });
}

test('Money topic context actions omit the old repayment and add-more shortcuts', async () => {
  for (const kind of ['lent', 'borrowed', 'hold', 'savings']) {
    for (const scope of ['section', 'subsection', 'entry']) {
      const w = world();
      const first = w.source(kind, { section: 'Accounts', category: 'A', description: 'First', amount: 50000 });
      const page = w.document.querySelector('#money-page');
      w.api.mp.setupMoneyPage();
      const boxEl = { dataset: { mpKey: 'inr|Accounts', mpKind: kind } };
      const subEl = scope === 'subsection' ? { dataset: { mpSub: 'A' } } : null;
      const rowEl = scope === 'entry' ? { dataset: { mpRow: first.id, mpSub: 'A' } } : null;
      const target = { closest: selector => ({
        'input, select, textarea, form': null,
        '.mp-box': boxEl,
        '#mp-boxes, #mp-empty': null,
        '[data-mp-sub]': subEl,
        '.mp-row': rowEl
      })[selector] ?? null };
      await page.listeners.contextmenu({ target, preventDefault() {} });
      const menu = w.document.querySelector('#mp-menu').innerHTML;
      assert.doesNotMatch(menu, /data-mp-act="(?:less|more)"/, `${kind} ${scope} omits old linked-money shortcuts`);
      assert.match(menu, /data-mp-act="entry"/, 'adding an ordinary entry remains available');
    }
  }
});

test('long-pressing a Money topic opens its touch menu', async () => {
  const w = world();
  w.source('lent', { section: 'Accounts', category: 'A', description: 'First', amount: 50000 });
  const page = w.document.querySelector('#money-page');
  w.api.mp.setupMoneyPage();
  const boxEl = { dataset: { mpKey: 'inr|Accounts', mpKind: 'lent' } };
  const target = { closest: selector => ({
    'input, select, textarea, form': null,
    '.month-block': null,
    '.mp-box': boxEl,
    '#mp-boxes, #mp-empty': null
  })[selector] ?? null };

  page.listeners.touchstart({
    target,
    touches: [{ pageX: 120, pageY: 240, clientX: 120, clientY: 240 }]
  });
  assert.equal(page.classList.contains('mp-touch-pressing'), true);
  let contextPrevented = false;
  page.listeners.contextmenu({ target, preventDefault() { contextPrevented = true; } });
  page.listeners.touchcancel();
  assert.equal(contextPrevented, true, 'the browser context menu during a hold is suppressed without cancelling the hold');
  await new Promise(resolve => setTimeout(resolve, 850));

  const menu = w.document.querySelector('#mp-menu');
  assert.equal(menu.hidden, false);
  assert.equal(menu.classList.contains('is-touch-menu'), true);
  assert.match(menu.innerHTML, /data-mp-act="entry"/);
  assert.match(menu.innerHTML, /data-mp-act="topic-state"/);
  page.listeners.touchend();
  assert.equal(page.classList.contains('mp-touch-pressing'), false);
});

test('Money sections and subsections use the month ledger expandable hierarchy', async () => {
  for (const [kind] of KINDS) {
    const w = world();
    w.source(kind, { section: 'Kitasuna-5-Chome UR House', category: 'UR - Kitasuna5Chome', amount: 100000 });
    await open(w, kind);
    const rendered = html(w, '#mp-boxes');
    assert.match(rendered, /<section class="ledger-panel[^"]*\bmp-box\b[^"]*"[^>]*data-mp-key="inr\|Kitasuna-5-Chome UR House"/, `${kind} has a standalone topic card`);
    assert.match(rendered, new RegExp(`mp-kind-${kind}`), `${kind} has its own card tint`);
    assert.match(rendered, /<details class="mp-topic-side"[^>]*data-topic-side="debit"/, `${kind} has a collapsible Debit lane`);
    assert.match(rendered, /<details class="mp-topic-side"[^>]*data-topic-side="credit"/, `${kind} has a collapsible Credit lane`);
    assert.match(rendered, /<details class="mp-flow-sub"[^>]*data-mp-sub="UR - Kitasuna5Chome"/, `${kind} has a collapsible subsection`);
    const totals = rendered.match(/<div class="mp-topic-totals"[^>]*>[\s\S]*?<\/div>/)?.[0] || '';
    assert.ok(totals, `${kind} renders topic totals in the header`);
    assert.doesNotMatch(totals, /<em>/, 'the colored figures have no visible labels');
  }
});

test('Money cards, Debit, Credit, and subsection details start collapsed and remember toggles', async () => {
  const w = world();
  w.source('hold', { section: 'Kitasuna-5-Chome UR House', category: 'UR - Kitasuna5Chome', amount: 100000 });
  await open(w, 'hold');
  const rendered = html(w, '#mp-boxes');
  const cardKey = 'hold|inr|Kitasuna-5-Chome UR House';
  const cardAt = rendered.indexOf(`data-mp-card-key="${cardKey}"`);
  const cardTag = rendered.slice(rendered.lastIndexOf('<details', cardAt), rendered.indexOf('>', cardAt) + 1);
  assert.doesNotMatch(cardTag, /\sopen(?:\s|>)/, 'the whole card starts collapsed');
  for (const side of ['debit', 'credit']) {
    const at = rendered.indexOf(`data-topic-side="${side}"`);
    const tag = rendered.slice(rendered.lastIndexOf('<details', at), rendered.indexOf('>', at) + 1);
    assert.doesNotMatch(tag, /\sopen(?:\s|>)/, `${side} starts collapsed`);
  }
  const at = rendered.indexOf('data-mp-sub="UR - Kitasuna5Chome"');
  const tag = rendered.slice(rendered.lastIndexOf('<details', at), rendered.indexOf('>', at) + 1);
  assert.doesNotMatch(tag, /\sopen>/);

  w.api.mp.setupMoneyPage();
  const key = 'hold|inr|Kitasuna-5-Chome UR House|debit';
  const details = { dataset: { mpSideKey: key }, open: true };
  await w.document.querySelector('#money-page').listeners.toggle({
    target: { closest: selector => selector === '[data-mp-subsection]' ? null : selector === '[data-topic-side]' ? details : null }
  });
  assert.equal(w.api.mp.mpState.flowOpen[key], true);
  w.api.mp.renderMoneyPage();
  assert.match(html(w, '#mp-boxes'), /data-topic-side="debit"[^>]* open>/);

  const card = { dataset: { mpCardKey: cardKey }, open: true };
  await w.document.querySelector('#money-page').listeners.toggle({
    target: { closest: selector => selector === '[data-mp-subsection]' || selector === '[data-topic-side]' ? null : selector === '[data-mp-card]' ? card : null }
  });
  assert.equal(w.api.mp.mpState.cardOpen[cardKey], true);
  w.api.mp.renderMoneyPage();
  assert.match(html(w, '#mp-boxes'), /data-mp-card-key="hold\|inr\|Kitasuna-5-Chome UR House" open>/);

  card.open = false;
  await w.document.querySelector('#money-page').listeners.toggle({
    target: { closest: selector => selector === '[data-mp-subsection]' || selector === '[data-topic-side]' ? null : selector === '[data-mp-card]' ? card : null }
  });
  w.api.mp.renderMoneyPage();
  const collapsed = html(w, '#mp-boxes');
  const collapsedAt = collapsed.indexOf(`data-mp-card-key="${cardKey}"`);
  const collapsedTag = collapsed.slice(collapsed.lastIndexOf('<details', collapsedAt), collapsed.indexOf('>', collapsedAt) + 1);
  assert.doesNotMatch(collapsedTag, /\sopen(?:\s|>)/);

  Object.assign(w.api.mp.mpState, { form: 'inr|Kitasuna-5-Chome UR House', formKind: 'hold' });
  w.api.mp.renderMoneyPage();
  const formMarkup = html(w, '#mp-boxes');
  assert.match(formMarkup, /data-mp-card-key="hold\|inr\|Kitasuna-5-Chome UR House" open>/, 'an active entry form reveals its card');
});

test('the visible Add card action opens the new Money card form', async () => {
  const w = world();
  await open(w, 'hold');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const button = { closest: selector => selector === '[data-mp-add-card]' ? {} : null };
  await page.listeners.click({ target: button });
  assert.equal(w.api.mp.mpState.adding, true);
  assert.match(w.document.querySelector('#mp-new').innerHTML, /New topic/);
  assert.match(w.document.querySelector('#mp-new').innerHTML, /Choose topic type/);
});

test('adding a Money card requires an explicit type and currency, and supports all four types', async () => {
  const w = world();
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  w.api.mp.mpState.adding = true;
  w.api.mp.renderMoneyPage();
  const markup = w.document.querySelector('#mp-new').innerHTML;
  assert.match(markup, /name="kind" aria-label="Topic type" required/);
  for (const [kind, label] of [['lent', 'Lend'], ['borrowed', 'Borrow'], ['hold', 'Hold'], ['savings', 'Save']]) {
    assert.match(markup, new RegExp(`value="${kind}">${label}</option>`));
  }
  assert.match(markup, /Choose currency/);
  assert.match(markup, /value="inr">INR/);
  assert.match(markup, /value="jpy">JPY/);

  const page = w.document.querySelector('#money-page');
  const error = { textContent: '', hidden: true };
  const field = value => ({ value });
  const form = {
    elements: { kind: field(''), currency: field(''), name: field('Kyoto') },
    matches: selector => selector === '[data-mp-new]',
    querySelector: () => error
  };
  await page.listeners.submit({ preventDefault() {}, target: form });
  assert.equal(error.textContent, 'Choose a money type.');
  assert.equal(w.sections('2026-10', 'inr').length, 0);

  form.elements.kind.value = 'lent';
  await page.listeners.submit({ preventDefault() {}, target: form });
  assert.equal(error.textContent, 'Choose a currency.');
  assert.equal(w.sections('2026-10', 'inr').length, 0);

  form.elements.currency.value = 'jpy';
  await page.listeners.submit({ preventDefault() {}, target: form });
  const created = box(w, 'lent', 'Kyoto');
  assert.ok(created);
  assert.equal(created.property, 'jpy');
  assert.equal(created.mode, 'outgoing');

  for (const [kind, name, property] of [['borrowed', 'Emergency loan', 'inr'], ['hold', 'Temporary hold', 'jpy'], ['savings', 'Travel fund', 'inr']]) {
    const worldForType = world();
    await open(worldForType, 'all');
    worldForType.api.mp.setupMoneyPage();
    worldForType.api.mp.mpState.adding = true;
    worldForType.api.mp.renderMoneyPage();
    const typeForm = {
      elements: { kind: field(kind), currency: field(property), name: field(name) },
      matches: selector => selector === '[data-mp-new]',
      querySelector: () => ({ textContent: '', hidden: true })
    };
    await worldForType.document.querySelector('#money-page').listeners.submit({ preventDefault() {}, target: typeForm });
    const createdTopic = box(worldForType, kind, name);
    assert.ok(createdTopic, `${kind} topic is created`);
    assert.equal(createdTopic.property, property);
    assert.equal(createdTopic.mode, kind === 'borrowed' ? 'borrowed' : 'outgoing');
  }
});

test('the Money page follows the top currency filter for all, INR, and JPY topics', async () => {
  const w = world();
  w.source('lent', { section: 'INR older', month: '2026-08' });
  w.source('lent', { section: 'INR newer', month: '2026-11' });
  await w.api.mp.moneyCreateSection({ property: 'jpy', name: 'JPY older', date: '2026-08-03', kind: 'hold' });
  await w.api.mp.moneyCreateSection({ property: 'jpy', name: 'JPY newer', date: '2026-11-03', kind: 'hold' });
  await open(w, 'all');

  const all = html(w, '#mp-boxes');
  const inrAt = all.indexOf('data-mp-currency="inr"');
  const jpyAt = all.indexOf('data-mp-currency="jpy"');
  assert.ok(inrAt >= 0 && jpyAt > inrAt, 'INR topics are grouped left of the JPY column');
  const inrColumn = all.slice(inrAt, jpyAt);
  const jpyColumn = all.slice(jpyAt);
  assert.ok(inrColumn.indexOf('INR newer') < inrColumn.indexOf('INR older'), 'INR topics are newest first');
  assert.ok(jpyColumn.indexOf('JPY newer') < jpyColumn.indexOf('JPY older'), 'JPY topics are newest first');

  w.api.setCurrencyView('INR');
  w.api.mp.renderMoneyPage();
  assert.match(html(w, '#mp-boxes'), /INR newer/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /JPY newer/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /data-mp-currency="jpy"/);

  w.api.setCurrencyView('JPY');
  w.api.mp.renderMoneyPage();
  assert.match(html(w, '#mp-boxes'), /JPY newer/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /INR newer/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /data-mp-currency="inr"/);
});

test('deleting a base entry warns and detaches its repayment as a visible Money buffer; restoring relinks it', async () => {
  const w = world();
  const source = w.source('borrowed', { section: 'Family', description: 'Family loan', amount: 100000 });
  await w.touch({ kind: 'borrowed', ids: [source.id], amount: 300, month: '2026-10', date: '2026-10-20' });
  const repayment = w.transactions.find(row => row.moneyRef?.description === 'Family loan');
  assert.ok(repayment.moneyId, 'initial repayment is linked');

  w.api.deleteRow({ deleteRow: 'entry', entryId: source.id });
  assert.ok(w.confirmations[0].includes('will be unlinked and kept as buffer'));
  assert.ok(!w.transactions.some(row => row.id === source.id));
  assert.equal(repayment.moneyId, undefined);
  assert.equal(repayment.moneyRef, undefined);
  assert.equal(repayment.moneyBuffer, true);
  assert.equal(box(w, 'borrowed', 'Family').balance, -30000);
  assert.match(w.api.mp.moneyBoxHtml(box(w, 'borrowed', 'Family'), 'borrowed'), /Buffer/);

  await w.api.restoreTrash(w.store.trashList[0].id);
  const restored = w.transactions.find(row => row.id.startsWith(`${source.id}-r`));
  const restoredPayment = w.transactions.find(row => row.id === repayment.id);
  assert.ok(restored);
  assert.equal(restoredPayment.moneyId, source.moneyId);
  assert.equal(restoredPayment.moneyRef.description, source.description);
});

test('deleting a Money card removes its month entries and sections and keeps the card restorable', async () => {
  const w = world();
  const first = w.source('hold', { section: 'Rental deposit', description: 'August deposit', amount: 100000, month: '2026-08' });
  w.source('hold', { section: 'Rental deposit', description: 'October top-up', amount: 25000, month: '2026-10' });
  await open(w, 'hold');
  const result = w.api.mp.moneyDeleteCard({ key: 'inr|Rental deposit', kind: 'hold' });
  assert.ok(result.message);
  assert.ok(w.confirmations.at(-1).includes('across all months'));
  assert.equal(w.transactions.some(row => row.section === 'Rental deposit'), false);
  assert.equal(w.sections('2026-08').some(section => section.name === 'Rental deposit'), false);
  assert.equal(w.sections('2026-10').some(section => section.name === 'Rental deposit'), false);
  await w.api.restoreTrash(w.store.trashList[0].id);
  assert.ok(w.transactions.some(row => row.description === first.description));
  assert.equal(w.transactions.filter(row => row.section === 'Rental deposit').length, 2);
  assert.equal(w.sections('2026-08').some(section => section.name === 'Rental deposit'), true);
  assert.equal(w.sections('2026-10').some(section => section.name === 'Rental deposit'), true);
});

test('a settled topic stays visible as one topic card', async () => {
  const w = world();
  w.source('lent', { section: 'Done', description: 'Lent', amount: 50000, day: '01' });
  w.source('lent', { section: 'Done', description: 'Back', amount: -50000, day: '02' });
  w.source('lent', { section: 'Active', description: 'Lent', amount: 10000, day: '03' });
  await open(w, 'lent');
  const page = html(w, '#mp-boxes');
  assert.ok(page.includes('Active') && page.includes('Done'));
  assert.match(page, /data-mp-key="inr\|Done"/);
  assert.match(page, /data-mp-row="[^"]+"[^>]*>[\s\S]*?Back/);
  // an entry added to a settled box makes it active again
  await w.api.mp.moneyAddEntry({ key: 'inr|Done', kind: 'lent', side: 'debit', date: '2026-10-09', description: 'More', amount: 100 });
  w.api.mp.renderMoneyPage();
  assert.ok(html(w, '#mp-boxes').includes('Done'));
});

test('nonzero topic balances can be kept while closing, then explicitly reopened', async () => {
  for (const [kind] of KINDS) {
    const w = world();
    w.source(kind, { section: 'Account', month: '2026-08', amount: 50000 });
    w.source(kind, { section: 'Account', month: '2026-10', amount: 25000 });
    await open(w, kind);
    const key = 'inr|Account';

    assert.deepEqual({ ...w.api.mp.moneySetCardClosed({ key, kind, closed: true }) }, { requiresChoice: true });
    w.api.mp.openMoneyTopicClose({ key, kind });
    const form = w.document.querySelector('#topic-close-form');
    form.elements.date.value = '2026-10-25';
    form.elements.treatment.value = 'keep';
    const closed = await w.api.mp.saveMoneyTopicClose(form);
    assert.ok(closed.message);
    assert.ok(w.sections('2026-08').find(section => section.name === 'Account').closed);
    assert.ok(w.sections('2026-10').find(section => section.name === 'Account').closed);
    assert.match(html(w, '#mp-boxes'), /data-mp-key="inr\|Account" data-mp-kind="[^"]+"[\s\S]*?data-mp-closed="true"[^>]*><i class="ti ti-lock-open"/);
    assert.notEqual(box(w, kind, 'Account').balance, 0, 'closing does not require the balance to be zero');
    assert.match((await w.api.mp.moneyAddEntry({ key, kind, date: '2026-10-26', description: 'Blocked', amount: 100 })).error, /closed.*reopen/i);

    const reopened = w.api.mp.moneySetCardClosed({ key, kind, closed: false });
    assert.ok(reopened.message);
    assert.equal(w.sections('2026-08').find(section => section.name === 'Account').closed, undefined);
    assert.equal(w.sections('2026-10').find(section => section.name === 'Account').closed, undefined);
    if (kind !== 'savings') assert.equal(w.sections('2026-08').find(section => section.name === 'Account').moneyReopened, true);

    const added = await w.api.mp.moneyAddEntry({ key, kind, date: '2026-10-12', description: 'After reopening', amount: 100 });
    assert.ok(added.message);
    assert.ok(w.transactions.some(row => row.description === 'After reopening'));
  }
});

test('closing classifies borrowed forgiveness as income and a lending write-off as expense', async () => {
  const cases = [
    { kind: 'borrowed', treatment: 'forgive', sectionType: 'income', amount: 100000 },
    { kind: 'lent', treatment: 'writeoff', sectionType: 'expense', amount: 100000 }
  ];
  for (const { kind, treatment, sectionType, amount } of cases) {
    const w = world();
    w.source(kind, { section: 'Close me', amount });
    await open(w, kind);
    w.api.mp.openMoneyTopicClose({ key: 'inr|Close me', kind });
    const form = w.document.querySelector('#topic-close-form');
    form.elements.date.value = '2026-10-25';
    form.elements.treatment.value = treatment;
    const closed = await w.api.mp.saveMoneyTopicClose(form);
    assert.ok(closed.message);
    assert.equal(box(w, kind, 'Close me').balance, 0);
    assert.ok(w.sections('2026-10').some(section => section.type === sectionType));
    assert.ok(w.transactions.some(row => row.type === sectionType && row.amount === amount));
    assert.ok(w.sections('2026-10').find(section => section.type === 'net' && section.name === 'Close me').closed);
  }
});

test('closing a topic with an overpayment records the chosen income or expense without blocking close', async () => {
  const cases = [
    { kind: 'borrowed', treatment: 'expense', sectionType: 'expense' },
    { kind: 'lent', treatment: 'income', sectionType: 'income' }
  ];
  for (const { kind, treatment, sectionType } of cases) {
    const w = world();
    w.source(kind, { section: 'Overpaid', amount: kind === 'borrowed' ? 50000 : 100000 });
    w.source(kind, { section: 'Overpaid', month: '2026-10', day: '12', amount: kind === 'borrowed' ? -70000 : -120000 });
    await open(w, kind);
    assert.equal(box(w, kind, 'Overpaid').balance, -20000);
    w.api.mp.openMoneyTopicClose({ key: 'inr|Overpaid', kind });
    const form = w.document.querySelector('#topic-close-form');
    form.elements.date.value = '2026-10-25';
    form.elements.treatment.value = treatment;
    await w.api.mp.saveMoneyTopicClose(form);
    assert.ok(w.transactions.some(row => row.type === sectionType && row.amount === 20000));
    assert.equal(box(w, kind, 'Overpaid').balance, -20000);
    assert.equal(box(w, kind, 'Overpaid').closed, true);
  }
});

test('a failed closing action leaves the topic open and does not create an adjustment', async () => {
  const w = world();
  w.source('lent', { section: 'Still open', amount: 100000 });
  w.sections('2026-10').push({ name: 'Expenses', type: 'expense', subsections: [], closed: true });
  await open(w, 'lent');
  const before = w.transactions.length;
  w.api.mp.openMoneyTopicClose({ key: 'inr|Still open', kind: 'lent' });
  const form = w.document.querySelector('#topic-close-form');
  form.elements.date.value = '2026-10-25';
  form.elements.treatment.value = 'writeoff';
  await w.api.mp.saveMoneyTopicClose(form);
  assert.match(w.document.querySelector('#topic-close-error').textContent, /expense section is closed/i);
  assert.equal(w.transactions.length, before);
  assert.equal(box(w, 'lent', 'Still open').closed, false);
  assert.equal(w.sections('2026-10').some(section => section.name === 'Still open'), false);
});

test('all view keeps money types separate and does not render add buttons inside boxes', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', description: 'Lent', amount: 10000 });
  w.source('borrowed', { section: 'Asha', description: 'Borrowed', amount: 20000 });
  w.source('hold', { section: 'Cash', description: 'Held', amount: 30000 });
  w.source('savings', { section: 'Travel', description: 'Saved', amount: 40000 });
  await open(w, 'all');
  const page = html(w, '#mp-boxes');
  assert.ok(!page.includes('mp-kind-heading'), 'All view has no redundant kind section headings');
  for (const name of ['Ravi', 'Asha', 'Cash', 'Travel']) assert.ok(page.includes(name));
  assert.ok(!page.includes('data-mp-box-act') && !page.includes('mp-box-action') && !page.includes('mp-none-add'));
  const opened = await w.api.mp.moneyAddEntry({ key: 'inr|Asha', date: '2026-10-10', description: 'Repayment', amount: 1000, side: 'debit', kind: 'borrowed' });
  assert.equal(opened.error, undefined, opened.error);
  assert.equal(w.transactions.find(row => row.description === 'Repayment').moneyRole, 'borrow');
});

test('amounts in two currencies stay in separate boxes even with the same name', async () => {
  const w = world();
  w.store.currencies.jpy = { code: 'JPY' };
  w.source('lent', { section: 'Ravi', amount: 1000 });
  const key = 'jpy|Ravi';
  await open(w, 'lent');
  const r = await w.api.mp.moneyCreateSection({ property: 'jpy', name: 'Ravi', date: '2026-10-03' });
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual([...w.api.mp.moneyBoxes('lent').map(item => item.key)].sort(), ['inr|Ravi', key]);
});

test('write-offs reduce the balance and render as topic adjustments', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', description: 'Lent', amount: 100000, day: '01' });
  w.source('lent', { section: 'Ravi', description: 'Got some back', amount: -60000, day: '02' });
  const sec = w.sections('2026-08').find(item => item.name === 'Ravi');
  sec.subsections.push('Written off'); sec.roles['Written off'] = 'writeoff';
  w.transactions.push({ id: 'wo', property: 'inr', date: '2026-08-20', section: 'Ravi', category: 'Written off', description: 'Gave up', amount: 40000, type: 'net', moneyRole: 'writeoff', place: '' });
  await open(w, 'lent');
  const ravi = box(w, 'lent');
  assert.equal(ravi.balance, 0);
  assert.equal(ravi.debit, 100000);
  assert.equal(ravi.credit, 100000);
  w.api.mp.renderMoneyPage();
  const page = html(w, '#mp-boxes');
  assert.ok(page.includes('Gave up') && page.includes('Written off'));
  assert.match(page, /data-mp-row="wo"/);
  assert.match(page, /Gave up/);
  // the subsection that counts differently cannot be used for a normal entry
  const refused = await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-08-25', description: 'x', amount: 100, choice: 'Written off' });
  assert.match(refused.error, /counts differently/);
});

test('a topic cannot be made, or filled, where the month already has a different kind of section by that name', async () => {
  const w = world();
  w.sections('2026-10').push({ name: 'Ravi', type: 'expense', subsections: ['Bills'], roles: {} });
  await open(w, 'lent');
  assert.match((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Ravi', date: '2026-10-03', kind: 'lent' })).error, /different section|already has a section/);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', kind: 'lent', date: '2026-10-03', description: 'x', amount: 100 })).error, /different section|already has a section/);
  assert.equal(w.transactions.length, 0, 'nothing was written');
  w.sections('2026-11').push({ name: 'Closed one', type: 'net', kind: 'lent', closed: true, subsections: [], roles: {} });
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Closed one', kind: 'lent', date: '2026-11-03', description: 'x', amount: 100 })).error, /closed/);
});

test('bad input is refused with a reason and nothing is written', async () => {
  const w = world();
  w.source('borrowed', { section: 'Bank', amount: 1000 });
  await open(w, 'borrowed');
  const n = w.transactions.length;
  assert.match((await w.api.mp.moneyCreateSection({ property: 'inr', name: '   ', date: '2026-10-03' })).error, /name/i);
  assert.match((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'X', date: '2026-13-45' })).error, /valid date/i);
  assert.match((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'X', date: '2031-01-05' })).error, /not set up/);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Bank', date: '2026-10-03', description: '', amount: 100 })).error, /description/i);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Bank', date: '2026-10-03', description: 'x', amount: 0 })).error, /amount/i);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Bank', date: '2026-10-03', description: 'x', amount: NaN })).error, /amount/i);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Bank', date: '2026-02-30', description: 'x', amount: 100 })).error, /valid date/i);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Bank', date: '2026-10-03', description: 'x', amount: 100, choice: '__new__', typed: '  ' })).error, /subsection/i);
  assert.equal(w.transactions.length, n);
});

test('changing an entry: date, description and side-aware amount, and the balance follows', async () => {
  const w = world();
  const a = w.source('lent', { section: 'Ravi', description: 'Lent', amount: 100000, month: '2026-10', day: '10' });
  const b = w.source('lent', { section: 'Ravi', description: 'Back', amount: -30000, month: '2026-10', day: '12' });
  await open(w, 'lent');
  let r = await w.api.mp.moneyEdit({ id: b.id, day: '14', description: 'Back, corrected', amount: -45000, kind: 'lent' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(b.amount, -45000, 'still taking from it');
  assert.equal(b.date, '2026-10-14');
  assert.equal(box(w, 'lent').balance, 55000);
  r = await w.api.mp.moneyEdit({ id: b.id, day: '14', description: 'Actually lent more', amount: 45000, kind: 'lent' });
  assert.equal(b.amount, 45000, 'the sign typed decides the direction');
  assert.equal(box(w, 'lent').balance, 145000);
  assert.match((await w.api.mp.moneyEdit({ id: a.id, day: '12', description: '', amount: 5, kind: 'lent' })).error, /description/i);
  assert.match((await w.api.mp.moneyEdit({ id: a.id, day: '12', description: 'x', amount: 0, kind: 'lent' })).error, /amount/i);
  assert.match((await w.api.mp.moneyEdit({ id: a.id, day: '40', description: 'x', amount: 5, kind: 'lent' })).error, /day/i);
  assert.match((await w.api.mp.moneyEdit({ id: 'nope', day: '1', description: 'x', amount: 5, kind: 'lent' })).error, /found/i);
});

test('topic cards show entry notes and let you add, edit, and date them independently', async () => {
  const w = world();
  const entry = w.source('borrowed', { section: 'Cupboards', description: 'Loan', amount: 70000, month: '2026-08' });
  const first = { id: 'note-1', parentId: entry.id, property: entry.property, date: '2026-08-11', section: entry.section, category: entry.category, description: 'Shelf', place: 'Wood', amount: 20000, type: 'net' };
  const second = { id: 'note-2', parentId: entry.id, property: entry.property, date: '2026-08-12', section: entry.section, category: entry.category, description: 'Cabinet', amount: 50000, type: 'net' };
  w.transactions.push(first, second);
  await open(w, 'borrowed');

  assert.equal(box(w, 'borrowed', 'Cupboards').balance, 70000);
  assert.match(html(w, '#mp-boxes'), new RegExp(`data-mp-row="${entry.id}"`));
  assert.match(html(w, '#mp-boxes'), /class="mp-notes-details"[^>]*hidden/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /Details/);
  assert.match(html(w, '#mp-boxes'), /Shelf/);
  assert.match(html(w, '#mp-boxes'), /Cabinet/);
  assert.match(html(w, '#mp-boxes'), /Wood/);

  const added = w.api.mp.moneySaveNote({
    parentId: entry.id, kind: 'borrowed', date: '2026-08-13', description: 'Handles', place: 'Steel', amount: 5000
  });
  assert.equal(added.error, undefined, added.error);
  assert.equal(box(w, 'borrowed', 'Cupboards').balance, 75000);
  assert.match(html(w, '#mp-boxes'), /Handles/);
  assert.match(html(w, '#mp-boxes'), /Steel/);

  const edited = w.api.mp.moneySaveNote({
    parentId: entry.id, noteId: first.id, kind: 'borrowed', date: '2026-08-14', description: 'Wood shelf', place: '', amount: 25000
  });
  assert.equal(edited.error, undefined, edited.error);
  assert.equal(first.date, '2026-08-14');
  assert.equal(first.description, 'Wood shelf');
  assert.equal(box(w, 'borrowed', 'Cupboards').balance, 80000);
  assert.match(html(w, '#mp-boxes'), /Wood shelf/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /<em>Wood<\/em>/);

  const acrossMonths = w.api.mp.moneySaveNote({
    parentId: entry.id, kind: 'borrowed', date: '2026-09-01', description: 'Independent date', amount: 100
  });
  assert.equal(acrossMonths.error, undefined);
  assert.equal(box(w, 'borrowed', 'Cupboards').balance, 80100);
});

test('entries without notes do not toggle or show an empty-notes message when clicked', async () => {
  const w = world();
  const entry = w.source('borrowed', { section: 'Cupboards', description: 'Repayment', amount: 6000 });
  await open(w, 'borrowed');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const row = { dataset: { mpRow: entry.id }, parentElement: { querySelector: () => null } };

  await page.listeners.click({ target: { closest: selector => selector === '[data-mp-row]' ? row : null } });

  assert.equal(w.api.mp.mpState.notesOpen[entry.id], undefined);
  assert.doesNotMatch(html(w, '#mp-boxes'), /No notes yet/);
  assert.doesNotMatch(html(w, '#mp-boxes'), new RegExp(`data-mp-notes="${entry.id}"`));
});

test('Money notes render in the topic entry detail', async () => {
  const w = world();
  const entry = w.source('borrowed', { section: 'Cupboards', description: 'Loan', amount: 70000 });
  const note = { id: 'existing-note', parentId: entry.id, property: entry.property, date: entry.date, section: entry.section, category: entry.category, description: 'Existing part', amount: 70000, type: 'net' };
  w.transactions.push(note);
  await open(w, 'borrowed');
  const page = html(w, '#mp-boxes');
  assert.match(page, new RegExp(`data-mp-row="${entry.id}"`));
  assert.match(page, new RegExp(`data-mp-note-row="existing-note"`));
  assert.match(page, new RegExp(`data-mp-notes="${entry.id}"`));
  assert.match(page, new RegExp(`data-mp-notes-toggle="${entry.id}" aria-expanded="false"[^>]*><i class="ti ti-chevron-right"`));
  assert.doesNotMatch(page, /ti-notes/);
  assert.match(page, /Existing part/);
  assert.doesNotMatch(page, /data-mp-note=/);

  const moneyPage = w.document.querySelector('#money-page');
  w.api.mp.setupMoneyPage();
  const notesPanel = { hidden: true };
  const toggle = {
    dataset: { mpNotesToggle: entry.id },
    setAttribute(name, value) { this[name] = value; },
    closest: selector => selector === '.mp-entry' ? { querySelector: name => name === '[data-mp-notes]' ? notesPanel : toggle } : null
  };
  const clickToggle = () => moneyPage.listeners.click({
    target: { closest: selector => selector === '[data-mp-notes-toggle]' ? toggle : null }
  });
  await clickToggle();
  assert.equal(notesPanel.hidden, false);
  assert.equal(toggle['aria-expanded'], 'true');
  await clickToggle();
  assert.equal(notesPanel.hidden, true);
  assert.equal(toggle['aria-expanded'], 'false');
});

test('entry forms accept positive amounts and identify the selected Debit or Credit lane', async () => {
  for (const kind of ['lent', 'borrowed', 'hold', 'savings']) {
    const w = world();
    w.source(kind, { section: 'Ravi', amount: 1000 });
    await open(w, kind);
    const form = w.api.mp.moneyEntryFormHtml(w.api.mp.moneyBoxes(kind)[0], kind, '', 'credit');
    assert.equal((form.match(/class="pp-add-row"/g) || []).length, 1, 'a single line');
    assert.ok(!form.includes('<select'), 'no subsection list: it comes from where the form was opened');
    assert.ok(/<input name="date" type="date"(?![^>]*value=)/.test(form), 'an empty date');
    assert.ok(/<input name="description"(?![^>]*value=)/.test(form), 'an empty description');
    assert.ok(/<input name="amount"(?![^>]*value=)/.test(form), 'an empty amount');
    assert.match(form, /aria-label="Credit amount"/);
    assert.match(form, /Enter a positive amount/);
  }
});

test('topic cards keep add and edit actions in the context menu', async () => {
  const w = world();
  const row = w.source('lent', { section: 'Ravi', category: 'Laptop', description: 'First', amount: 100000, month: '2026-10', day: '05' });
  w.source('lent', { section: 'Ravi', category: 'Laptop', description: 'Second', amount: 25000, month: '2026-10', day: '06' });
  await open(w, 'lent');
  const page = html(w, '#mp-boxes');
  assert.match(page, /data-mp-key="inr\|Ravi"/);
  assert.match(page, /data-mp-sub="Laptop"/);
  assert.match(page, new RegExp(`data-mp-row="${row.id}"`));
  assert.doesNotMatch(page, /data-mp-form|data-mp-add-sub|data-mp-rename-open|data-mp-delete-card/);
  assert.match(page, /data-mp-card-state="inr\|Ravi"[^>]*><i class="ti ti-lock"/);
  assert.doesNotMatch(page, /mp-card-state[^>]*>[^<]*(?:Close|Reopen)/);
  const menu = topicContext(w, { key: 'inr|Ravi', kind: 'lent', side: 'debit' });
  assert.match(menu, /data-mp-act="entry"/);
  assert.match(menu, /data-mp-act="sub"/);
  assert.match(menu, /data-mp-act="topic-state"/);
  assert.match(menu, /data-mp-act="topic-rename"/);
  assert.match(menu, /data-mp-act="topic-delete"/);
});

test('direct entries render as flat rows and adding to a subsection keeps its existing entries visible', async () => {
  const w = world();
  w.source('lent', { section: 'Compact', category: 'Direct entries', description: 'No group', place: 'cash', amount: 10000 });
  w.source('lent', { section: 'Compact', category: 'Trip', description: 'Existing trip entry', amount: 20000 });
  await open(w, 'lent');
  const initial = html(w, '#mp-boxes');
  assert.doesNotMatch(initial, /<details class="mp-flow-sub"[^>]*data-mp-sub="Direct entries"/);
  assert.match(initial, /data-topic-side="debit"[^>]*>[\s\S]*data-mp-row="[^"]+"[^>]*>[\s\S]*?No group/);
  assert.match(initial, /data-mp-row="[^"]+"[^>]*>[\s\S]*?No group[\s\S]*?cash/);

  Object.assign(w.api.mp.mpState, { form: 'inr|Compact', formKind: 'lent', formSide: 'debit', formSub: 'Trip' });
  const rendered = w.api.mp.moneyBoxHtml(box(w, 'lent', 'Compact'), 'lent');
  const tripIndex = rendered.indexOf('data-mp-sub="Trip"');
  const tripEnd = rendered.indexOf('</details>', tripIndex);
  const tripGroup = rendered.slice(tripIndex, tripEnd);
  assert.match(tripGroup, /\sopen>/);
  assert.match(tripGroup, /data-mp-add="inr\|Compact" data-mp-sub="Trip"/);
  assert.match(tripGroup, /Existing trip entry/);
});

test('closing a topic from its context menu keeps only an icon in the header', async () => {
  const w = world();
  w.source('lent', { section: 'Ready to close', amount: 10000 });
  await open(w, 'lent');
  const menu = topicContext(w, { key: 'inr|Ready to close', kind: 'lent' });
  assert.match(menu, /Close topic/);
  await topicMenuAction(w, 'topic-state', { key: 'inr|Ready to close', kind: 'lent' });
  const form = w.document.querySelector('#topic-close-form');
  form.elements.date.value = '2026-10-25';
  form.elements.treatment.value = 'keep';
  await w.api.mp.saveMoneyTopicClose(form);
  assert.equal(box(w, 'lent', 'Ready to close').closed, true);
  const rendered = html(w, '#mp-boxes');
  assert.match(rendered, /data-mp-card-state="inr\|Ready to close"[^>]*><i class="ti ti-lock-open"/);
  assert.doesNotMatch(rendered, /mp-card-state[^>]*>[^<]*(?:Close|Reopen)/);
  assert.doesNotMatch(rendered, /<span class="mp-cleared-tag">Closed<\/span>/);
});

test('Debit and Credit entries use outgoing and borrowed accounting signs', async () => {
  const w = world();
  await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Lending', date: '2026-10-01', kind: 'lent', mode: 'outgoing' });
  await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Loan received', date: '2026-10-01', kind: 'borrowed', mode: 'borrowed' });
  await open(w, 'all');
  await w.api.mp.moneyAddSubsection({ key: 'inr|Lending', kind: 'lent', side: 'debit', name: 'Shared' });
  await w.api.mp.moneyAddSubsection({ key: 'inr|Lending', kind: 'lent', side: 'credit', name: 'Shared' });
  await w.api.mp.moneyAddEntry({ key: 'inr|Lending', kind: 'lent', side: 'debit', choice: 'Shared', date: '2026-10-02', description: 'Sent', amount: 2000 });
  await w.api.mp.moneyAddEntry({ key: 'inr|Lending', kind: 'lent', side: 'credit', choice: 'Shared', date: '2026-10-03', description: 'Returned', amount: 1000 });
  await w.api.mp.moneyAddEntry({ key: 'inr|Loan received', kind: 'borrowed', side: 'credit', date: '2026-10-02', description: 'Borrowed', amount: 4000 });
  await w.api.mp.moneyAddEntry({ key: 'inr|Loan received', kind: 'borrowed', side: 'debit', date: '2026-10-03', description: 'Repaid', amount: 2500 });
  const lending = box(w, 'lent', 'Lending');
  const loan = box(w, 'borrowed', 'Loan received');
  assert.deepEqual({ debit: lending.debit, credit: lending.credit, balance: lending.balance }, {
    debit: 2000, credit: 1000, balance: 1000
  });
  assert.deepEqual({ debit: loan.debit, credit: loan.credit, balance: loan.balance }, {
    debit: 2500, credit: 4000, balance: 1500
  });
  assert.equal(lending.sideSubs.debit.has('Shared'), true);
  assert.equal(lending.sideSubs.credit.has('Shared'), true);
});

test('topic entries and subsections can be copied, cut, and pasted between Debit and Credit lanes', async () => {
  const w = world();
  const entry = w.source('lent', { section: 'Origin', description: 'Bus ticket', amount: 12000 });
  w.transactions.push({
    id: 'entry-note', parentId: entry.id, property: entry.property, date: entry.date, section: entry.section,
    category: entry.category, description: 'Return leg', place: '', amount: 3000, type: 'net'
  });
  w.source('lent', { section: 'Destination', description: 'Seed', amount: 5000 });
  await open(w, 'all');
  w.api.mp.setupMoneyPage();

  assert.match(topicContext(w, { key: 'inr|Origin', kind: 'lent', side: 'debit', sub: 'Direct entries', id: entry.id }), /Copy entry/);
  await topicMenuAction(w, 'copy', { key: 'inr|Origin', kind: 'lent', side: 'debit', sub: 'Direct entries', id: entry.id });
  assert.match(topicContext(w, { key: 'inr|Destination', kind: 'lent', side: 'credit' }), /Paste entry here/);
  await topicMenuAction(w, 'paste', { key: 'inr|Destination', kind: 'lent', side: 'credit' });
  const copied = w.transactions.find(row => row.description === 'Bus ticket' && row.section === 'Destination');
  assert.ok(copied);
  assert.notEqual(copied.id, entry.id);
  assert.equal(copied.moneySide, 'credit');
  assert.equal(copied.amount, -12000);
  assert.equal(w.transactions.find(row => row.parentId === copied.id).amount, -3000);
  assert.equal(box(w, 'lent', 'Destination').credit, 3000);

  const first = w.source('lent', { section: 'Origin', category: 'Holiday', description: 'Deposit one', amount: 20000, month: '2026-08' });
  const second = w.source('lent', { section: 'Origin', category: 'Holiday', description: 'Deposit two', amount: 10000, month: '2026-10' });
  w.api.mp.renderMoneyPage();
  assert.match(topicContext(w, { key: 'inr|Origin', kind: 'lent', side: 'debit', sub: 'Holiday' }), /Cut subsection/);
  await topicMenuAction(w, 'cut', { key: 'inr|Origin', kind: 'lent', side: 'debit', sub: 'Holiday' });
  await topicMenuAction(w, 'paste', { key: 'inr|Destination', kind: 'lent', side: 'credit' });
  assert.equal(w.transactions.find(row => row.id === first.id).section, 'Destination');
  assert.equal(w.transactions.find(row => row.id === second.id).section, 'Destination');
  assert.equal(box(w, 'lent', 'Destination').credit, 33000);
  assert.equal(box(w, 'lent', 'Origin').rows.some(row => row.item.category === 'Holiday'), false);
});

test('Enter moves to the next field and saves from the last', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', amount: 1000 });
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const focused = [];
  const fields = ['date', 'description', 'amount'].map(name => ({ name, hidden: false, focus() { focused.push(name); } }));
  const form = { querySelectorAll: () => fields };
  const press = target => { let prevented = false; page.listeners.keydown({ key: 'Enter', target: { tagName: 'INPUT', closest: () => form, ...target }, preventDefault() { prevented = true; } }); return prevented; };
  assert.equal(press(fields[0]) , false, 'target must be one of the fields');
  const key = field => { let prevented = false; const target = field; target.tagName = 'INPUT'; target.closest = () => form; page.listeners.keydown({ key: 'Enter', target, preventDefault() { prevented = true; } }); return prevented; };
  assert.equal(key(fields[0]), true);
  assert.equal(key(fields[1]), true);
  assert.deepEqual(focused, ['description', 'amount']);
  assert.equal(key(fields[2]), false, 'the last field is left to the form: Enter saves');
  assert.deepEqual(focused, ['description', 'amount'], 'and focus does not move on');
});

test('an empty date is asked for, not guessed', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', amount: 1000 });
  await open(w, 'lent');
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '', description: 'x', amount: 100 })).error, /Pick the date/);
  assert.match((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'X', date: '' })).error, /Pick the date/);
});

test('renaming a box renames the section in every month, with its entries, unless the name is taken', async () => {
  const w = world();
  w.source('borrowed', { section: 'Ravi', description: 'Aug', amount: 1000, month: '2026-08' });
  w.source('borrowed', { section: 'Ravi', description: 'Oct', amount: 1000, month: '2026-10' });
  w.source('borrowed', { section: 'Asha', description: 'Other', amount: 1000, month: '2026-10' });
  await open(w, 'borrowed');
  let r = await w.api.mp.moneyRename({ key: 'inr|Ravi', to: 'Asha' });
  assert.match(r.error, /already exists/);
  assert.ok(w.sections('2026-08').find(item => item.name === 'Ravi'), 'nothing changed');
  r = await w.api.mp.moneyRename({ key: 'inr|Ravi', to: 'Ravi Kumar' });
  assert.equal(r.error, undefined, r.error);
  assert.ok(w.sections('2026-08').find(item => item.name === 'Ravi Kumar'));
  assert.ok(w.sections('2026-10').find(item => item.name === 'Ravi Kumar'));
  assert.deepEqual(w.transactions.filter(row => row.section === 'Ravi Kumar').map(row => row.description).sort(), ['Aug', 'Oct']);
  assert.equal(w.transactions.filter(row => row.section === 'Ravi').length, 0);
  assert.equal(box(w, 'borrowed', 'Ravi Kumar').rows.length, 2);
  assert.equal(box(w, 'borrowed', 'Asha').rows.length, 1, 'the other box is untouched');
  assert.match((await w.api.mp.moneyRename({ key: 'inr|Asha', to: '  ' })).error, /name/i);
});

test('opening a Money entry shows its topic in the all-topics view', async () => {
  const w = world();
  const a = w.source('borrowed', { section: 'Old loan', description: 'Took', amount: 50000 });
  const b = w.source('borrowed', { section: 'Old loan', description: 'Repaid', amount: -50000, day: '20' });
  w.sections('2026-10').push({ name: 'Expenses', type: 'expense', subsections: ['Bills'], roles: {} });
  w.transactions.push({ id: 'plain', property: 'inr', date: '2026-10-05', section: 'Expenses', category: 'Bills', description: 'Bill', amount: 100, type: 'expense' });
  assert.deepEqual({ ...w.api.mp.moneyPageTarget(a.id) }, { kind: 'borrowed', key: 'inr|Old loan' });
  assert.deepEqual({ ...w.api.mp.moneyPageTarget(b.id) }, { kind: 'borrowed', key: 'inr|Old loan' });
  assert.equal(w.api.mp.moneyPageTarget('plain'), null);
  w.api.mp.mpState.kind = 'lent';
  await w.api.mp.openMoneyPageForEntry(b.id);
  assert.equal(w.api.mp.mpState.kind, 'all');
  assert.ok(html(w, '#mp-boxes').includes('Old loan'));
  assert.match(html(w, '#mp-boxes'), /data-mp-card-key="borrowed\|inr\|Old loan" open>/, 'the focused topic opens to reveal the selected entry');
  w.toasts.length = 0;
  await w.api.mp.openMoneyPageForEntry('plain');
  assert.ok(w.toasts.some(text => /not part of/.test(text)));
});

test('Money topic page shows all accounting types without month tabs', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', description: 'Lent', amount: 80000 });
  w.source('borrowed', { section: 'Asha', description: 'Borrowed', amount: 50000 });
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  assert.match(html(w, '#mp-boxes'), /Ravi/);
  assert.match(html(w, '#mp-boxes'), /Asha/);
  assert.doesNotMatch(html(w, '#money-page'), /mp-kinds|month-block|month-summary/);
});

test('view-only sign-ins see the pages but cannot change anything', async () => {
  const w = world({ viewer: true });
  w.source('lent', { section: 'Ravi', amount: 100000 });
  await open(w, 'lent');
  assert.ok(!html(w, '#mp-boxes').includes('data-mp-form') && !html(w, '#mp-boxes').includes('data-mp-rename-open'), 'no buttons');
  assert.equal((await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-10-10', description: 'x', amount: 100 })).error, 'view only');
  assert.equal((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'x', date: '2026-10-10' })).error, 'view only');
  assert.equal((await w.api.mp.moneyRename({ key: 'inr|Ravi', to: 'y' })).error, 'view only');
  assert.equal((await w.api.mp.moneyEdit({ id: 'x', day: '1', description: 'x', amount: 1 })).error, 'view only');
});
