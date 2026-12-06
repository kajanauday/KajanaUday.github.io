// Run with: node --test tests/money-page.test.js
// The Lending / Borrowing / On hold / Savings pages: one box per section (a person, a scheme: named by you) joined across months, subsections and
// entries inside paired money-out / money-in lanes, and everything done from the page (new sections, entries, changes, renames, repayments),
// written to the month's own section so the month card and the page are one set of data. The real functions from kajanauday.js run against an
// in-memory ledger (tests/helpers/money-world.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/money-world.js');

// [kind, page title, icon, the cash role, the direction of the ORIGINAL ('out' = money leaves me), of the one that takes from it]
const KINDS = [['lent', 'Lending', 'arrow-up-right', 'lend', 'out', 'in'], ['borrowed', 'Borrowing', 'arrow-down-left', 'borrow', 'in', 'out'], ['hold', 'On hold', 'lock', 'hold', 'out', 'in'], ['savings', 'Savings', 'pig-money', 'save', 'out', 'in']];
const open = async (w, kind, focus = '') => { w.api.mp.mpState.kind = kind; await w.api.mp.openMoneyPage(kind, { focus }); return w; };
const html = (w, id) => w.document.querySelector(id).innerHTML;
const box = (w, kind, name = 'Ravi') => w.api.mp.moneyBoxes(kind).find(item => item.name === name);

for (const [kind, title, icon, role, firstDir, lessDir] of KINDS) {
  test(`${kind}: one box per section across months, with money out and in, and the balance`, async () => {
    const w = world();
    w.source(kind, { section: 'Ravi', description: 'First', amount: 100000, month: '2026-08', day: '10' });
    w.source(kind, { section: 'Ravi', description: 'Second', amount: -30000, month: '2026-10', day: '05' });
    w.source(kind, { section: 'Asha', description: 'Other person', amount: 50000, month: '2026-09', day: '01' });
    await open(w, kind);
    const boxes = w.api.mp.moneyBoxes(kind);
    assert.deepEqual([...boxes.map(item => item.name)].sort(), ['Asha', 'Ravi']);
    const ravi = box(w, kind);
    assert.equal(ravi.rows.length, 2, 'entries of two months in one box');
    assert.equal(ravi.balance, 70000);
    const out = firstDir === 'out' ? 100000 : 30000;
    const inn = firstDir === 'out' ? 30000 : 100000;
    assert.equal(ravi.out, out);
    assert.equal(ravi.inn, inn);
    const page = html(w, '#mp-boxes');
    assert.ok(page.includes('Ravi') && page.includes('Asha'));
    // the two directions are told apart by colour class and by sign
    const rows = [...page.matchAll(/<div class="pp-row mp-row (mp-out|mp-in)[^"]*" data-mp-row="[^"]+"[^>]*>([\s\S]*?)<\/div>/g)];
    const first = rows.find(row => row[2].includes('First'));
    const second = rows.find(row => row[2].includes('Second'));
    assert.equal(first[1], firstDir === 'out' ? 'mp-out' : 'mp-in');
    assert.equal(second[1], lessDir === 'out' ? 'mp-out' : 'mp-in');
    assert.notEqual(first[1], second[1]);
    const amountOf = row => row[2].match(/class="pp-due"><b>([^<]*)<\/b>/)?.[1];
    assert.ok(amountOf(first) && amountOf(second));
    assert.ok(!/[−+-]/.test(amountOf(first)) && !/[−+-]/.test(amountOf(second)), 'amounts carry no sign');
    assert.ok(!/is-theirs|is-mine|expense|income/.test(html(w, '#mp-boxes')), 'no red/green classes on the page');
    assert.equal(role.length > 0 && title.length > 0, true);
    const paired = w.api.mp.moneyBoxHtml(ravi, kind);
    const flowNames = {
      lent: ['Lent out', 'Returned'], borrowed: ['Borrowed', 'Repaid'],
      hold: ['On hold', 'Returned'], savings: ['Saved', 'Withdrawn']
    }[kind];
    assert.ok(paired.includes('mp-flow-pair'), 'each box has paired direction lanes');
    assert.doesNotMatch(paired, /<details class="mp-flow-sub"[^>]*data-mp-sub="Direct entries"|<strong>Direct entries<\/strong>/, 'direct entries render without a subsection wrapper');
    assert.match(paired, /data-mp-row="[^"]+"[^>]*>[\s\S]*?First/, 'direct entry rows render inside the lane');
    const laneNames = [...paired.matchAll(/<details class="mp-flow-lane mp-(?:out|in)"[^>]*>\s*<summary><i[^>]*><\/i><strong>([^<]+)<\/strong>/g)].map(match => match[1]);
    assert.deepEqual(laneNames, flowNames, 'base entries come first, with returned/repaid entries in the next horizontal section');
    assert.equal((paired.match(/<details class="mp-flow-lane /g) || []).length, 2, 'each movement group is collapsible');
    assert.equal((paired.match(/<details class="mp-flow-lane [^"]+"[^>]* open>/g) || []).length, 2, 'both groups start expanded');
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
    assert.doesNotMatch(html(w, '#mp-boxes'), /data-mp-notes-toggle/, 'entries without notes have no note symbol');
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

  test(`${kind}: a new section is made in the month, under this kind, and shows up empty`, async () => {
    const w = world();
    await open(w, kind);
    const r = await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Goa trip', date: '2026-10-03' });
    assert.equal(r.error, undefined, r.error);
    const section = w.sections('2026-10').find(item => item.name === 'Goa trip');
    assert.equal(section.kind, kind);
    assert.equal(section.type, 'net');
    assert.equal(box(w, kind, 'Goa trip').rows.length, 0);
    w.api.mp.renderMoneyPage();
    assert.ok(html(w, '#mp-boxes').includes('Goa trip'));
    assert.ok(html(w, '#mp-boxes').includes('No entries yet'));
    const again = await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Goa trip', date: '2026-10-20' });
    assert.match(again.message, /already/);
    assert.equal(w.sections('2026-10').filter(item => item.name === 'Goa trip').length, 1);
  });
}

test('Money page context actions open a kind-scoped picker preselected at section, subsection, and entry levels', async () => {
  for (const kind of ['lent', 'borrowed', 'hold', 'savings']) {
    for (const scope of ['section', 'subsection', 'entry']) {
      const w = world();
      const first = w.source(kind, { section: 'Accounts', category: 'A', description: 'First', amount: 50000 });
      const second = w.source(kind, { section: 'Accounts', category: 'B', description: 'Second', amount: 50000 });
      w.source(kind, { section: 'Elsewhere', category: 'Other', description: 'Other account', amount: 20000 });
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
      assert.match(menu, /data-mp-act="less"/, `${kind} ${scope} exposes repayment`);
      const menuId = scope === 'entry' ? ` data-id="${first.id}"` : '';
      if (scope === 'entry' && ['lent', 'borrowed'].includes(kind)) assert.match(menu, /data-mp-act="more"/);
      const act = { dataset: { mpAct: 'less', key: 'inr|Accounts', sub: scope === 'subsection' ? 'A' : '', id: scope === 'entry' ? first.id : '', kind } };
      await page.listeners.click({ target: { closest: selector => selector === '[data-mp-act]' ? act : null } });
      const picker = w.document.querySelector('#money-picker-dialog');
      assert.deepEqual({ ...JSON.parse(picker.dataset.moneyWhere), perSource: undefined }, {
        section: 'Accounts', ...(scope === 'section' ? {} : { category: 'A' }), perSource: undefined
      });
      const marked = [...w.document.querySelector('#money-picker-list').innerHTML.matchAll(/<input type="checkbox" value="([^"]+)" checked/g)].map(match => match[1]);
      assert.deepEqual(marked.sort(), (scope === 'section' ? [first.id, second.id] : [first.id]).sort());
      assert.match(w.document.querySelector('#money-picker-list').innerHTML, /data-money-how-global="less"/);
      assert.ok(menuId === '' || menu.includes(menuId), 'entry actions carry the selected entry id');
    }
  }
});

test('collapsing a Money section survives the next page render', async () => {
  const w = world();
  w.source('borrowed', { section: 'Ravi', description: 'Loan', amount: 100000 });
  await open(w, 'borrowed');
  const boxes = w.document.querySelector('#mp-boxes');
  boxes.querySelectorAll = selector => selector === '[data-mp-flow]'
    ? [
      { dataset: { mpFlow: 'borrowed|inr|Ravi|in' }, open: false },
      { dataset: { mpFlow: 'borrowed|inr|Ravi|out' }, open: true }
    ]
    : [];
  w.api.mp.renderMoneyPage();
  const rendered = boxes.innerHTML;
  const tag = key => {
    const at = rendered.indexOf(`data-mp-flow="${key}"`);
    return rendered.slice(rendered.lastIndexOf('<details', at), rendered.indexOf('>', at) + 1);
  };
  assert.doesNotMatch(tag('borrowed|inr|Ravi|in'), /\sopen>/);
  assert.match(tag('borrowed|inr|Ravi|out'), /\sopen>/);
});

test('Money subsections are month-style expandable groups for all four card types', async () => {
  for (const [kind] of KINDS) {
    const w = world();
    w.source(kind, { section: 'Kitasuna-5-Chome UR House', category: 'UR - Kitasuna5Chome', amount: 100000 });
    await open(w, kind);
    const rendered = w.api.mp.moneyBoxHtml(box(w, kind, 'Kitasuna-5-Chome UR House'), kind);
    assert.match(rendered, /<details class="mp-flow-sub"[^>]*data-mp-sub="UR - Kitasuna5Chome"[^>]* open>/, `${kind} subsection can collapse`);
    assert.match(rendered, /<summary class="mp-flow-subhead">.*?<strong>UR - Kitasuna5Chome<\/strong>/, `${kind} subsection has a clear heading`);
  }
});

test('a collapsed Money subsection stays collapsed after rerender', async () => {
  const w = world();
  w.source('hold', { section: 'Kitasuna-5-Chome UR House', category: 'UR - Kitasuna5Chome', amount: 100000 });
  await open(w, 'hold');
  const subKey = 'hold|inr|Kitasuna-5-Chome UR House|out|UR - Kitasuna5Chome';
  const boxes = w.document.querySelector('#mp-boxes');
  boxes.querySelectorAll = selector => selector === '[data-mp-subsection]'
    ? [{ dataset: { mpSubsection: subKey }, open: false }]
    : [];
  w.api.mp.renderMoneyPage();
  const rendered = boxes.innerHTML;
  const at = rendered.indexOf(`data-mp-subsection="${subKey}"`);
  const tag = rendered.slice(rendered.lastIndexOf('<details', at), rendered.indexOf('>', at) + 1);
  assert.doesNotMatch(tag, /\sopen>/);
});

test('the visible Add card action opens the new Money card form', async () => {
  const w = world();
  await open(w, 'hold');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const button = { closest: selector => selector === '[data-mp-add-card]' ? {} : null };
  await page.listeners.click({ target: button });
  assert.equal(w.api.mp.mpState.adding, true);
  assert.match(w.document.querySelector('#mp-new').innerHTML, /New on hold section/);
});

test('adding a Money card requires an explicit currency choice', async () => {
  const w = world();
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  w.api.mp.mpState.adding = true;
  w.api.mp.renderMoneyPage();
  const markup = w.document.querySelector('#mp-new').innerHTML;
  assert.match(markup, /Choose currency/);
  assert.match(markup, /value="inr">INR/);
  assert.match(markup, /value="jpy">JPY/);

  const page = w.document.querySelector('#money-page');
  const error = { textContent: '', hidden: true };
  const field = value => ({ value });
  const form = {
    elements: { kind: field('lent'), currency: field(''), name: field('Kyoto'), date: field('2026-10-10') },
    matches: selector => selector === '[data-mp-new]',
    querySelector: () => error
  };
  await page.listeners.submit({ preventDefault() {}, target: form });
  assert.equal(error.textContent, 'Choose a currency.');
  assert.equal(w.sections('2026-10', 'inr').length, 0);

  form.elements.currency.value = 'jpy';
  await page.listeners.submit({ preventDefault() {}, target: form });
  assert.ok(w.sections('2026-10', 'jpy').some(section => section.name === 'Kyoto'));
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

test('a cleared box stays in the list with an inline Cleared tag', async () => {
  const w = world();
  w.source('lent', { section: 'Done', description: 'Lent', amount: 50000, day: '01' });
  w.source('lent', { section: 'Done', description: 'Back', amount: -50000, day: '02' });
  w.source('lent', { section: 'Active', description: 'Lent', amount: 10000, day: '03' });
  await open(w, 'lent');
  const page = html(w, '#mp-boxes');
  assert.ok(page.includes('Active') && page.includes('Done'));
  assert.match(page, /Done[\s\S]*?mp-cleared-tag">Cleared/);
  assert.equal(w.api.mp.mpState.showSettled, undefined);
  // an entry added to a settled box makes it active again
  await w.api.mp.moneyAddEntry({ key: 'inr|Done', date: '2026-10-09', description: 'More', amount: 100 });
  w.api.mp.renderMoneyPage();
  assert.ok(html(w, '#mp-boxes').includes('Done'));
});

test('Money cards can be closed across months and explicitly reopened', async () => {
  for (const [kind] of KINDS) {
    const w = world();
    w.source(kind, { section: 'Account', month: '2026-08', amount: 50000 });
    w.source(kind, { section: 'Account', month: '2026-10', amount: 25000 });
    await open(w, kind);
    const key = 'inr|Account';

    const closed = w.api.mp.moneySetCardClosed({ key, kind, closed: true });
    assert.ok(closed.message);
    assert.ok(w.sections('2026-08').find(section => section.name === 'Account').closed);
    assert.ok(w.sections('2026-10').find(section => section.name === 'Account').closed);
    assert.match(html(w, '#mp-boxes'), /Account[\s\S]*?mp-cleared-tag">Closed/);
    assert.match(html(w, '#mp-boxes'), /data-mp-card-state="inr\|Account"[^>]*data-mp-kind="[^"]+" data-mp-closed="true"/);
    assert.match((await w.api.mp.moneyAddEntry({ key, kind, date: '2026-10-12', description: 'Blocked', amount: 100 })).error, /closed.*reopen/i);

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

test('the card Close/Reopen control updates the selected Money card', async () => {
  const w = world();
  w.source('lent', { section: 'Asha', month: '2026-08', amount: 50000 });
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  const button = { dataset: { mpCardState: 'inr|Asha', mpKind: 'lent', mpClosed: 'false' } };
  await w.document.querySelector('#money-page').listeners.click({
    target: { closest: selector => selector === '[data-mp-card-state]' ? button : null }
  });
  assert.ok(w.sections('2026-08').find(section => section.name === 'Asha').closed);

  button.dataset.mpClosed = 'true';
  await w.document.querySelector('#money-page').listeners.click({
    target: { closest: selector => selector === '[data-mp-card-state]' ? button : null }
  });
  assert.equal(w.sections('2026-08').find(section => section.name === 'Asha').closed, undefined);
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
  const opened = await w.api.mp.moneyAddEntry({ key: 'inr|Asha', date: '2026-10-10', description: 'Repayment', amount: -1000, kind: 'borrowed' });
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

test('written-off and kept amounts reduce the balance but are neither colour', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', description: 'Lent', amount: 100000, day: '01' });
  w.source('lent', { section: 'Ravi', description: 'Got some back', amount: -60000, day: '02' });
  const sec = w.sections('2026-08').find(item => item.name === 'Ravi');
  sec.subsections.push('Written off'); sec.roles['Written off'] = 'writeoff';
  w.transactions.push({ id: 'wo', property: 'inr', date: '2026-08-20', section: 'Ravi', category: 'Written off', description: 'Gave up', amount: 40000, type: 'net', moneyRole: 'writeoff', place: '' });
  await open(w, 'lent');
  const ravi = box(w, 'lent');
  assert.equal(ravi.balance, 0);
  assert.equal(ravi.out, 100000);
  assert.equal(ravi.inn, 60000);
  w.api.mp.renderMoneyPage();
  const page = html(w, '#mp-boxes');
  assert.ok(page.includes('Gave up') && page.includes('Written off'));
  const row = page.match(/class="pp-row mp-row ([^"]*)" data-mp-row="wo"/)[1];
  assert.ok(!/is-theirs|is-mine/.test(row), 'neither colour');
  // the subsection that counts differently cannot be used for a normal entry
  const refused = await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-08-25', description: 'x', amount: 100, choice: 'Written off' });
  assert.match(refused.error, /counts differently/);
});

test('a section cannot be made, or filled, where the month already has a different kind of section by that name', async () => {
  const w = world();
  w.sections('2026-10').push({ name: 'Ravi', type: 'expense', subsections: ['Bills'], roles: {} });
  await open(w, 'lent');
  assert.match((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Ravi', date: '2026-10-03' })).error, /different section|already has a section/);
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-10-03', description: 'x', amount: 100 })).error, /different section|already has a section/);
  assert.equal(w.transactions.length, 0, 'nothing was written');
  w.sections('2026-11').push({ name: 'Closed one', type: 'net', kind: 'lent', closed: true, subsections: [], roles: {} });
  assert.match((await w.api.mp.moneyAddEntry({ key: 'inr|Closed one', date: '2026-11-03', description: 'x', amount: 100 })).error, /closed/);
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

test('changing an entry: day, description and signed amount, and the balance follows; deleting removes it', async () => {
  const w = world();
  const a = w.source('lent', { section: 'Ravi', description: 'Lent', amount: 100000, month: '2026-10', day: '10' });
  const b = w.source('lent', { section: 'Ravi', description: 'Back', amount: -30000, month: '2026-10', day: '12' });
  await open(w, 'lent');
  let r = w.api.mp.moneyEdit({ id: b.id, day: '14', description: 'Back, corrected', amount: -45000 });
  assert.equal(r.error, undefined, r.error);
  assert.equal(b.amount, -45000, 'still taking from it');
  assert.equal(b.date, '2026-10-14');
  assert.equal(box(w, 'lent').balance, 55000);
  r = w.api.mp.moneyEdit({ id: b.id, day: '14', description: 'Actually lent more', amount: 45000 });
  assert.equal(b.amount, 45000, 'the sign typed decides the direction');
  assert.equal(box(w, 'lent').balance, 145000);
  assert.match(w.api.mp.moneyEdit({ id: a.id, day: '12', description: '', amount: 5 }).error, /description/i);
  assert.match(w.api.mp.moneyEdit({ id: a.id, day: '12', description: 'x', amount: 0 }).error, /amount/i);
  assert.match(w.api.mp.moneyEdit({ id: a.id, day: '40', description: 'x', amount: 5 }).error, /day/i);
  assert.match(w.api.mp.moneyEdit({ id: 'nope', day: '1', description: 'x', amount: 5 }).error, /found/i);
});

test('borrowed cards show entry notes and let you add and edit them', async () => {
  const w = world();
  const entry = w.source('borrowed', { section: 'Cupboards', description: 'Loan', amount: 70000, month: '2026-08' });
  const first = { id: 'note-1', parentId: entry.id, property: entry.property, date: '2026-08-11', section: entry.section, category: entry.category, description: 'Shelf', place: 'Wood', amount: 20000, type: 'net' };
  const second = { id: 'note-2', parentId: entry.id, property: entry.property, date: '2026-08-12', section: entry.section, category: entry.category, description: 'Cabinet', amount: 50000, type: 'net' };
  w.transactions.push(first, second);
  await open(w, 'borrowed');

  assert.equal(box(w, 'borrowed', 'Cupboards').balance, 70000);
  assert.match(html(w, '#mp-boxes'), /<b>Loan<\/b><button type="button" class="mp-note-toggle"/);
  assert.match(html(w, '#mp-boxes'), /<div class="mp-notes-details"[^>]* hidden>/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /Details/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /<details[^>]*>\s*<div class="pp-row-detail mp-row-detail"/);
  assert.match(html(w, '#mp-boxes'), /Shelf/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /data-mp-note-add/);
  w.api.mp.mpState.notesOpen[entry.id] = true;
  w.api.mp.renderMoneyPage();
  assert.match(html(w, '#mp-boxes'), /<div class="mp-notes-details"[^>]*data-mp-notes="[^"]+">/);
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

  assert.match(w.api.mp.moneySaveNote({
    parentId: entry.id, kind: 'borrowed', date: '2026-09-01', description: 'Wrong month', amount: 100
  }).error, /same month/i);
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

test('right-click adds notes, and double-click edits an existing note with delete available', async () => {
  const w = world();
  const entry = w.source('borrowed', { section: 'Cupboards', description: 'Loan', amount: 70000 });
  const note = { id: 'existing-note', parentId: entry.id, property: entry.property, date: entry.date, section: entry.section, category: entry.category, description: 'Existing part', amount: 70000, type: 'net' };
  w.transactions.push(note);
  await open(w, 'borrowed');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const menu = w.document.querySelector('#mp-menu');
  const row = { dataset: { mpRow: entry.id, mpSub: 'Direct entries' } };
  page.listeners.contextmenu({
    target: { closest: selector => ({
      '.mp-box': { dataset: { mpKey: 'inr|Cupboards', mpKind: 'borrowed' } },
      '.mp-row': row,
      '[data-mp-sub]': row
    })[selector] || null },
    preventDefault() {}, clientX: 40, clientY: 60
  });
  assert.match(menu.innerHTML, /Add note/);
  assert.doesNotMatch(html(w, '#mp-boxes'), /data-mp-note-add/);
  const addAction = { dataset: { mpAct: 'note-add', key: 'inr|Cupboards', sub: '', id: entry.id, kind: 'borrowed' } };
  await page.listeners.click({ target: { closest: selector => selector === '[data-mp-act]' ? addAction : null } });
  assert.match(html(w, '#mp-boxes'), new RegExp(`data-mp-note="${entry.id}"`));

  const form = {
    dataset: { mpNote: entry.id, mpKind: 'borrowed' },
    elements: {
      date: { value: '2026-08-12' }, description: { value: 'Cupboard door' },
      place: { value: 'Kitchen' }, amount: { value: '200' }
    },
    matches: selector => selector === '[data-mp-note]',
    querySelector: () => null
  };
  await page.listeners.submit({ preventDefault() {}, target: form });
  assert.equal(w.transactions.find(row => row.parentId === entry.id && row.description === 'Cupboard door').place, 'Kitchen');
  assert.equal(box(w, 'borrowed', 'Cupboards').balance, 90000);
  assert.match(html(w, '#mp-boxes'), /Cupboard door/);

  const notePanel = { hidden: false };
  const entryTarget = {
    dataset: { mpRow: entry.id },
    parentElement: { querySelector: () => ({}) },
    closest: selector => selector === '.mp-entry' ? { querySelector: () => notePanel } : null
  };
  const clickEntry = () => page.listeners.click({ target: { closest: selector => selector === '[data-mp-row]' ? entryTarget : null } });
  await clickEntry();
  assert.equal(w.api.mp.mpState.notesOpen[entry.id], false);
  await clickEntry();
  assert.equal(w.api.mp.mpState.notesOpen[entry.id], true);

  const noteRow = { dataset: { mpNoteRow: note.id, mpParent: entry.id } };
  page.listeners.dblclick({ target: { closest: selector => selector === '[data-mp-note-row]' ? noteRow : null } });
  assert.match(html(w, '#mp-boxes'), /data-mp-note-id="existing-note"/);
  assert.match(html(w, '#mp-boxes'), /data-mp-note-delete="existing-note"/);
  assert.match(html(w, '#mp-boxes'), /name="date"/);
  assert.match(html(w, '#mp-boxes'), /name="description"/);
  assert.match(html(w, '#mp-boxes'), /name="place"/);
  assert.match(html(w, '#mp-boxes'), /name="amount"/);
});

test('the entry form is one line, opens empty, and says what the sign means for the kind', async () => {
  for (const [kind, hint] of [['lent', '+ lent, − got back'], ['borrowed', '+ borrowed, − paid back'], ['hold', '+ held, − got back'], ['savings', '+ saved, − withdrawn']]) {
    const w = world();
    w.source(kind, { section: 'Ravi', amount: 1000 });
    await open(w, kind);
    const form = w.api.mp.moneyEntryFormHtml(w.api.mp.moneyBoxes(kind)[0], kind);
    assert.equal((form.match(/class="pp-add-row"/g) || []).length, 1, 'a single line');
    assert.ok(!form.includes('<select'), 'no subsection list: it comes from where the form was opened');
    assert.ok(/<input name="date" type="date"(?![^>]*value=)/.test(form), 'an empty date');
    assert.ok(/<input name="description"(?![^>]*value=)/.test(form), 'an empty description');
    assert.ok(/<input name="amount"(?![^>]*value=)/.test(form), 'an empty amount');
    assert.ok(form.includes(hint), `${kind}: ${hint}`);
  }
});

test('right-click offers Add entry, Add subsection and Add section (and Change / Delete on an entry), each doing its job', async () => {
  const w = world();
  const row = w.source('lent', { section: 'Ravi', category: 'Laptop', description: 'First', amount: 100000, month: '2026-10', day: '05' });
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const menu = w.document.querySelector('#mp-menu');
  const ev = (matchers, extra = {}) => ({ target: { closest: sel => matchers[sel] ?? null }, preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 60, ...extra });
  const field = (value = '') => ({ value, focus() {}, select() {} });
  const err = { textContent: '', hidden: true };
  // on an entry: all five
  page.listeners.contextmenu(ev({ '.mp-box': { dataset: { mpKey: 'inr|Ravi' } }, '[data-mp-sub]': { dataset: { mpSub: 'Laptop' } }, '.mp-row': { dataset: { mpRow: row.id } } }));
  assert.equal(menu.hidden, false);
  for (const text of ['Add entry to Laptop', 'Add subsection', 'Add section', 'Change this entry', 'Delete this entry']) assert.ok(menu.innerHTML.includes(text), text);
  // on the box itself: the three adds
  page.listeners.contextmenu(ev({ '.mp-box': { dataset: { mpKey: 'inr|Ravi' } } }));
  assert.ok(menu.innerHTML.includes('>Add entry<') || menu.innerHTML.includes('Add entry</span>'));
  assert.ok(!menu.innerHTML.includes('Delete this entry'));
  // on a subsection, the entry action is scoped to that subsection
  page.listeners.contextmenu(ev({ '.mp-box': { dataset: { mpKey: 'inr|Ravi', mpKind: 'lent' } }, '[data-mp-sub]': { dataset: { mpSub: 'Laptop' } } }));
  assert.ok(menu.innerHTML.includes('Add entry to Laptop'));
  // on the empty list, section creation remains available without an add button
  page.listeners.contextmenu(ev({ '#mp-boxes, #mp-empty': {} }));
  assert.equal((menu.innerHTML.match(/data-mp-act=/g) || []).length, 1);
  assert.ok(menu.innerHTML.includes('Add section'));
  // typing in a field keeps the browser's own menu
  let prevented = false;
  page.listeners.contextmenu(ev({ 'input, select, textarea, form': {} }, { preventDefault() { prevented = true; } }));
  assert.equal(prevented, false);
  // Add entry to a subsection: a one-line form in that subsection's group
  await page.listeners.click(ev({ '[data-mp-act]': { dataset: { mpAct: 'entry', key: 'inr|Ravi', sub: 'Laptop' } } }));
  assert.equal(w.api.mp.mpState.formSub, 'Laptop');
  assert.ok(html(w, '#mp-boxes').includes('data-mp-sub="Laptop"') && html(w, '#mp-boxes').includes('(in Laptop)'));
  const addForm = { elements: { date: field('2026-10-09'), description: field('Second'), amount: field('-200') }, dataset: { mpAdd: 'inr|Ravi', mpSub: 'Laptop' }, matches: sel => sel === '[data-mp-add]', querySelector: () => err };
  await page.listeners.submit({ preventDefault() {}, target: addForm });
  const added = w.transactions.find(item => item.description === 'Second');
  assert.equal(added.category, 'Laptop');
  assert.equal(added.amount, -20000);
  // Add subsection: its form, then the subsection exists (even with no entries)
  await page.listeners.click(ev({ '[data-mp-act]': { dataset: { mpAct: 'sub', key: 'inr|Ravi', sub: '' } } }));
  assert.equal(w.api.mp.mpState.subFor, 'inr|Ravi');
  assert.ok(html(w, '#mp-boxes').includes('data-mp-newsub'));
  const subForm = { elements: { name: field('Phone') }, dataset: { mpNewsub: 'inr|Ravi' }, matches: sel => sel === '[data-mp-newsub]', querySelector: () => err };
  await page.listeners.submit({ preventDefault() {}, target: subForm });
  assert.ok([...w.sections('2026-10').find(item => item.name === 'Ravi').subsections].includes('Phone'));
  assert.equal(w.sections('2026-10').find(item => item.name === 'Ravi').roles.Phone, 'lend');
  assert.ok(html(w, '#mp-boxes').includes('data-mp-sub="Phone"'), 'an empty subsection still shows');
  const dup = await w.api.mp.moneyAddSubsection({ key: 'inr|Ravi', name: 'Phone' });
  assert.match(dup.error, /already/);
  assert.match((await w.api.mp.moneyAddSubsection({ key: 'inr|Ravi', name: '  ' })).error, /name/i);
  assert.match((await w.api.mp.moneyAddSubsection({ key: 'inr|Nobody', name: 'x' })).error, /found/);
  // Add section: the new-section form
  await page.listeners.click(ev({ '[data-mp-act]': { dataset: { mpAct: 'section', key: 'inr|Ravi', sub: '' } } }));
  assert.equal(w.api.mp.mpState.adding, true);
  // Change / Delete on an entry
  await page.listeners.click(ev({ '[data-mp-act]': { dataset: { mpAct: 'edit', key: 'inr|Ravi', sub: '', id: row.id } } }));
  assert.equal(w.api.mp.mpState.editing, row.id);
  await page.listeners.click(ev({ '[data-mp-act]': { dataset: { mpAct: 'delete', key: 'inr|Ravi', sub: '', id: row.id } } }));
  assert.ok(!w.transactions.some(item => item.id === row.id));
  assert.equal(menu.hidden, true, 'the menu closes after a choice');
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

test('clicking any entry of the month opens the right page at its box, including cleared ones', async () => {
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
  assert.equal(w.api.mp.mpState.kind, 'borrowed');
  assert.equal(w.api.mp.mpState.showSettled, undefined);
  assert.ok(html(w, '#mp-boxes').includes('Old loan'));
  w.toasts.length = 0;
  await w.api.mp.openMoneyPageForEntry('plain');
  assert.ok(w.toasts.some(text => /not part of/.test(text)));
});

test('the page\'s context menu and forms: tabs, new section, entry form, signed amount, save, rename, inline cleared status, cancel', async () => {
  const w = world();
  w.source('lent', { section: 'Ravi', description: 'Lent', amount: 80000 });
  await open(w, 'lent');
  w.api.mp.setupMoneyPage();
  const page = w.document.querySelector('#money-page');
  const ev = matchers => ({ target: { closest: sel => matchers[sel] ?? null, matches: () => false }, preventDefault() {}, stopPropagation() {} });
  const field = (value = '') => ({ value, checked: false, focus() {}, select() {} });
  const err = { textContent: '', hidden: true };
  const formOf = (matches, dataset, elements) => ({ elements, dataset, matches: sel => sel === matches, querySelector: () => err });
  await page.listeners.click(ev({ '.mp-kinds [data-mp-kind]': { dataset: { mpKind: 'borrowed' } } }));
  assert.equal(w.api.mp.mpState.kind, 'borrowed');
  await page.listeners.click(ev({ '.mp-kinds [data-mp-kind]': { dataset: { mpKind: 'lent' } } }));
  // a new section via right-click menu, then its entry form opens
  await page.listeners.contextmenu({
    target: { closest: selector => selector === '#mp-boxes, #mp-empty' ? {} : null },
    preventDefault() {}, clientX: 20, clientY: 20
  });
  assert.ok(w.document.querySelector('#mp-menu').innerHTML.includes('Add section'));
  await page.listeners.click(ev({ '[data-mp-act]': { dataset: { mpAct: 'section', key: '', sub: '', kind: 'lent' } } }));
  assert.ok(html(w, '#mp-new').includes('data-mp-new'));
  await page.listeners.submit({ preventDefault() {}, target: formOf('[data-mp-new]', {}, { currency: field('inr'), name: field('Asha'), date: field('2026-10-03') }) });
  assert.ok(w.sections('2026-10').find(item => item.name === 'Asha'));
  assert.equal(w.api.mp.mpState.form, 'inr|Asha', 'its entry form is open');
  assert.ok(html(w, '#mp-boxes').includes('data-mp-add="inr|Asha"'));
  // an entry typed with a minus: money taken back
  const addForm = formOf('[data-mp-add]', { mpAdd: 'inr|Asha' }, { date: field('2026-10-04'), description: field('Handed over'), amount: field('-1,250'), where: field(''), newName: field('') });
  await page.listeners.submit({ preventDefault() {}, target: addForm });
  const row = w.transactions.find(item => item.description === 'Handed over');
  assert.equal(row.amount, -125000);
  assert.equal(w.api.mp.mpState.form, null, 'the form closes after saving');
  // clicking a date field opens its calendar
  let picked = 0;
  await page.listeners.click(ev({ 'input[type="date"]': { showPicker() { picked += 1; } } }));
  assert.equal(picked, 1);
  // a bad amount keeps it open and says so
  const badForm = formOf('[data-mp-add]', { mpAdd: 'inr|Asha' }, { ...addForm.elements, amount: field('abc') });
  await page.listeners.submit({ preventDefault() {}, target: badForm });
  assert.equal(err.hidden, false);
  assert.match(err.textContent, /amount/i);
  // rename
  await page.listeners.click(ev({ '[data-mp-rename-open]': { dataset: { mpRenameOpen: 'inr|Asha' } } }));
  assert.equal(w.api.mp.mpState.renaming, 'inr|Asha');
  assert.ok(html(w, '#mp-boxes').includes('data-mp-rename="inr|Asha"'));
  await page.listeners.submit({ preventDefault() {}, target: formOf('[data-mp-rename]', { mpRename: 'inr|Asha' }, { name: field('Asha K') }) });
  assert.ok(w.sections('2026-10').find(item => item.name === 'Asha K'));
  // cancel; cleared records remain in the same list
  await page.listeners.click(ev({ '[data-mp-form]': { dataset: { mpForm: 'inr|Ravi' } } }));
  assert.equal(w.api.mp.mpState.form, 'inr|Ravi');
  await page.listeners.click(ev({ '[data-mp-cancel]': {} }));
  assert.equal(w.api.mp.mpState.form, null);
  assert.equal(html(w, '#mp-boxes').includes('Cleared'), false);
  // deleting an entry through the edit form's trash
  w.api.mp.mpState.editing = row.id;
  await page.listeners.click(ev({ '[data-mp-delete]': { dataset: { mpDelete: row.id } } }));
  assert.ok(!w.transactions.some(item => item.id === row.id));
  assert.equal(w.api.mp.mpState.editing, '');
});

test('view-only sign-ins see the pages but cannot change anything', async () => {
  const w = world({ viewer: true });
  w.source('lent', { section: 'Ravi', amount: 100000 });
  await open(w, 'lent');
  assert.ok(!html(w, '#mp-boxes').includes('data-mp-form') && !html(w, '#mp-boxes').includes('data-mp-rename-open'), 'no buttons');
  assert.equal((await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-10-10', description: 'x', amount: 100 })).error, 'view only');
  assert.equal((await w.api.mp.moneyCreateSection({ property: 'inr', name: 'x', date: '2026-10-10' })).error, 'view only');
  assert.equal((await w.api.mp.moneyRename({ key: 'inr|Ravi', to: 'y' })).error, 'view only');
  assert.equal(w.api.mp.moneyEdit({ id: 'x', day: '1', description: 'x', amount: 1 }).error, 'view only');
});
