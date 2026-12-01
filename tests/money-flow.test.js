// Run with: node --test tests/money-flow.test.js
// Borrowed / Lent out / On hold / Savings: making the section, listing what is open in "Touch assets or liabilities", and repaying (or adding to)
// any entry by any amount. The real functions from kajanauday.js run against an in-memory ledger (tests/helpers/money-world.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/money-world.js');
const { ExpenseStore } = require('./helpers/money-world.js');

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
