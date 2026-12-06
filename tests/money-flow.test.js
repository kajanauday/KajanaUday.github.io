// Run with: node --test tests/money-flow.test.js
// Borrowed / Lent out / On hold / Savings: Money-pane section creation, choosing historical originals from a scoped picker, and repaying (or adding to)
// an amount. The real functions from kajanauday.js run against an in-memory ledger (tests/helpers/money-world.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/money-world.js');
const { ExpenseStore } = require('./helpers/money-world.js');

// ---------------------------------------------------------------------------------------------------------------------------------

for (const [kind, title, role] of [['borrowed', 'Borrowed', 'borrow'], ['lent', 'Lent out', 'lend'], ['hold', 'On hold', 'hold'], ['savings', 'Savings', 'save']]) {
  test(`${kind}: adding it from Money creates just the "${title}" section`, async () => {
    const w = world();
    const result = await w.api.mp.moneyCreateSection({ property: 'inr', name: title, date: '2026-10-01', kind });
    assert.ok(result.message);
    const [section] = w.sections('2026-10');
    assert.equal(section.name, title);
    assert.equal(section.kind, kind);
    assert.deepEqual([...section.subsections], []);
  });

  test(`${kind}: adding a second time in Money reuses the same section`, async () => {
    const w = world();
    await w.api.mp.moneyCreateSection({ property: 'inr', name: title, date: '2026-10-01', kind });
    await w.api.mp.moneyCreateSection({ property: 'inr', name: title, date: '2026-10-01', kind });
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

test('money sections, subsections and entries expose scoped amount actions while CRUD stays in Money', async () => {
  const w = world();
  const source = w.source('borrowed', { month: '2026-08' });
  const note = { ...source, id: 'note-on-source', parentId: source.id, description: 'Payment note' };
  w.transactions.push(note);
  const common = { mKey: '2026-08', property: 'inr' };
  const targets = [
    { ...common, kind: 'section', section: 'Borrowed', kindOf: 'borrowed', label: 'Borrowed' },
    { ...common, kind: 'subsection', section: 'Borrowed', category: 'Direct entries', kindOf: 'borrowed', label: 'Direct entries' },
    { ...common, kind: 'entry', id: source.id, label: source.description },
    { ...common, kind: 'note', id: note.id, parentId: source.id, label: note.description }
  ];

  for (const target of targets) {
    const actions = w.api.menuActions(target, { addAt() {} });
    assert.equal(actions.at(-1).label, 'Manage in Money');
    assert.equal(actions.at(-1).read, true);
    if (target.kind === 'note') {
      assert.equal(actions.length, 1, 'notes only navigate to Money');
      continue;
    }
    const manage = actions.find(action => action.label === 'Manage amount');
    assert.ok(manage, `${target.kind} can manage the balance`);
    assert.deepEqual([...manage.submenu.items.map(item => item.label)], [
      'Add more to this borrowing', 'Repay borrowing', 'Create new borrowing entry'
    ]);
  }
  assert.equal(w.api.moneyKindForLedgerForm({ dataset: { entryId: source.id } }), 'borrowed');
  const subsectionMenu = w.api.menuActions(targets[1], { addAt() {} });
  await subsectionMenu[0].submenu.items[2].run();
  assert.equal(w.api.mp.mpState.form, 'inr|Borrowed');
  assert.equal(w.api.mp.mpState.formSub, '');
});

test('creating a new item from a month target opens its Money box and subsection form', async () => {
  const w = world();
  w.source('hold', { section: 'Cash deposit', category: 'Rental', month: '2026-08' });
  await w.api.mp.openMoneyPage('hold', {
    focus: 'inr|Cash deposit',
    add: { category: 'Rental' }
  });
  assert.equal(w.api.mp.mpState.form, 'inr|Cash deposit');
  assert.equal(w.api.mp.mpState.formSub, 'Rental');
  const rendered = w.api.mp.moneyBoxHtml(w.api.mp.moneyBoxes('hold')[0], 'hold');
  assert.match(rendered, /data-mp-add="inr\|Cash deposit" data-mp-sub="Rental"/);
});

test('a hold refund is also posted as month income, and both movements stay in one Money box', async () => {
  const w = world();
  await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Cash deposit', date: '2026-08-01', kind: 'hold' });
  const added = await w.api.mp.moneyAddEntry({
    key: 'inr|Cash deposit', date: '2026-08-03', description: 'Security deposit', amount: 100000, kind: 'hold'
  });
  assert.ok(added.message);
  const source = w.transactions.find(row => row.description === 'Security deposit');
  const result = await w.touch({ kind: 'hold', ids: [source.id], amount: 400, month: '2026-10', paymentMode: 'partial' });
  assert.ok(result.opened, w.toasts.join(' | '));
  const income = w.transactions.find(row => row.type === 'income' && row.moneyFlowKey);
  assert.ok(income, 'refund appears in the month Income module');
  assert.equal(income.amount, 40000);
  assert.equal(income.date, '2026-10-20');
  const box = w.api.mp.moneyBoxes('hold').find(item => item.name === 'Cash deposit');
  assert.equal(box.rows.length, 2, 'the held amount and return share one box/table');
  assert.equal(box.out, 100000);
  assert.equal(box.inn, 40000);
  assert.equal(box.balance, 60000);
  const table = w.api.mp.moneyBoxHtml(box, 'hold');
  assert.equal((table.match(/class="pp-list"/g) || []).length, 1, 'one combined table');
  assert.ok(table.includes('Security deposit') && table.includes('Got back'));
});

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

for (const [kind, role, otherKind] of [
  ['borrowed', 'borrow', 'lent'], ['lent', 'lend', 'borrowed'], ['hold', 'hold', 'savings'], ['savings', 'save', 'hold']
]) {
  test(`${kind}: contextual actions are kind-scoped and write linked changes in the clicked subsection`, async () => {
    const w = world();
    const source = w.source(kind, { section: 'Original', amount: 100000, day: '10' });
    w.source(otherKind, { section: 'Other kind', amount: 50000, day: '11' });
    w.source(kind, { section: 'Later', amount: 20000, month: '2026-10', day: '25' });
    const result = await w.touch({
      kind, ids: [source.id], amount: 250, month: '2026-10', date: '2026-10-20',
      where: { section: 'October activity', category: 'Repayments' }, targetDate: '2026-10-20'
    });
    assert.ok(result.opened);
    const original = w.transactions.find(row => row.id === source.id);
    const repayment = w.transactions.find(row => row.moneyId === original.moneyId && row.id !== source.id);
    assert.equal(repayment.section, 'October activity');
    assert.equal(repayment.category, 'Repayments');
    assert.equal(repayment.amount, -25000);
    assert.equal(repayment.moneyRole, role);
    assert.deepEqual({ ...repayment.moneyRef }, {
      date: source.date, description: source.description, section: source.section, category: source.category
    });
    const list = w.document.querySelector('#money-picker-list').innerHTML;
    assert.ok(!list.includes('Other kind'), 'another money type is filtered out');
    assert.ok(!list.includes('Later'), 'entries after the clicked date are filtered out');
  });
}

test('creating a new source from a subsection preserves its original role without changing that subsection default', () => {
  const w = world();
  const section = {
    name: 'Borrowed', type: 'net', kind: 'borrowed', subsections: ['Interest'],
    roles: { Interest: 'charged' }, calc: ExpenseStore.defaultCalc('borrowed')
  };
  w.sections('2026-10').push(section);
  const field = value => ({ value, toggleAttribute() {} });
  w.api.saveEntryDraft({
    dataset: { month: '2026-10', property: 'inr', section: 'Borrowed', type: 'net', category: 'Interest', moneyRole: 'borrow' },
    elements: {
      date: field('2026-10-15'), description: field('New principal'), place: field(''), amount: field('100')
    }
  });
  const entry = w.transactions.find(row => row.description === 'New principal');
  assert.equal(entry.moneyRole, 'borrow');
  assert.equal(section.roles.Interest, 'charged');
});

test('adding more can reopen a cleared original and its automatically cleared destination section', async () => {
  const w = world();
  const source = w.source('borrowed', { section: 'Borrowed', amount: 100000, day: '10' });
  await w.touch({ kind: 'borrowed', ids: [source.id], amount: 1000, month: '2026-09', date: '2026-09-20' });
  assert.equal(w.balance(source, 'borrowed'), 0);
  const destination = w.sections('2026-10');
  destination.push({
    name: 'Borrowed', type: 'net', kind: 'borrowed', closed: true, autoClosed: true,
    closedOn: '2026-09-20', subsections: ['Direct entries'], roles: { 'Direct entries': 'borrow' },
    calc: ExpenseStore.defaultCalc('borrowed')
  });
  const result = await w.touch({
    kind: 'borrowed', ids: [source.id], how: 'more', amount: 50, month: '2026-10', date: '2026-10-20',
    where: { section: 'Borrowed', category: 'Direct entries' }
  });
  assert.ok(result.opened);
  assert.equal(w.balance(source, 'borrowed'), 5000);
  assert.equal(destination[0].closed, undefined);
  assert.equal(destination[0].autoClosed, undefined);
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

test('a closed lent or held remainder clears the balance and is recorded as an expense', async () => {
  for (const kind of ['lent', 'hold']) {
    const w = world();
    const a = w.source(kind, { amount: 100000 });
    await w.touch({ kind, ids: [a.id], amount: 700, remainderTreatment: 'current' });
    assert.equal(w.balance(a, kind), 0);
    const closed = w.transactions.find(row => row.moneyId === a.moneyId && row.amount === -30000);
    assert.ok(closed, `${kind}: the outstanding balance is closed`);
    const expense = w.transactions.find(row => row.type === 'expense');
    assert.equal(expense.amount, 30000);
    assert.equal(expense.category, 'Closed remainder');
  }
});

test('a forgiven borrowing remainder closes the liability and counts as income', async () => {
  const w = world();
  const a = w.source('borrowed', { amount: 100000 });
  await w.touch({ kind: 'borrowed', ids: [a.id], amount: 700, remainderTreatment: 'current' });
  assert.equal(w.balance(a, 'borrowed'), 0);
  const income = w.transactions.find(row => row.type === 'income');
  assert.equal(income.amount, 30000);
  assert.equal(income.category, 'Closed remainder');
});

test('a lost savings remainder closes the pot and is counted against income', async () => {
  const w = world();
  const a = w.source('savings', { amount: 100000 });
  await w.touch({ kind: 'savings', ids: [a.id], amount: 300, remainderTreatment: 'current' });
  assert.equal(w.balance(a, 'savings'), 0);
  const out = w.transactions.find(row => row.amount === -70000 && row.type === 'net');
  assert.equal(out.moneyRole, 'save');
  const lost = w.transactions.find(row => row.type === 'income');
  assert.equal(lost.amount, -70000);
  assert.equal(lost.category, 'Closed remainder');
});

test('closing in the original month attributes the expense there without closing the balance before payment', async () => {
  const w = world();
  const a = w.source('lent', { amount: 100000, month: '2026-08' });
  await w.touch({ kind: 'lent', ids: [a.id], amount: 700, date: '2026-10-20', month: '2026-10', remainderTreatment: 'origin' });
  assert.equal(w.balance(a, 'lent', '2026-09-30'), 100000);
  assert.equal(w.balance(a, 'lent', '2026-10-20'), 0);
  const expense = w.transactions.find(row => row.type === 'expense');
  assert.equal(expense.date, '2026-08-10');
  assert.equal(expense.amount, 30000);
});

test('a multi-entry partial close allocates repayments and each remainder against its own source', async () => {
  const w = world();
  const a = w.source('lent', { description: 'First', amount: 100000, day: '01' });
  const b = w.source('lent', { description: 'Second', amount: 50000, day: '02' });
  await w.touch({ kind: 'lent', ids: [a.id, b.id], amount: 1200, remainderTreatment: 'current' });
  assert.equal(w.balance(a, 'lent'), 0);
  assert.equal(w.balance(b, 'lent'), 0);
  const closingRows = w.transactions.filter(row => row.moneyId && row.amount === -30000);
  assert.equal(closingRows.length, 1);
  assert.equal(closingRows[0].moneyId, b.moneyId);
  const expense = w.transactions.find(row => row.type === 'expense');
  assert.equal(expense.amount, 30000);
});

test('full payment uses the selected sources’ entire open balance', async () => {
  const w = world();
  const a = w.source('borrowed', { amount: 100000 });
  const b = w.source('borrowed', { amount: 50000, day: '11' });
  const result = await w.touch({ kind: 'borrowed', ids: [a.id, b.id], amount: 0, paymentMode: 'full' });
  assert.deepEqual(result.initialDialogState, { paymentMode: 'full', amountDisabled: true, remainderHidden: true });
  assert.equal(w.balance(a, 'borrowed'), 0);
  assert.equal(w.balance(b, 'borrowed'), 0);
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
  const result = await w.api.mp.moneyCreateSection({ property: 'inr', name: 'Borrowed', date: '2026-10-01', kind: 'borrowed' });
  assert.equal(result.error, 'view only');
  assert.equal(w.sections('2026-10').length, 0);
  assert.ok(w.toasts.includes('view only'));
});
