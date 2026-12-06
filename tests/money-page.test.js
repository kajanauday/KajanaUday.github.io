// Run with: node --test tests/money-page.test.js
// The Lending / Borrowing / On hold / Savings pages: one box per section (a person, a scheme: named by you) joined across months, subsections and
// entries inside it, money out and money in in two colours, and everything done from the page (new sections, entries, changes, renames), each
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
    const rows = [...page.matchAll(/class="pp-row mp-row (mp-out|mp-in)[^"]*" data-mp-row="[^"]+"[^>]*>[\s\S]*?<b>([^<]*)<\/b>\s*<\/span><\/div>/g)];
    const first = rows.find(row => row[0].includes('First'));
    const second = rows.find(row => row[0].includes('Second'));
    assert.equal(first[1], firstDir === 'out' ? 'mp-out' : 'mp-in');
    assert.equal(second[1], lessDir === 'out' ? 'mp-out' : 'mp-in');
    assert.notEqual(first[1], second[1]);
    assert.ok(!/[−+-]/.test(first[2]) && !/[−+-]/.test(second[2]), 'amounts carry no sign');
    assert.ok(!/is-theirs|is-mine|expense|income/.test(html(w, '#mp-boxes')), 'no red/green classes on the page');
    assert.equal(role.length > 0 && title.length > 0, true);
  });

  test(`${kind}: adding an entry from a box writes it to that month's section, in the direction chosen`, async () => {
    const w = world();
    w.source(kind, { section: 'Ravi', amount: 100000, month: '2026-08', day: '10' });
    await open(w, kind);
    let r = await w.api.mp.moneyAddEntry({ key: 'inr|Ravi', date: '2026-10-12', description: 'Taken from it', amount: -25000 });
    assert.equal(r.error, undefined, r.error);
    const added = w.transactions.find(row => row.description === 'Taken from it');
    assert.equal(added.amount, -25000);
    assert.equal(added.section, 'Ravi');
    assert.equal(added.category, 'Direct entries');
    assert.equal(added.moneyRole, role);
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

test('a box with nothing open is folded under Settled, which is hidden until opened', async () => {
  const w = world();
  w.source('lent', { section: 'Done', description: 'Lent', amount: 50000, day: '01' });
  w.source('lent', { section: 'Done', description: 'Back', amount: -50000, day: '02' });
  w.source('lent', { section: 'Active', description: 'Lent', amount: 10000, day: '03' });
  await open(w, 'lent');
  assert.ok(html(w, '#mp-boxes').includes('Active'));
  assert.ok(!html(w, '#mp-boxes').includes('Done'));
  assert.equal(w.document.querySelector('#mp-settled-count').textContent, '1');
  assert.equal(w.document.querySelector('#mp-settled-boxes').hidden, true);
  assert.equal(html(w, '#mp-settled-boxes'), '');
  w.api.mp.mpState.showSettled = true;
  w.api.mp.renderMoneyPage();
  assert.ok(html(w, '#mp-settled-boxes').includes('Done'));
  // an entry added to a settled box makes it active again
  await w.api.mp.moneyAddEntry({ key: 'inr|Done', date: '2026-10-09', description: 'More', amount: 100 });
  w.api.mp.renderMoneyPage();
  assert.ok(html(w, '#mp-boxes').includes('Done'));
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
  w.api.mp.mpState.showSettled = true;
  w.api.mp.renderMoneyPage();
  const page = html(w, '#mp-settled-boxes');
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
  page.listeners.contextmenu(ev({ '#mp-boxes, #mp-empty, #mp-settled-boxes': {} }));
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

test('clicking any entry of the month opens the right page at its box, with Settled opened for a settled one', async () => {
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
  assert.equal(w.api.mp.mpState.showSettled, true);
  assert.ok(html(w, '#mp-settled-boxes').includes('Old loan'));
  w.toasts.length = 0;
  await w.api.mp.openMoneyPageForEntry('plain');
  assert.ok(w.toasts.some(text => /not part of/.test(text)));
});

test('the page\'s context menu and forms: tabs, new section, entry form, signed amount, save, rename, settled fold, cancel', async () => {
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
    target: { closest: selector => selector === '#mp-boxes, #mp-empty, #mp-settled-boxes' ? {} : null },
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
  // cancel and the settled fold
  await page.listeners.click(ev({ '[data-mp-form]': { dataset: { mpForm: 'inr|Ravi' } } }));
  assert.equal(w.api.mp.mpState.form, 'inr|Ravi');
  await page.listeners.click(ev({ '[data-mp-cancel]': {} }));
  assert.equal(w.api.mp.mpState.form, null);
  await page.listeners.click(ev({ '#mp-settled-toggle': {} }));
  assert.equal(w.api.mp.mpState.showSettled, true);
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
