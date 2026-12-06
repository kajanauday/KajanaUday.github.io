// Ledger blueprints: pure functions from (data, state, ctx) → HTML string, one per level of the hierarchy.
// The markup is lifted verbatim from the original inline templates so the CSS grid contract is unchanged:
//   .ledger-panel > .ledger-sections > details.ledger-type-section > details.ledger-cat > .ledger-entries > .ledger-entry-cell
// `ctx` carries the app's formatting helpers (fmt, esc, dayLabel, keyOf, catKey) so the blueprints have no globals.
// `state` is { expandedEntries, entryDraft, subEntryDraftParentId, ledgerDraft } — the inline-edit state the UI reflects.
(function (global) {
  const daysIn = mKey => new Date(Number(mKey.slice(0, 4)), Number(mKey.slice(5, 7)), 0).getDate();
  // Panels of a special event use the key "ev:<id>": their entries can fall in any month, so they carry a full date.
  const isEventKey = mKey => String(mKey).startsWith('ev:');
  // The year card uses "yr:<year>": it shows every month's entries, each still in (and edited within) its own month.
  const isYearKey = mKey => String(mKey).startsWith('yr:');
  // The day of an entry, typed as a day of its own month.
  const dateField = (mKey, value, { required = true, label = 'Day of month' } = {}) => {
    if (isEventKey(mKey)) return `<input name="date" type="date" value="${value || ''}" aria-label="Date"${required ? ' required' : ''}>`;
    const own = isYearKey(mKey) ? String(value).slice(0, 7) : mKey;
    const last = /^\d{4}-\d{2}$/.test(own) ? daysIn(own) : 31;
    return `<input name="day" enterkeyhint="next" type="text" pattern="[0-9]*" maxlength="2" min="0" max="${last}" data-day-input inputmode="numeric" autocomplete="off" ${value ? `value="${Number(value.slice(8, 10))}"` : 'placeholder="DD" '} aria-label="${label}"${required ? ' required' : ''}>`;
  };
  // Day 0 marks a row that stands for a group rather than a day of the month (see the level-shifting paste), so it
  // shows a dash where a date would go.
  const dateText = (mKey, date, ctx) => (isEventKey(mKey) || isYearKey(mKey) ? ctx.dayLabel(date) : (date.slice(8, 10) === '00' ? '—' : date.slice(8, 10)));
  // The notes an entry shows: in a month, those dated in it; in the year card, those dated in the year; in an event, all.
  const notesShownIn = (mKey, sub) => isEventKey(mKey) || sub.date.startsWith(isYearKey(mKey) ? mKey.slice(3) : mKey);

  // The colour of an amount: its type's, except in a balance section ('net'), where zero or more is income and less is an expense.
  const toneOf = (type, amount) => (type === 'net' ? (Number(amount) < 0 ? 'expense' : 'income') : type);
  // A part's share of a whole, in whole percent (sizes compared, so a custom section's negative amounts share too).
  const shareOf = (part, whole) => (whole ? Math.round(Math.abs(part) / Math.abs(whole) * 100) : 0);
  // In the year card, how many months a subsection (or a section) has entries in: a small grey ×N after its name.
  const MonthsUsed = count => (!count ? '' : `<small class="ledger-months-used" title="Has entries in ${count} ${count === 1 ? 'month' : 'months'} of the year">×${count}</small>`);
  const monthsOf = categories => new Set(categories.flatMap(category => (category._meta.months || []).map(item => item.month))).size;
  // A custom section's amounts show without a minus sign: red already says it is negative. Editing still shows the sign.
  const amountText = (type, amount, property, ctx) => ctx.fmt(type === 'net' ? Math.abs(Number(amount)) : amount, property);
  // Arrows typed into a settlement's own names ("ఉదయ్ --> సాయిరాం ✓", "[15-SEP ->26-OCT]") are noise on a row that
  // already reads left to right, so a settlement and its subsections are drawn without them. Only the drawing changes:
  // the stored name is still what every key, data attribute, rename field and formula variable uses — calc.vars binds a
  // subsection to its figure by name — so taking the arrows off here can never move an amount. A name that is nothing
  // but arrows keeps them, because a blank row would say less than the one it replaced.
  const ARROWS = /<-{1,2}>|<-{1,2}|-{1,2}>/g;
  const plainName = name => String(name).replace(ARROWS, ' ').replace(/\s{2,}/g, ' ').trim() || String(name);

  // The two blocks a custom section can live in. A month has exactly one of each: every settlement sits inside
  // Settlements and every pot inside Savings, instead of each one standing on its own beside Income and Expenses.
  const GROUPS = {
    settlement: {
      kind: 'settlement', title: 'Settlements', one: 'settlement',
      blurb: 'Money shared with someone: a split bill, a loan, someone putting money into you.',
      empty: 'No settlements this month.'
    },
    savings: {
      kind: 'savings', title: 'Savings', one: 'savings pot',
      blurb: 'What you set aside, take back out, and what it earns.',
      empty: 'No savings recorded this month.'
    },
    hold: {
      kind: 'hold', title: 'On hold', one: 'hold',
      blurb: 'Money paid that you expect back: a deposit or an advance. Not an expense while it is held.',
      empty: 'Nothing on hold this month.'
    },
    lent: {
      kind: 'lent', title: 'Lent out', one: 'loan given',
      blurb: 'Money you gave someone to pay back. Not an expense; interest is income, a write-off an expense.',
      empty: 'Nothing lent this month.'
    },
    borrowed: {
      kind: 'borrowed', title: 'Borrowed', one: 'loan taken',
      blurb: 'Money you received to pay back. Not income; interest paid is an expense.',
      empty: 'Nothing borrowed this month.'
    }
  };
  const groupOf = section => GROUPS[section?._meta?.kind] || GROUPS.settlement;
  // A subsection's role is not written on its row. It used to ride beside the name as a short word — "paid",
  // "my share", "settled" — and that word collided with the status a description sets: a row whose description
  // reads "=paid" then said paid twice, once for the role and once for the status, and neither said which was which.
  // The role is set and read where it is chosen: on the subsection form and in Set up. What stays on the row is the
  // status, because that is the part that changes.

  // ---- descriptions ---------------------------------------------------------------------------
  // A row that carries a description shows the smallest mark that can still be aimed at: a dot. Clicking it opens the
  // description beside the row, read-only, with a padlock to unlock it for editing. The dot takes the colour of the
  // row's status word, so a glance down a column already says what is paid and what is still due.
  const store = () => global.ExpenseStore;
  const statusOf = about => (store()?.readStatus ? store().readStatus(about) : null);
  // A line of its own that reads "=paid" → a capsule. Known words are coloured by what they mean, not how spelled.
  const StatusCapsule = (about, ctx) => {
    const status = statusOf(about);
    return status ? `<small class="ledger-status is-${status.tone}" title="Status from the description: ${ctx.esc(status.word)}">${ctx.esc(status.word)}</small>` : '';
  };
  // The dot. A span, not a button: it sits inside <summary> and inside the entry row's own button, where a nested
  // button would be invalid, so the click handler picks it out by data-about instead.
  const AboutMark = (about, scope, ctx) => {
    if (!about) return '';
    const status = statusOf(about);
    const plain = store()?.statusless ? store().statusless(about) : String(about);
    const first = plain.trim().split('\n')[0] || (status ? status.word : '');
    return `<span class="about-mark${status ? ` is-${status.tone}` : ''}" data-about="${ctx.esc(JSON.stringify(scope))}" role="img" aria-label="Has a description" title="${ctx.esc(first.length > 90 ? `${first.slice(0, 90)}…` : first)}"></span>`;
  };
  // A description's mark and its status word together, in the order a row reads: status first, then the dot.
  const AboutTags = (about, scope, ctx) => `${StatusCapsule(about, ctx)}${AboutMark(about, scope, ctx)}`;

  // Settlement status indicator for shared expenses: shows a tick (settled) or dot (pending)
  // like Teams status. Clicking opens the shared series history popup.
  // One marker per shared entry, before its description, doing the work of both the old status dot and the old pie: its colour says
  // who put the money in (gold: I did, blue: they did), its fill says how much has been paid back, and it is full once settled.
  // Clicking it opens the entry's settlement history, where each payment can be followed to its repayment.
  const SettleStatusMark = (entry, ctx) => {
    if (!entry.shared || !entry.sid) return '';
    const stats = ctx.receiverStats ? ctx.receiverStats(entry) : { due: 0, paid: 0 };
    const owed = ctx.sharedOwed && ctx.sharedOwed(entry);
    const settled = owed?.settled === true;
    const pct = settled ? 100 : stats.due ? Math.round(stats.paid / stats.due * 100) : 0;
    const mine = entry.shared.by !== 'friend';
    const state = settled ? 'Settled' : stats.paid ? 'Partly paid back' : 'Open';
    const title = `${mine ? 'I put the money' : 'They put the money'} · ${state}${stats.due ? ` · ${ctx.fmt(stats.paid, entry.property)} of ${ctx.fmt(stats.due, entry.property)}` : ''} — click for the history`;
    return `<span class="link-pie is-get ${mine ? 'is-iput' : 'is-tput'}${settled ? ' is-done' : ''}" style="--p:${pct}" data-settle-status data-entry-id="${ctx.esc(entry.id)}" data-sid="${ctx.esc(entry.sid)}" role="button" tabindex="0" title="${ctx.esc(title)}" aria-label="${ctx.esc(title)}"></span>`;
  };

  // A small link on an entry the user linked to a special card; the title names the card.
  const CardMark = (entry, ctx) => {
    const name = entry.card && ctx.cardName ? ctx.cardName(entry.card) : '';
    return name ? `<span class="card-mark" title="Linked to the special card “${ctx.esc(name)}”" aria-label="Linked to the special card ${ctx.esc(name)}"><i class="ti ti-link" aria-hidden="true"></i></span>` : '';
  };
  // The groups an entry, subsection or section is in: one small coloured mark each (two at most, then a count). Clicking one opens
  // the group. Drawn by the page, which knows the groups; blank where there is none.
  // A <summary> is already a button (it opens and closes its block), and Chrome flags any other button, link or tabbable element inside it:
  // keyboard and screen-reader users cannot reach them reliably. The marks drawn in a heading (the share ring, repayment pie, group marks and
  // linked-month chips) are therefore drawn as plain elements there, with no role or tab stop; clicking them still works (the page listens
  // for their data attributes), and the same things are one step away in the block itself.
  const plainInSummaries = html => html.replace(/<summary[\s\S]*?<\/summary>/g, summary => summary
    .replace(/ role="button"/g, ' role="img"')
    .replace(/ tabindex="0"/g, '')
    .replace(/<button type="button" class="link-chip"([^>]*)>([\s\S]*?)<\/button>/g, '<span class="link-chip"$1>$2</span>'));

  const GroupMark = (ids, ctx) => (ctx.groupMarks && ids?.length ? ctx.groupMarks(ids) : '');
  // After the description: → I paid (they owe me their part), ← they paid (I owe my part).
  const SettleDirMark = (entry, ctx) => {
    if (!entry.shared || !entry.sid) return '';
    const paidByMe = entry.shared.by !== 'friend';
    const title = paidByMe ? `I paid · ${entry.shared.with} owes me their part` : `${entry.shared.with} paid · I owe my part`;
    return `<span class="settle-dir ${paidByMe ? 'is-out' : 'is-in'}" title="${ctx.esc(title)}" aria-label="${ctx.esc(title)}">${paidByMe ? '→' : '←'}</span>`;
  };

  // What settlements paid on a group of entries (a subsection, a block): per transaction, the amount that came from these
  // entries. Read-only, small and grey, between the name and the total.
  const paidLine = (row, property, ctx) => `<span class="paid-line"><b>${ctx.exact(row.amount, property)}</b> settled in <em>“${ctx.esc(row.name)}”</em>${row.date ? ` · ${ctx.esc(row.date)}` : ''}</span>`;
  const PaidNote = (entries, property, ctx) => {
    if (!ctx.sharedPaid) return '';
    const byId = new Map();
    (entries || []).forEach(entry => ctx.sharedPaid(entry).forEach(paid => {
      const row = byId.get(paid.id) || { name: paid.name, amount: 0, date: paid.date };
      row.amount += paid.amount;
      byId.set(paid.id, row);
    }));
    if (!byId.size) return '';
    const rows = [...byId.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return `<div class="paid-banner is-list" aria-label="Repayments, read only">${rows.map(row => paidLine(row, property, ctx)).join('')}</div>`;
  };
  // The first line of a shared entry that has been paid on: its status, then every repayment transaction. Grey, read-only.
  const PaidBanner = (entry, property, ctx) => {
    const paid = ctx.sharedPaid ? ctx.sharedPaid(entry) : [];
    if (!paid.length) return '';
    const owed = ctx.sharedOwed?.(entry);
    const total = paid.reduce((sum, row) => sum + row.amount, 0);
    const text = owed?.settled ? `Settled ${ctx.exact(total, property)}` : `Part settled ${ctx.exact(total, property)} · ${ctx.exact(owed?.owed || 0, property)} open`;
    return `<div class="paid-banner" aria-label="Settlement status, read only"><b>${text}</b>${paid.map(row => paidLine(row, property, ctx)).join('')}</div>`;
  };

  // ---- a settlement's or a pot's lifecycle ------------------------------------------------------
  // Draft → Open → Clear → Settled → Merged. Worked out from what the section holds (see ExpenseStore.sectionState),
  // so it can never disagree with its entries.
  const StateCapsule = (meta, ctx, where = null) => {
    const state = store()?.sectionState ? store().sectionState(meta) : null;
    // Borrowed money paid back beyond what was owed: the extra is a buffer, shown here as status only.
    const lent = meta?.kind === 'borrowed' && meta.bufferLent > 0 && where
      ? `<span class="ledger-state is-buffered is-lent" title="Lent out of the extra you paid back; see the Lent section.">Lent buffered: ${ctx.exact(meta.bufferLent, where.property)}</span>` : '';
    const buffered = meta?.buffered
      ? `<span class="ledger-state is-buffered" title="Paid more than was owed; manage it in the Money pane.">Buffered</span>`
      : '';
    return state ? `<span class="ledger-state is-${state.key}" title="${ctx.esc(state.title)}">${ctx.esc(state.label)}</span>${lent}${buffered}` : '';
  };

  // A settlement's heading carries one figure: what it posts to the month, green when it is income and red when it is
  // an expense. No sign — the colour has already said which way it goes, and a minus beside a red figure said the same
  // thing twice. The title and the label still name it, so the meaning does not rest on colour alone.
  // What is still outstanding used to sit beside it in grey. It is still said, where it can be read against the thing
  // it is outstanding on: on each subsection's own row (see PurposeMark), and in the settlement's own setup figures.
  const SettleTotals = (amount, property, ctx) => {
    const net = Number(amount) || 0;
    const label = net < 0 ? 'Expense' : 'Income';
    const text = ctx.fmt(Math.abs(net), property);
    return `<span class="settle-totals"><span class="settle-figure is-${net < 0 ? 'out' : 'in'}" title="${ctx.esc(label)}" aria-label="${ctx.esc(`${label}: ${text}`)}"><b>${text}</b></span></span>`;
  };

  // An amount typed as a formula shows its total, with the formula on hover. The formula rides in data-formula, not in
  // `title`: the row around it is a button with its own title, and a native tooltip inside one is unreliable, so the CSS
  // draws this one itself.
  const amountTag = (type, formula, text, ctx) =>
    `<strong class="${type}${formula ? ' has-formula' : ''}"${formula ? ` data-formula="${ctx.esc(formula)}"` : ''}>${text}</strong>`;

  // Inline forms --------------------------------------------------------------------------------
  // Save / Cancel buttons: hidden with a mouse (Enter and Esc do it), shown on touch screens, whose number pad has no Enter.
  // A Delete button, when given, shows for every pointer; it carries the data-delete-row attributes the click handler reads.
  const FormActions = (cancelAttr, deleteAttrs = '') =>
    `<span class="ledger-entry-actions">${deleteAttrs ? DeleteButton(deleteAttrs) : ''}<button type="button" class="mini-btn" ${cancelAttr} aria-label="Cancel" title="Cancel"><i class="ti ti-x" aria-hidden="true"></i><span>Cancel</span></button><button type="submit" class="mini-btn is-save" aria-label="Save" title="Save"><i class="ti ti-check" aria-hidden="true"></i><span>Save</span></button></span>`;
  const DeleteButton = attrs =>
    `<button type="button" class="mini-btn is-delete" ${attrs} aria-label="Delete" title="Delete"><i class="ti ti-trash" aria-hidden="true"></i><span>Delete</span></button>`;
  const EntryForm = ({ mKey, property, type, category, sectionName, moneyRole = '' }, ctx) =>
    `<form class="ledger-entry ledger-entry-form" data-ledger-form="entry" data-month="${mKey}" data-property="${property}" data-section="${ctx.esc(sectionName)}" data-type="${type}" data-category="${ctx.esc(category)}"${moneyRole ? ` data-money-role="${ctx.esc(moneyRole)}"` : ''} novalidate>${dateField(mKey, isEventKey(mKey) ? ctx.today() : '')}<input class="ledger-entry-desc" name="description" enterkeyhint="next" maxlength="80" placeholder="Description"  aria-label="Description" autocomplete="off" required><input class="ledger-entry-place" name="place" enterkeyhint="next" maxlength="60" placeholder="Comment"  aria-label="Comment" autocomplete="off"><input name="amount" enterkeyhint="done" type="text" inputmode="text" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="Amount or =formula"  aria-label="Amount" required>${FormActions('data-cancel-entry')}</form>`;

  const SubEntryForm = ({ mKey, parentId }, ctx) =>
    `<form class="ledger-entry ledger-entry-form" data-ledger-form="sub-entry" data-parent-id="${ctx.esc(parentId)}" novalidate>${dateField(mKey, '', { required: false })}<input class="ledger-entry-desc" name="description" enterkeyhint="next" maxlength="80" placeholder="Description"  aria-label="Description" autocomplete="off" required><input class="ledger-entry-place" name="place" enterkeyhint="next" maxlength="60" placeholder="Comment"  aria-label="Comment" autocomplete="off"><input name="amount" enterkeyhint="done" type="text" inputmode="text" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="Amount or =formula"  aria-label="Amount">${FormActions('data-cancel-sub-entry')}</form>`;

  // Double-click edit: the entry's or note's own fields, prefilled, in the same columns as the row it replaces.
  const EditEntryForm = ({ mKey, item, kind }, ctx) =>
    `<form class="ledger-entry ledger-entry-form is-edit" data-ledger-form="${kind === 'note' ? 'edit-note' : 'edit-entry'}" data-entry-id="${ctx.esc(item.id)}" novalidate>${dateField(mKey, item.date, {})}<input class="ledger-entry-desc" name="description" enterkeyhint="next" maxlength="80" value="${ctx.esc(item.description)}" placeholder="Description" aria-label="Description" autocomplete="off" required><input class="ledger-entry-place" name="place" enterkeyhint="next" maxlength="60" value="${ctx.esc(item.place || '')}" placeholder="Comment" aria-label="Comment" autocomplete="off"><input name="amount" enterkeyhint="done" type="text" inputmode="text" autocapitalize="none" autocomplete="off" spellcheck="false" value="${ctx.esc(item.formula || String(Number(item.sharedTotal ?? item.amount) / 100))}" placeholder="Amount or =formula" aria-label="Amount" required>${FormActions('data-cancel-edit', `data-delete-row="${kind === 'note' ? 'note' : 'entry'}" data-entry-id="${ctx.esc(item.id)}"`)}</form>`;

  // Inside a settlement or a pot a subsection has to say what it stands for, because that is what decides whether its
  // amounts are money that moved or only a note about the split. Everywhere else the picker is left out.
  const ROLE_CHOICES = {
    settlement: [['cost', 'Paid for the group'], ['share', 'My share'], ['settle', 'Settled up / lent / received']],
    savings: [['save', 'Put in or taken out'], ['return', 'Interest or gain']],
    hold: [['hold', 'Paid in or had back'], ['kept', 'Kept by them (an expense)']],
    lent: [['lend', 'Given or repaid'], ['earned', 'Interest earned'], ['writeoff', 'Written off (an expense)']],
    borrowed: [['borrow', 'Received or repaid'], ['charged', 'Interest paid']]
  };
  const RoleField = (kind, selected, ctx) => (!ROLE_CHOICES[kind] ? '' :
    `<select class="role-select" name="role" aria-label="What this subsection stands for" title="What this subsection stands for">${ROLE_CHOICES[kind].map(([value, label]) => `<option value="${value}"${value === selected ? ' selected' : ''}>${ctx.esc(label)}</option>`).join('')}</select>`);
  const SubsectionForm = ({ sectionName, kind = null, role = null }, ctx) =>
    `<form class="ledger-form sub-form${kind ? ' has-role' : ''}" data-ledger-form="subsection" novalidate><input name="name" placeholder="New subsection in ${ctx.esc(sectionName)}" maxlength="40" aria-label="New subsection name" autocomplete="off">${RoleField(kind, role, ctx)}<button type="submit" class="mini-btn is-save" aria-label="Add subsection" title="Add (Enter)"><i class="ti ti-check" aria-hidden="true"></i></button><button type="button" class="mini-btn" data-cancel-draft aria-label="Cancel" title="Cancel (Esc)"><i class="ti ti-x" aria-hidden="true"></i></button><p class="ledger-form-hint" aria-live="polite"></p></form>`;

  // A new balance section beside Income and Expenses: just its name. Its entries may be negative.
  // Whether a custom section's result goes to the month's income and expenses (see ExpenseStore.sectionCalc): asked when it
  // is made, and in Month settings and Section setup later. The equations are written in Section setup.
  const SIDE_MODES = [['count', 'Show and add to total'], ['show', 'Show only'], ['off', "Don't show"]];
  const SideModeField = (type, mode, ctx) =>
    `<label><span>${type === 'income' ? 'Income' : 'Expenses'}</span><select name="${type}" data-side-mode="${type}" aria-label="${type === 'income' ? 'Income' : 'Expenses'}: show and count">${SIDE_MODES.map(([value, label]) => `<option value="${value}"${mode === value ? ' selected' : ''}>${ctx.esc(label)}</option>`).join('')}</select></label>`;
  const SectionRuleFields = (rule = { expense: { mode: 'count' }, income: { mode: 'off' } }, ctx) =>
    `<div class="section-rule">${SideModeField('expense', rule.expense.mode, ctx)}${SideModeField('income', rule.income.mode, ctx)}</div>`;
  // A new settlement or pot inside its block. A settlement counts its signed net movement; a pot counts only its gain.
  const SectionForm = ({ kind = 'settlement' }, ctx) => {
    const group = GROUPS[kind] || GROUPS.settlement;
    return `<form class="ledger-form sub-form section-form" data-ledger-form="section" data-kind="${group.kind}" novalidate><input name="name" placeholder="New ${ctx.esc(group.one)} (amounts may be negative)" maxlength="40" aria-label="New ${ctx.esc(group.one)} name" autocomplete="off"><input type="hidden" name="kind" value="${group.kind}"><button type="submit" class="mini-btn is-save" aria-label="Add ${ctx.esc(group.one)}" title="Add (Enter)"><i class="ti ti-check" aria-hidden="true"></i></button><button type="button" class="mini-btn" data-cancel-draft aria-label="Cancel" title="Cancel (Esc)"><i class="ti ti-x" aria-hidden="true"></i></button><p class="ledger-form-hint" aria-live="polite">${ctx.esc(group.blurb)}</p></form>`;
  };

  // Child order ---------------------------------------------------------------------------------
  // A subsection has two sort buttons, Day and Amount; exactly one is active. Clicking the active one flips its
  // direction, clicking the other switches to it. The mode is null for the default (day, newest first: entries as
  // before, notes as entered), else 'date-asc' | 'amount-desc' | 'amount-asc'.
  const SORT_LABELS = { 'date-desc': 'day, newest first', 'date-asc': 'day, oldest first', 'amount-desc': 'amount, largest first', 'amount-asc': 'amount, smallest first' };
  // Day 0 is no date: those rows come first, above the dated ones, whatever the order.
  const isUndated = row => String(row.date).slice(8, 10) === '00';
  const undatedFirst = compare => (a, b) => (isUndated(b) - isUndated(a)) || compare(a, b);
  const byDateDesc = (a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id);
  const byEntries = Object.fromEntries(Object.entries({
    'date-asc': (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    'amount-desc': (a, b) => b._meta.total - a._meta.total || b.date.localeCompare(a.date),
    'amount-asc': (a, b) => a._meta.total - b._meta.total || b.date.localeCompare(a.date)
  }).map(([key, compare]) => [key, undatedFirst(compare)]));
  const byNotes = Object.fromEntries(Object.entries({
    'date-asc': (a, b) => a.date.localeCompare(b.date),
    'amount-desc': (a, b) => b.amount - a.amount,
    'amount-asc': (a, b) => a.amount - b.amount
  }).map(([key, compare]) => [key, undatedFirst(compare)]));
  // The sort buttons are gone from the heading (they cluttered the table). Sorting is on the subsection's menu and by swiping
  // across its heading; only a faint note shows while a subsection is ordered other than newest-first.
  const SortHint = (mode, ctx) => {
    const [field, dir] = String(mode).split('-');
    return `<small class="sort-hint" title="${ctx.esc(SORT_LABELS[mode] || mode)}">${field === 'amount' ? 'amount' : 'day'} ${dir === 'asc' ? '↑' : '↓'}</small>`;
  };
  const SortButtons = (key, mode, name, ctx) => {
    const current = mode || 'date-desc';
    const button = (field, icons) => {
      const active = current.startsWith(field);
      const dir = active ? current.slice(field.length + 1) : 'desc';
      const to = active ? `${field}-${dir === 'desc' ? 'asc' : 'desc'}` : `${field}-desc`;
      const now = active ? SORT_LABELS[current] : `${field === 'date' ? 'day' : 'amount'}, off`;
      return `<button type="button" class="ledger-sort${active ? ' is-active' : ''}" data-sort-cat="${ctx.esc(key)}" data-sort-field="${field}" data-sort-to="${to}" data-sort-name="${ctx.esc(name)}" aria-pressed="${active}" aria-label="Order ${ctx.esc(name)} by ${SORT_LABELS[to]}" title="${now} · click for ${SORT_LABELS[to]}"><i class="ti ${dir === 'asc' ? icons[1] : icons[0]}" aria-hidden="true"></i></button>`;
    };
    return `<span class="ledger-sorts">${button('date', ['ti-calendar-down', 'ti-calendar-up'])}${button('amount', ['ti-sort-descending-numbers', 'ti-sort-ascending-numbers'])}</span>`;
  };

  // A row's description and comment (stored as `place`). Without a comment, the description also takes the comment's
  // column, so long descriptions show in full far more often, on phones above all.
  // A tagged row has a 1px line at its left in its tags' colours (split evenly between them, top to bottom).
  const tagLine = (row, ctx) => {
    const search = global.LedgerSearch;
    const tags = search ? search.rowTags(row, `${row.description} ${row.place || ''}`) : [];
    if (!tags.length) return '';
    const step = 100 / tags.length;
    const stops = tags.map((tag, i) => `var(--tag${search.tagColour(tag)}) ${(i * step).toFixed(2)}% ${((i + 1) * step).toFixed(2)}%`).join(', ');
    return ` data-tags="${ctx.esc(tags.map(tag => `#${tag}`).join(' '))}" style="--tag-line: linear-gradient(${stops})"`;
  };
  // #hashtags in a description or comment show as tags; a click opens that tag's summary.
  // What an entry in a settlement said was mine, as a small tag on the row. Only entries that carry a split show one:
  // a row with nothing recorded stays as bare as it was, so the tag means "this was divided", not "this exists".
  const SplitMark = (split, ctx) => {
    const text = store()?.splitLabel ? store().splitLabel(split) : '';
    if (!text) return '';
    const tone = split.m === 'mine' ? 'is-all' : split.m === 'none' ? 'is-none' : 'is-part';
    const says = split.m === 'equal' ? `Shared equally, ${Math.max(1, Math.round(Number(split.n) || 1))} ways`
      : split.m === 'mine' ? 'All of it was mine — nothing owed either way'
        : split.m === 'none' ? 'None of it was mine — the whole amount is owed' : 'Part of it was mine';
    return `<span class="split-mark ${tone}" data-split-mark title="${ctx.esc(`${says} · right-click the row to change it`)}">${ctx.esc(text)}</span>`;
  };
  // The day number as a round glossy circle, for a shared expense only. Its colour is the status of the expense: a soft
  // fill while open, a stronger ring when merged, a dashed ring once settled. An entry that is not shared shows the bare
  // day number, as before. Clicking the circle opens the day: its settlements (top) and its hashtags (bottom).
  const DayOrb = (entry, text, ctx) => {
    // A plain entry keeps its bare day number; the number still opens the day, for its hashtags.
    // Shared entries too: their status shows in the settle marker beside the description, so the day needs no second mark.
    return `<span class="day-num" data-day-orb data-entry-id="${ctx.esc(entry.id)}" title="Open this day: hashtags">${text}</span>`;
    // The disc takes its series colour from the fixed list; a settled entry also has its bottom 15% filled dark green.
    const settled = Boolean(ctx.sharedOwed && ctx.sharedOwed(entry)?.settled);
    const colour = window.SharedLedger.fixedColour(entry.series?.colour, entry.series?.id || entry.sid);
    const note = `${entry.shared.by === 'friend' ? `${entry.shared.with} paid` : 'I paid'} · ${entry.shared.with}’s part ${entry.shared.his}% · open this day`;
    return `<span class="day-orb${settled ? ' is-settled' : ''}" style="--c:${colour}" data-day-orb data-entry-id="${ctx.esc(entry.id)}" title="${ctx.esc(note)}">${text}</span>`;
  };
  // The CLEARED mark on an entry that settled a shared balance: the series colour as a ball, then the word.
  // What a repayment subsection holds: its entries are kept out of the totals, so their sum is shown on its own line.
  const repaidIn = entries => (entries || []).filter(entry => isRepay(entry)).reduce((sum, entry) => sum + Math.abs(entry._meta?.total || 0), 0);
  // The repaid amount, as a capsule in the middle of the heading. Same rule as the Shared label: a block wears it only when EVERY
  // entry under it is a repayment; with only some, the REPAYMENT mark on those entries says it and the block says nothing.
  const allRepay = entries => (entries || []).length > 0 && entries.every(entry => isRepay(entry));
  const RepayChip = (entries, property, ctx) => {
    const total = repaidIn(entries);
    return total ? `<small class="repay-chip" title="Repaid here: not counted as an expense or income">${(() => { const { pie, left } = payerSummary(entries.filter(isRepay), property, ctx); return `${pie}${ctx.fmt(total, property)}${left ? ` <span class="link-sep">·</span> ${left}` : ''}`; })()}</small>` : '';
  };
  // The "Shared" label, and where it goes:
  //   - a block (subsection, or a whole Income / Expenses block) wears it only when EVERY entry under it is shared;
  //   - when only some are, the label sits on those entries themselves, not on the block above them.
  // It carries the kind of share: E equal (half each), T theirs (they carry all of it), O ours (all mine), M mixed. A block says
  // the kind when all its entries share it, and M when they differ. A split that is none of the three alone (30/70, say) counts as M.
  // Red while anything under it is open, green once all of it is settled.
  const isShared = entry => Boolean(entry.sid && entry.shared);
  const shareKind = entry => (Number(entry.shared.his) === 50 ? 'E' : Number(entry.shared.his) === 100 ? 'T' : Number(entry.shared.his) === 0 ? 'O' : 'M');
  const KIND_WORDS = { E: 'equally', T: 'theirs: they carry all of it', O: 'ours: all mine', M: 'mixed' };
  // The shared marker is the gold ring itself (no word): it is there on every shared block or entry, filled as far as it has been paid
  // back, and green once all of it is settled. Its tooltip says the kind of share (E, T, O, M) and what is still open.
  const SharedFlag = (entries, ctx) => {
    const shared = (entries || []).filter(isShared);
    if (!shared.length) return '';
    const kinds = new Set(shared.map(shareKind));
    const kind = kinds.size === 1 ? [...kinds][0] : 'M';
    const open = shared.filter(entry => !ctx.sharedOwed?.(entry)?.settled).length;
    const sum = receiverParts(shared, ctx);
    const pct = sum.due ? sum.paid / sum.due * 100 : 100;
    const status = open ? `${open} of ${shared.length} shared ${shared.length === 1 ? 'entry is' : 'entries are'} still open` : 'every shared entry here is settled';
    const title = `Shared ${KIND_WORDS[kind]} · ${status}${sum.due ? ` · ${ctx.fmt(sum.paid, shared[0].property)} of ${ctx.fmt(sum.due, shared[0].property)} paid back` : ''}`;
    // The ring's colour says who put the money in: gold when I did (they owe me), blue when they did (I owe them), neutral for a mix.
    const payers = new Set(shared.map(entry => (entry.shared.by === 'friend' ? 'they' : 'me')));
    const who = payers.size > 1 ? 'is-bput' : payers.has('me') ? 'is-iput' : 'is-tput';
    const whoWords = payers.size > 1 ? 'some I put, some they put' : payers.has('me') ? 'I put the money' : 'they put the money';
    return `<span class="shared-flag">${pieSpan('get', pct, `${whoWords} · ${title}`, jumpsFor(shared, ctx), ctx, ` ${who}`)}</span>`;
  };
  // ---- links between a repayment and the shared expenses it paid ----
  // Two pies, told apart by shape and colour but cut from the same cloth. The repayment side is a filled wedge in teal: how much of
  // its money has gone to shared expenses (full when all of it is used; the rest is its buffer, said beside it as "left X"). The
  // shared side is a ring in gold: how much of what is owed has been paid off. Clicking either goes to the other end.
  const pieSpan = (kind, pct, title, jumps, ctx, extra = '') => `<span class="link-pie is-${kind}${extra}" style="--p:${Math.round(pct)}" role="${jumps.length ? 'button' : 'img'}"${jumps.length ? ` tabindex="0" data-link-jump="${ctx.esc(JSON.stringify(jumps))}"` : ''} title="${ctx.esc(title)}" aria-label="${ctx.esc(title)}"></span>`;
  const payerParts = (entries, ctx) => entries.reduce((sum, entry) => { const stats = ctx.payerStats?.(entry) || { total: 0, used: 0, balance: 0 }; return { total: sum.total + stats.total, used: sum.used + stats.used, balance: sum.balance + stats.balance }; }, { total: 0, used: 0, balance: 0 });
  const receiverParts = (entries, ctx) => entries.reduce((sum, entry) => { const stats = ctx.receiverStats?.(entry) || { due: 0, paid: 0 }; return { due: sum.due + stats.due, paid: sum.paid + stats.paid }; }, { due: 0, paid: 0 });
  const jumpsFor = (entries, ctx) => { const seen = new Set(); return entries.flatMap(entry => ctx.linkJumps?.(entry) || []).filter(jump => !seen.has(jump.entryId) && seen.add(jump.entryId)); };
  const payerSummary = (entries, property, ctx) => {
    const sum = payerParts(entries, ctx);
    if (!sum.total) return { pie: '', left: '' };
    const left = sum.used > 0 && sum.balance > 0 ? `<small class="link-left" title="Not yet used on a shared expense: kept as buffer for other things">left ${ctx.fmt(sum.balance, property)}</small>` : '';
    const title = sum.used ? `Paid ${ctx.fmt(sum.used, property)} of ${ctx.fmt(sum.total, property)} to shared expenses${sum.balance ? `; ${ctx.fmt(sum.balance, property)} is buffer` : ''}` : 'Not linked to a shared expense yet';
    return { pie: pieSpan('pay', sum.used / sum.total * 100, title, jumpsFor(entries, ctx), ctx), left };
  };
  const PayerPie = (entries, property, ctx) => { const { pie, left } = payerSummary(entries, property, ctx); return `${pie}${left}`; };
  const ReceiverPie = (entries, property, ctx) => {
    const sum = receiverParts(entries, ctx);
    if (!sum.due || !sum.paid) return '';
    return pieSpan('get', sum.paid / sum.due * 100, `${ctx.fmt(sum.paid, property)} of ${ctx.fmt(sum.due, property)} paid back`, jumpsFor(entries, ctx), ctx);
  };
  // Entries in a Borrowed, Lent out, On hold or Savings block say what they do to the balance: each is tinted in its block's colour,
  // lighter when it takes from the balance and deeper when it adds to it.
  const MONEY_KINDS = ['savings', 'hold', 'lent', 'borrowed'];
  const MONEY_ROLE = { savings: 'save', hold: 'hold', lent: 'lend', borrowed: 'borrow' };
  const MONEY_WORDS = {
    borrowed: { first: 'Borrowed', less: 'Repaying', more: 'Borrowing more' },
    lent: { first: 'Lent', less: 'Getting back', more: 'Giving more' },
    hold: { first: 'Held', less: 'Got back', more: 'Held more' },
    savings: { first: 'Saved', less: 'Withdrawn', more: 'Saving more' }
  };
  const MONEY_STATUS_WORDS = {
    borrowed: { settled: 'Repaid', partial: 'Partly repaid' },
    lent: { settled: 'Repaid', partial: 'Partly repaid' },
    hold: { settled: 'Returned', partial: 'Partly returned' },
    savings: { settled: 'Withdrawn', partial: 'Partly withdrawn' }
  };
  const MoneyTag = (entry, moneyKind, moneyRole, ctx) => {
    if (!moneyKind || (entry.moneyRole || moneyRole) !== MONEY_ROLE[moneyKind]) return '';
    const total = Number(entry._meta?.total) || 0;
    if (!total) return '';
    const part = total < 0 ? 'less' : entry.moneyRef ? 'more' : 'first';
    const words = MONEY_WORDS[moneyKind];
    const status = entry.moneyStatus ? MONEY_STATUS_WORDS[moneyKind]?.[entry.moneyStatus] : '';
    const statusTag = status
      ? `<span class="money-tag-status is-${moneyKind} is-${entry.moneyStatus}" title="${ctx.esc(`${status} status for this ${moneyKind} entry`)}">${ctx.esc(status)}</span>`
      : '';
    return `<span class="money-tag is-${moneyKind} is-${part}" data-money-pane data-entry-id="${ctx.esc(entry.id)}" title="${ctx.esc(`${part === 'less' ? 'Takes from the balance' : part === 'more' ? 'Adds to the balance' : 'The original amount'} — click to manage it`)}">${ctx.esc(words[part])}</span>${statusTag}`;
  };
  const isRepay = entry => String(entry.cleared?.id || '').startsWith('rp:');
  // An entry the buffer settled by itself: the label, with what it took and a pointer to the settle pane in its tooltip.
  const AutoMark = (entry, ctx) => {
    const covered = ctx.sharedOwed?.(entry)?.covered;
    return covered ? `<span class="auto-mark" title="${ctx.esc(`Settled automatically from the buffer (${ctx.exact(covered, entry.property)}). The settle pane lists where the money came from.`)}">AutoSettled</span>` : '';
  };
  // A repayment entry: teal once a settlement has used it for owed items, grey with "not used" until then.
  const RepayMark = (entry, ctx) => {
    if (!isRepay(entry)) return '';
    const use = ctx?.repayUse ? ctx.repayUse(entry) : { used: false, items: 0 };
    const title = use.used ? `A repayment, used to settle ${use.items} owed ${use.items === 1 ? 'item' : 'items'}. Not an expense or income.` : 'A repayment not used yet: open the settle pane and include owed items to clear with it. Not an expense or income.';
    return `<span class="cleared-mark repay-mark${use.used ? '' : ' is-unused'}" title="${ctx.esc(title)}"><span class="cleared-ball" aria-hidden="true"></span>REPAYMENT${use.used ? '' : ' · not used'}</span>`;
  };
  const ClearedMark = entry => (isRepay(entry) ? '' : entry.cleared ? `<span class="cleared-mark" style="--c:${entry.cleared.colour || '#94a3b8'}" title="Settled up: this entry clears a shared balance"><span class="cleared-ball" aria-hidden="true"></span>CLEARED</span>` : '');
  // What a repayment, or money arriving, said it was for. One payment usually covers more than one thing, so the mark
  // names the one thing when there is one and counts them when there are several; the whole list is in its title, with
  // anything not yet accounted for. A row that has said nothing carries no mark at all, exactly as before.
  const AllocMark = (alloc, amount, property, ctx) => {
    const s = store();
    const list = s?.allocFor ? s.allocFor(amount, alloc) : [];
    if (!list.length) return '';
    const money = minor => ctx.fmt(Math.abs(minor), property);
    const left = Math.abs(Math.round(Number(amount) || 0)) - list.reduce((sum, part) => sum + part.a, 0);
    const text = list.length === 1 ? list[0].to : `${list.length} things`;
    const says = `${Number(amount) < 0 ? 'Pays off' : 'For'}: ${list.map(part => `${part.to} ${money(part.a)}`).join(', ')}${left > 0 ? ` · ${money(left)} not yet said what for` : ''}`;
    return `<span class="alloc-mark${left > 0 ? ' is-part' : ''}" data-alloc-mark title="${ctx.esc(`${says} · right-click the row to change it`)}"><i class="ti ti-arrows-split-2" aria-hidden="true"></i>${ctx.esc(text)}</span>`;
  };
  const tagged = (text, ctx) => (global.LedgerSearch ? global.LedgerSearch.markTags(ctx.esc(text)) : ctx.esc(text));
  // `tail` (a status capsule and the description dot) goes inside the description cell, not beside it: the row is a
  // grid whose columns are exactly time / description / comment / amount, and an extra child would shift them all.
  const descAndComment = (description, comment, ctx, lead = '', tail = '') => {
    const text = `${lead}${tagged(description, ctx)}`;
    const body = tail ? `<span class="entry-text">${text}</span>${tail}` : text;
    const cls = tail ? ' has-tail' : '';
    return comment
      ? `<span class="ledger-entry-desc${cls}">${body}</span><span class="ledger-entry-place">${tagged(comment, ctx)}</span>`
      : `<span class="ledger-entry-desc is-wide${cls}">${body}</span>`;
  };

  // Level 6: sub-entry row ----------------------------------------------------------------------
  const SubEntryRow = (sub, { mKey, type, property }, state, ctx) => (state.editDraft?.kind === 'note' && state.editDraft.id === sub.id)
    ? EditEntryForm({ mKey, item: sub, kind: 'note' }, ctx)
    : `<div class="ledger-entry-cell ledger-sub-entry${sub.counted ? ' is-counted' : ''}" data-note-id="${ctx.esc(sub.id)}"${sub.counted ? ' title="Counted automatically: owed the other way, settled with this payment"' : ''}${tagLine(sub, ctx)}><div class="ledger-entry-line"><span class="ledger-entry"><time datetime="${sub.date}">${dateText(mKey, sub.date, ctx)}</time>${descAndComment(sub.description, sub.place, ctx, `${AboutTags(sub.about, { kind: 'note', id: sub.id }, ctx)}${GroupMark(sub.groups, ctx)}`)}${amountTag(toneOf(type, sub.amount), sub.formula, amountText(type, sub.amount, property, ctx), ctx)}</span></div></div>`;

  // Level 5: entry row, with its sub-entries and sub-entry form when expanded -------------------
  const EntryRow = (entry, { mKey, type, property, order = null, showShared = false, moneyKind = null, moneyRole = '' }, state, ctx) => {
    const isExpanded = state.expandedEntries.has(entry.id);
    // In a month, a note dated in another month is not drawn here; an event shows all of an entry's notes.
    const shown = entry.subEntries.filter(sub => notesShownIn(mKey, sub));
    // Items counted in by a settlement (owed the other way) come first, drawn differently: they were added by the app, not typed.
    const countedFirst = compare => (a, b) => (Boolean(b.counted) - Boolean(a.counted)) || compare(a, b);
    const subItems = [...shown].sort(countedFirst(byNotes[order] || undatedFirst(() => 0)));
    const hasSubItems = subItems.length > 0;
    const showingSubEntryForm = state.subEntryDraftParentId === entry.id;
    const subEntriesHtml = subItems.map(sub => SubEntryRow(sub, { mKey, type, property }, state, ctx)).join('');
    const subEntryForm = showingSubEntryForm ? SubEntryForm({ mKey, parentId: entry.id }, ctx) : '';
    const moneyLink = entry.moneyRef && entry.moneyId
      ? `<button type="button" class="money-ref-link" data-money-open="${ctx.esc(entry.moneyId)}" data-money-date="${ctx.esc(entry.moneyRef.date)}" data-money-property="${ctx.esc(property)}" title="Open original entry: ${ctx.esc(entry.moneyRef.description)}"><i class="ti ti-link" aria-hidden="true"></i><span>For “${ctx.esc(entry.moneyRef.description)}”</span></button>`
      : '';
    // Notes are always in the DOM and only shown or hidden, so opening an entry needs no re-render.
    const notes = (hasSubItems || subEntryForm) ? `<div class="ledger-notes"${isExpanded || subEntryForm ? '' : ' hidden'}>${subEntryForm}${subEntriesHtml}</div>` : '';
    if (state.editDraft?.kind === 'entry' && state.editDraft.id === entry.id) {
      return `<div class="ledger-entry-cell">${EditEntryForm({ mKey, item: entry, kind: 'entry' }, ctx)}${notes}</div>`;
    }
    return `<div class="ledger-entry-cell"${isRepay(entry) ? ' data-repay' : ''}${tagLine(entry, ctx)}><div class="ledger-entry-line${hasSubItems ? ' has-notes' : ''}"><button type="button" class="ledger-entry ledger-entry-toggle" data-toggle-entry data-entry-id="${ctx.esc(entry.id)}" aria-expanded="${isExpanded}" title="${ctx.esc(ctx.dayLabel(entry.date))} · ${ctx.esc(entry.description)}${entry.place ? ` · ${ctx.esc(entry.place)}` : ''}${hasSubItems ? ` · ${subItems.length} ${subItems.length === 1 ? 'note' : 'notes'}` : ''}"><time datetime="${entry.date}">${DayOrb(entry, dateText(mKey, entry.date, ctx), ctx)}</time>${descAndComment(entry.description, entry.place, ctx, `${ClearedMark(entry)}${SplitMark(entry.split, ctx)}${AllocMark(entry.alloc, entry._meta.total, property, ctx)}${AboutTags(entry.about, { kind: 'entry', id: entry.id }, ctx)}`, `${MoneyTag(entry, moneyKind, moneyRole, ctx)}${GroupMark(entry.groups, ctx)}${CardMark(entry, ctx)}${SettleStatusMark(entry, ctx)}${isRepay(entry) ? PayerPie([entry], entry.property, ctx) : ''}${AutoMark(entry, ctx)}`)}${amountTag(toneOf(type, entry._meta.total), entry.sharedTotal !== undefined ? `Actual amount ${amountText(type, entry.sharedTotal, property, ctx)}` : (entry._meta.children ? null : entry.formula), amountText(type, entry._meta.total, property, ctx), ctx)}</button></div>${moneyLink}${notes}</div>`;
  };

  // Level 4: category (collapsible) -------------------------------------------------------------
  const entryDraftMatches = (d, { mKey, property, sectionName, name }) =>
    Boolean(d && d.month === mKey && d.property === property && d.section === sectionName && d.category === name);

  // In the year card a subsection lists its months, newest first: each month's name, how many entries and what they came
  // to, closed until clicked, like a section or a subsection. Opened, it shows that month's entries as in the month, and a
  // link that opens the month itself there. A month holding an entry or note being edited stays open.
  const YearEntries = (key, name, category, { mKey, type, property, kind = null, moneyRole = '' }, state, ctx) => {
    const year = mKey.slice(3);
    const editing = state.editDraft && ['entry', 'note'].includes(state.editDraft.kind) ? state.editDraft.id : null;
    const byMonth = [...category._meta.months].sort((a, b) => b.month - a.month);
    return byMonth.map(({ month, total, entries: count }) => {
      const own = category.entries.filter(entry => entry.month === month).sort(undatedFirst(byDateDesc));
      const monthName = global.ExpenseStore.MONTH_NAMES[month];
      const open = Boolean(editing) && own.some(entry => entry.id === editing || entry.subEntries.some(sub => sub.id === editing));
      const jump = `<button type="button" class="ledger-month-jump" data-year-jump="${year}-${String(month + 1).padStart(2, '0')}" data-property="${property}" data-category="${ctx.esc(name)}" title="Open ${ctx.esc(monthName)} ${year} at ${ctx.esc(name)}"><i class="ti ti-external-link" aria-hidden="true"></i>Open ${ctx.esc(monthName)} ${year}</button>`;
      return `<details class="ledger-year-month" data-key="${ctx.esc(key)}|m${month}"${open ? ' open' : ''}><summary class="ledger-month-from"><i class="ti ti-chevron-right" aria-hidden="true"></i><span class="ledger-month-name">${ctx.esc(monthName)}</span><small>${count} ${count === 1 ? 'entry' : 'entries'}</small><strong${type === 'net' ? ` class="${toneOf(type, total)}"` : ''}>${amountText(type, total, property, ctx)}</strong></summary><div class="ledger-year-month-body">${jump}${own.map(entry => EntryRow(entry, { mKey, type, property, moneyKind: MONEY_KINDS.includes(kind) ? kind : null, moneyRole }, state, ctx)).join('')}</div></details>`;
    }).join('');
  };

  // In the year card, what a subsection went on: its entries' notes (or the entries themselves) added up by description
  // over the year, each with its share of the subsection, how many and in how many months. Closed until opened. A
  // double-click on a description renames it in every entry and note of the year (not in an event's ★ section).
  const YearItems = (key, name, category, { mKey, type, property, sectionName, eventId }, state, ctx) => {
    const items = category._meta.items || [];
    if (!items.length) return '';
    const e = state.editDraft;
    const renamingKey = e?.kind === 'year-item' && e.month === mKey && e.property === property && e.type === type && e.section === sectionName && e.category === name ? e.item : null;
    const rows = items.map(item => {
      const share = shareOf(item.total, category._meta.total);
      const canRename = !eventId && item.key !== '—';
      const label = renamingKey === item.key
        ? `<form class="ledger-item-form" data-ledger-form="rename-year-item" data-month="${mKey}" data-property="${property}" data-type="${type}" data-section="${ctx.esc(sectionName)}" data-category="${ctx.esc(name)}" data-item="${ctx.esc(item.key)}" data-name="${ctx.esc(item.name)}" data-count="${item.count}" novalidate><input name="name" value="${ctx.esc(item.name)}" maxlength="80" aria-label="New name for ${ctx.esc(item.name)}, in every month of ${mKey.slice(3)}" autocomplete="off" spellcheck="false" enterkeyhint="done"><p class="ledger-form-hint" aria-live="polite">Renames it in every entry and note of ${mKey.slice(3)}</p></form>`
        : `<span class="ledger-item-name">${ctx.esc(item.name)}</span>`;
      return `<li class="ledger-item${renamingKey === item.key ? ' is-renaming' : ''}"${canRename ? ` data-year-item="${ctx.esc(item.key)}"` : ''} title="${ctx.esc(item.name)} · ${item.count} ${item.count === 1 ? 'time' : 'times'} in ${item.months} ${item.months === 1 ? 'month' : 'months'}${canRename ? ' · right-click to rename' : ''}">${label}<span class="ledger-share-bar" aria-hidden="true"><i style="width:${Math.max(share, 1)}%"></i></span><small class="ledger-item-count">${item.count}× · ${item.months} mo</small><span class="ledger-share">${share}%</span><strong class="${toneOf(type, item.total)}">${amountText(type, item.total, property, ctx)}</strong></li>`;
    }).join('');
    return `<details class="ledger-year-items" data-key="${ctx.esc(key)}|items"${renamingKey ? ' open' : ''}><summary><i class="ti ti-chevron-right" aria-hidden="true"></i><span>By description</span><small>${items.length}</small></summary><ul>${rows}</ul></details>`;
  };

  // Where one thing inside a settlement stands: what is still owed on it either way. Shown only where it means
  // something — a subsection money was laid out under, that is not square. A subsection nobody has allocated anything
  // against and that is fully outstanding says so too, because that is exactly what is worth seeing.
  const PurposeMark = (purpose, kind, property, ctx) => {
    const owed = Math.round(Number(purpose?.owed) || 0);
    if (kind !== 'settlement' || !owed || !purpose.laid) return '';
    const mine = owed > 0;
    return `<small class="purpose-mark is-${mine ? 'in' : 'out'}" title="${ctx.esc(`${mine ? 'Still owed to you' : 'You still owe'} on ${purpose.name}`)}">${mine ? '' : '−'}${ctx.fmt(Math.abs(owed), property)} open</small>`;
  };
  // Entries added straight to a section live in one reserved subsection, drawn with no heading of its own: just its entries,
  // above the section's other subsections. (Anywhere that does not know about it, it reads as an ordinary subsection.)
  const DIRECT_SUBSECTION = 'Direct entries';
  const CategoryBlock = (name, category, { mKey, type, property, sectionName, eventId, share = null, about = '', kind = null, purpose = null, groups = [] }, state, ctx) => {
    const key = ctx.catKey(mKey, property, type, eventId ? `${eventId}:${name}` : name);
    const inYear = isYearKey(mKey);
    const order = inYear ? null : state.sortModes?.[key] || null;
    // Every entry shared: the subsection wears the label. Only some: those entries wear it, and the subsection does not.
    const allShared = category.entries.length > 0 && category.entries.every(isShared);
    const entries = inYear ? YearEntries(key, name, category, { mKey, type, property, kind, moneyRole: purpose?.role || '' }, state, ctx) : [...category.entries]
      .sort(byEntries[order] || undatedFirst(byDateDesc))
      .map(entry => EntryRow(entry, { mKey, type, property, order, showShared: !allShared, moneyKind: MONEY_KINDS.includes(kind) ? kind : null, moneyRole: purpose?.role || '' }, state, ctx))
      .join('');
    // The sort buttons sit on the subsection's own line, straight after its name (and its event's section name). They
    // show only where there is something to order: two entries, or an entry with two notes. The year card keeps its
    // month-by-month order.
    const sortable = !inYear && (category.entries.length > 1 || category.entries.some(entry => entry.subEntries.filter(sub => notesShownIn(mKey, sub)).length > 1));
    const draftHere = entryDraftMatches(state.entryDraft, { mKey, property, sectionName, name });
    const e = state.editDraft;
    // In the year card a subsection is a row per section, so the section must match too.
    if (e?.kind === 'category' && e.month === mKey && e.property === property && e.type === type && e.category === name && (!inYear || e.section === sectionName)) {
      return `<div class="ledger-cat is-editing" data-key="${ctx.esc(ctx.catKey(mKey, property, type, name))}" data-category="${ctx.esc(name)}"><form class="ledger-form cat-rename-form" data-ledger-form="rename-category" data-month="${mKey}" data-property="${property}" data-type="${type}" data-section="${ctx.esc(sectionName)}" data-category="${ctx.esc(name)}" novalidate><input name="name" value="${ctx.esc(name)}" maxlength="40" aria-label="Subsection name" autocomplete="off"><strong${type === 'net' ? ` class="${toneOf(type, category._meta.total)}"` : ''}>${amountText(type, category._meta.total, property, ctx)}</strong><p class="ledger-form-hint" aria-live="polite">${inYear ? `Renames it in every month of ${mKey.slice(3)}` : ''}</p>${inYear ? '' : `<span class="ledger-entry-actions">${DeleteButton(`data-delete-row="category" data-month="${mKey}" data-property="${property}" data-type="${type}" data-section="${ctx.esc(sectionName)}" data-category="${ctx.esc(name)}"`)}</span>`}</form><div class="ledger-entries">${entries}</div></div>`;
    }
    if (name === DIRECT_SUBSECTION && !inYear && !eventId) {
      const direct = entryDraftMatches(state.entryDraft, { mKey, property, sectionName, name });
      return `<div class="ledger-cat is-direct" data-key="${ctx.esc(key)}" data-section="${ctx.esc(sectionName)}" data-category="${ctx.esc(name)}"><div class="ledger-entries">${direct ? EntryForm({ mKey, property, type, category: name, sectionName, moneyRole: state.entryDraft.moneyRole }, ctx) : ''}${entries}</div></div>`;
    }
    // A subsection with nothing under it shows no arrow, so the arrow always means there is something to open.
    // An event's subsection shown inside a month is read-only there (data-event-id); it is edited in the event.
    const eventAttr = eventId ? ` data-event-id="${ctx.esc(eventId)}" title="From the event ${ctx.esc(sectionName.replace(/^★ /, ''))}; edit it in Events"` : '';
    const eventTag = eventId ? `<small class="ledger-cat-event"><i class="ti ti-star-filled" aria-hidden="true"></i>${ctx.esc(sectionName.replace(/^★ /, ''))}</small>` : '';
    return plainInSummaries(`<details class="ledger-cat${category.entries.length || draftHere ? '' : ' is-empty'}${eventId ? ' is-event-cat' : ''}" data-key="${ctx.esc(key)}" data-section="${ctx.esc(sectionName)}" data-category="${ctx.esc(name)}"${sortable ? ' data-sortable' : ''}${eventAttr}><summary><i class="ti ti-chevron-right" aria-hidden="true"></i><span class="ledger-cat-title"><span class="ledger-cat-name">${ctx.esc(kind === 'settlement' ? plainName(name) : name)}</span>${allShared ? SharedFlag(category.entries, ctx) : ''}${AboutTags(about, { kind: 'subsection', mKey, property, type, section: sectionName, category: name }, ctx)}${GroupMark(groups, ctx)}${inYear ? MonthsUsed(category._meta.months.length) : ''}${PurposeMark(purpose, kind, property, ctx)}${eventTag}${sortable && order ? SortHint(order, ctx) : ''}</span>${allRepay(category.entries) ? RepayChip(category.entries, property, ctx) : ''}${share === null ? '' : `<span class="ledger-share" title="Share of its section">${share}%</span>`}${allRepay(category.entries) ? `<strong class="repay-amt" title="Nothing counted here: these are repayments">·</strong>` : `<strong${type === 'net' ? ` class="${toneOf(type, category._meta.total)}"` : ''}>${amountText(type, category._meta.total, property, ctx)}</strong>`}</summary><div class="ledger-entries">${draftHere ? EntryForm({ mKey, property, type, category: name, sectionName, moneyRole: state.entryDraft.moneyRole }, ctx) : ''}${entries}</div></details>`);
  };

  // Level 3: Income / Expenses block. Merges every configured section of that type and shows the categories that
  // have entries (plus one being added to). A block holding an open form is forced open so the form is visible.
  // `heading` ({ title, section }), when given, titles the block with one section's own name instead of Income/Expenses;
  // an event's panel draws each of its sections this way. With `heading.bare` the block has no title row at all: an
  // event's own section is the panel itself, so its subsections sit straight under the currency header.
  // `balances` ([{ label, amount, counted }]) are what the month's custom sections show in this block, one line each; only
  // counted ones are in its total.
  // A custom section's own income, expenses and balance, side by side as a month shows its own: only those its
  // calculations set (GI, GE, GB), told apart by colour.
  const SectionTotals = ({ income, expenses, balance }, property, ctx) => {
    const parts = [['income', income, 'Income'], ['expense', expenses, 'Expenses'], ['balance', balance, 'Balance']].filter(([, amount]) => amount !== undefined);
    return parts.length ? `<span class="ledger-totals section-totals">${parts.map(([tone, amount, title]) => `<span class="${tone}" title="${title}">${amount === 0 ? '·' : `${amount < 0 ? '−' : ''}${ctx.fmt(Math.abs(amount), property)}`}</span>`).join('')}</span>` : '';
  };
  const TypeSection = (type, sections, { mKey, property }, state, ctx, isOpen, carry = null, heading = null, balances = []) => {
    if (!sections.length && !carry && !balances.length) return '';
    const categories = [];
    sections.forEach(section => {
      const sectionName = section._meta.id;
      const eventId = section._meta.event;
      Object.entries(section.categories).forEach(([name, category]) => {
        // Every subsection on the month's list shows, used or not; entries outside the list show too.
        if (category.entries.length || section._meta.subsections.includes(name) || entryDraftMatches(state.entryDraft, { mKey, property, sectionName, name })) categories.push({ name, category, sectionName, eventId, section, kind: section._meta.kind || null, about: section._meta.subAbout?.[name] || '', groups: section._meta.subGroups?.[name] || [],
          // What is still open on this one thing, once the repayments that said they covered it are taken off. It is
          // the whole settlement's question asked of one subsection, and it is the only place it can be answered.
          purpose: (section._meta.settle?.purposes || []).find(part => part.name === name) || null });
      });
    });
    // The balance a month brings in is shown as its own line: under Income when positive, under Expenses when negative.
    const carryHtml = carry ? `<div class="ledger-carry" title="Previous balance brought into this ${isYearKey(mKey) ? 'year' : 'month'}"><i class="ti ti-arrow-forward-up" aria-hidden="true"></i><span>Brought forward from ${ctx.esc(carry.from)}</span><strong class="${type}">${ctx.fmt(carry.amount, property)}</strong></div>` : '';
    // Where the figure came from: the line carries its settlement (or its block, when the whole block posts as one), so
    // a click opens that section below instead of leaving the reader to match names by eye.
    const balancesHtml = balances.map(({ label, amount, counted = true, section = null, kind = null, from = null, parts = null }) => {
      const where = section ? ` data-posted-section="${ctx.esc(section)}"` : kind ? ` data-posted-block="${ctx.esc(kind)}"` : '';
      const made = from?.length ? ` · ${from.length} ${from.length === 1 ? 'section' : 'sections'}: ${from.join(', ')}` : '';
      const how = counted ? `counted as ${type === 'income' ? 'income' : 'an expense'}` : 'shown only, not added to the total';
      const money = value => `<strong class="${type}">${value < 0 ? '−' : ''}${ctx.fmt(Math.abs(value), property)}</strong>`;
      // A block posting one figure opens like the subsections beside it: the same caret on the left, and under it every
      // settlement the figure is made of, each with the subsections its own equations read. The caret is the whole job of
      // the summary, so the jump to a section lives on the rows inside, where it names the one section it goes to.
      // Only a line that stands for a whole block opens: one that stands for a single settlement already goes there when
      // it is clicked, and taking that away to make room for a caret would cost more than the breakdown adds.
      if (parts?.length && !section) {
        const rows = parts.map(part => {
          // Under each settlement, what it is made of. Where the subsections add up to its figure exactly they are its
          // breakdown; where its own equations reshape the figure they are only the inputs those equations read, and the
          // row says which of the two it is, so no one reads a column that does not add up as one that should.
          const exact = Boolean(part.parts?.length);
          const subs = (part.parts || part.inputs || []).map(sub =>
            `<div class="ledger-carry-part is-sub${exact ? '' : ' is-input'}" title="${ctx.esc(exact ? `${sub.label} · part of ${part.label}` : `${sub.label} · read by the equations of ${part.label}, not a share of its figure`)}"><span>${ctx.esc(plainName(sub.label))}</span>${money(sub.amount)}</div>`).join('');
          const note = subs && !exact ? '<p class="ledger-carry-note">Figures its equations read, not a split of the total above.</p>' : '';
          const go = part.section ? ` data-posted-section="${ctx.esc(part.section)}"` : '';
          const partTip = part.section ? `${part.label} · click to show it below` : part.label;
          return `<div class="ledger-carry-part${go ? ' is-posted' : ''}"${go} title="${ctx.esc(partTip)}"><span>${ctx.esc(plainName(part.label))}</span>${money(part.amount)}</div>${note}${subs}`;
        }).join('');
        const tip = `${label}, ${how}${made} · open it for what it is made of`;
        const partsKey = ctx.esc([mKey, property, type, 'posted', kind || section || label].join('|'));
        return `<details class="ledger-carry is-balance has-parts${counted ? '' : ' is-shown-only'}" data-key="${partsKey}" title="${ctx.esc(tip)}"><summary><i class="ti ti-chevron-right" aria-hidden="true"></i><span>${ctx.esc(label)}</span>${money(amount)}</summary><div class="ledger-carry-parts">${rows}</div></details>`;
      }
      const tip = `${label}, ${how}${made}${where ? ' · click to show it below' : ''}`;
      return `<div class="ledger-carry is-balance${counted ? '' : ' is-shown-only'}${where ? ' is-posted' : ''}"${where} title="${ctx.esc(tip)}"><span>${ctx.esc(label)}</span>${money(amount)}</div>`;
    }).join('');
    const total = categories.reduce((sum, { category }) => sum + category._meta.total, 0) + (carry ? carry.amount : 0) + balances.reduce((sum, { amount, counted = true }) => sum + (counted ? amount : 0), 0);
    const inYear = isYearKey(mKey);
    const typeKey = [mKey, property, type, heading?.section || ''].join('|');
    const e = state.editDraft;
    // The year card renames a section (in every month) from a field: at the top of its block, or in place of its heading
    // where a block holds several sections.
    const YearSectionForm = section => `<form class="ledger-form cat-rename-form year-section-form" data-ledger-form="rename-year-section" data-month="${mKey}" data-property="${property}" data-type="${type}" data-section="${ctx.esc(section)}" novalidate><input name="name" value="${ctx.esc(section)}" maxlength="40" aria-label="Section name" autocomplete="off"><p class="ledger-form-hint" aria-live="polite">Renames the section “${ctx.esc(section)}” in every month of ${mKey.slice(3)}</p></form>`;
    const sumOf = list => list.reduce((sum, { category }) => sum + category._meta.total, 0);
    // In the year card each subsection shows its share of its section.
    const categoryRows = (list, whole) => [...list]
      .sort((a, b) => (b.name === DIRECT_SUBSECTION) - (a.name === DIRECT_SUBSECTION) || b.category._meta.total - a.category._meta.total)
      .map(({ name, category, sectionName, eventId, about, kind, purpose, groups }) => CategoryBlock(name, category, { mKey, type, property, sectionName, eventId, about, kind, purpose, groups, share: inYear ? shareOf(category._meta.total, whole) : null }, state, ctx))
      .join('');
    // A year card's Income or Expenses block that holds several sections shows each under its own heading, with its share
    // of the block (a double-click renames it); with one section, its subsections stand straight under the block.
    const grouped = inYear && !heading && sections.filter(section => categories.some(item => item.section === section)).length > 1;
    const categoriesHtml = !grouped ? categoryRows(categories, sumOf(categories)) : sections.map(section => {
      const own = categories.filter(item => item.section === section);
      if (!own.length) return '';
      const name = section._meta.id;
      const sectionTotal = sumOf(own);
      const rows = categoryRows(own, sectionTotal);
      if (e?.kind === 'year-section' && e.month === mKey && e.property === property && e.type === type && e.group === name) return `<div class="ledger-year-group is-renaming">${YearSectionForm(name)}${rows}</div>`;
      const renamable = !section._meta.event;
      return `<details class="ledger-year-group" data-key="${ctx.esc(`${typeKey}|${name}`)}" open><summary${renamable ? ` data-year-section="${ctx.esc(name)}"` : ''} title="${ctx.esc(name)}${renamable ? ' · right-click to rename it in every month' : ''}"><i class="ti ti-chevron-right" aria-hidden="true"></i><span class="ledger-cat-title"><span class="ledger-year-group-name">${ctx.esc(name)}</span>${MonthsUsed(monthsOf(own.map(item => item.category)))}</span><span class="ledger-share" title="Share of ${type === 'income' ? 'Income' : 'Expenses'}">${shareOf(sectionTotal, sumOf(categories))}%</span><strong class="${toneOf(type, sectionTotal)}">${amountText(type, sectionTotal, property, ctx)}</strong></summary><div>${rows}</div></details>`;
    }).join('');
    const l = state.ledgerDraft;
    const draftSection = l && l.month === mKey && l.property === property ? sections.find(section => section._meta.id === l.section) : null;
    const subForm = draftSection
      ? SubsectionForm({ sectionName: l.section, kind: draftSection._meta.kind || null, role: l.role || null }, ctx)
      : '';
    const title = heading ? ctx.esc(heading.meta?.kind === 'settlement' ? plainName(heading.title) : heading.title) : type === 'income' ? 'Income' : 'Expenses';
    // Income and Expenses start closed (a month opens on just these headings); an open form keeps its block open, and
    // the app reopens the blocks that were open before a redraw (data-key).
    const renaming = e?.kind === 'year-section' && e.month === mKey && e.property === property && e.type === type && !e.group && e.block === (heading?.section || '');
    const renameForm = renaming ? YearSectionForm(e.section) : '';
    const meta = heading?.meta || null;
    const live = type === 'net' && heading && !isYearKey(mKey);
    // In a month, a settlement or a pot is renamed in place: its entries follow it, here and nowhere else.
    const ownRename = live && meta && e?.kind === 'section' && e.month === mKey && e.property === property && e.section === heading?.section
      ? `<form class="ledger-form cat-rename-form section-rename-form" data-ledger-form="rename-section" data-month="${mKey}" data-property="${property}" data-type="${type}" data-section="${ctx.esc(heading.section)}" novalidate><input name="name" value="${ctx.esc(heading.section)}" maxlength="40" aria-label="Name for this ${(GROUPS[meta.kind] || GROUPS.settlement).one}" autocomplete="off"><p class="ledger-form-hint" aria-live="polite">Renames it in this month; its entries follow it</p></form>`
      : '';
    const open = Boolean(subForm) || Boolean(renameForm) || Boolean(ownRename) || categoriesHtml.includes('data-ledger-form=');
    // A settlement and a pot are both set up from their row menus (see openSectionSetup).
    const mergedNote = meta?.mergedFrom?.length ? `<p class="ledger-merged-note" title="Closed sections brought together here"><i class="ti ti-arrow-merge" aria-hidden="true"></i>Merged from ${meta.mergedFrom.map(from => ctx.esc(from)).join(', ')}</p>` : '';
    if (heading?.bare) {
      return `<div class="ledger-type-section is-bare" data-type="${type}" data-section="${ctx.esc(heading.section)}"><div>${subForm}${categoriesHtml || (subForm ? '' : `<p class="ledger-none">Nothing yet. Right-click (long-press on a phone) ${heading.panel} above to add a subsection.</p>`)}</div></div>`;
    }
    // Where this settlement or pot stands, and its own description, beside its name. A settlement says where it
    // stands in its own description, as a status line of its own ("=paid"), so a worked-out capsule beside it would be
    // a second answer to the same question on the same row — and the one nobody wrote. A pot has no such line, so it
    // keeps the capsule. data-state stays on the element either way: it is what the section's left edge is coloured
    // from, and what anything looking for the state reads.
    const lifeState = meta?.kind && store()?.sectionState ? store().sectionState(meta) : null;
    const stateBadge = lifeState && lifeState.kind !== 'settlement' ? StateCapsule(meta, ctx, heading ? { mKey, property, section: heading.section } : null) : '';
    // A settlement shows the status word from its description and nothing else: the dot beside it was a second mark
    // for the same description, on a heading that already carries a name, a status and two figures. The description
    // itself is one press away, on the row's menu (“Description…”). A pot keeps both marks.
    const aboutBadge = !(meta?.kind && heading) ? ''
      : meta.kind === 'settlement'
        ? StatusCapsule(meta.about, ctx)
        : AboutTags(meta.about, { kind: 'section', mKey, property, type, section: heading.section }, ctx);
    const emptyNote = heading
      ? (meta?.closed ? 'Closed with nothing in it.' : 'Nothing yet. Right-click (long-press on a phone) the name above to add a subsection.')
      : 'Nothing recorded';
    // A settlement shows the one figure it posts; other custom sections keep their own totals.
    const settleHtml = type === 'net' && meta?.kind === 'settlement' && meta.settle
      ? SettleTotals(meta.stats?.balance ?? (meta.settle.cashIn - meta.settle.cashOut), property, ctx)
      : '';
    const linkChips = type === 'net' && meta?.link && ctx.linkedMonths
      ? ctx.linkedMonths(meta.link, property).filter(month => month.key !== mKey).map(month => `<button type="button" class="link-chip" data-link-month="${month.key}" data-link-property="${property}" title="Linked: open ${ctx.esc(month.label)}"><i class="ti ti-link" aria-hidden="true"></i>${ctx.esc(month.short)}</button>`).join('')
      : '';
    return plainInSummaries(`<details class="ledger-type-section${heading ? ' is-named' : ''}${meta?.kind ? ` is-${meta.kind}` : ''}${meta?.closed ? ' is-closed' : ''}" data-type="${type}" data-key="${ctx.esc(typeKey)}"${heading ? ` data-section="${ctx.esc(heading.section)}"` : ''}${meta?.kind ? ` data-kind="${meta.kind}"` : ''}${lifeState ? ` data-state="${lifeState.key}"` : ''}${meta?.closed ? ' data-closed="true"' : ''} ${open ? 'open' : ''}><summary><i class="ti ti-chevron-right ledger-type-caret" aria-hidden="true"></i><strong>${title}</strong>${stateBadge}${heading ? GroupMark(meta?.groups, ctx) : ''}${SharedFlag((() => { const filled = categories.filter(({ category }) => category.entries.length); return filled.length && filled.every(({ category }) => category.entries.every(isShared)) ? filled.flatMap(({ category }) => category.entries) : []; })(), ctx)}${aboutBadge}${linkChips ? `<span class="link-chips">${linkChips}</span>` : ''}${(() => { const filled = categories.filter(({ category }) => category.entries.length); return filled.length && filled.every(({ category }) => allRepay(category.entries)) ? RepayChip(filled.flatMap(({ category }) => category.entries), property, ctx) : ''; })()}${settleHtml || (type === 'net' && sections[0]?._meta.stats ? SectionTotals(sections[0]._meta.stats, property, ctx) : `<span class="${toneOf(type, total)}">${amountText(type, total, property, ctx)}</span>`)}</summary><div>${ownRename}${mergedNote}${renameForm}${carryHtml}${balancesHtml}${subForm}${categoriesHtml || (subForm || carryHtml || balancesHtml ? '' : `<p class="ledger-none">${emptyNote}</p>`)}</div></details>`);
  };

  // Level 3: the one Settlements block, or the one Savings block, with every section of that kind inside it.
  // There is never more than one of each: a settlement is not a sibling of Income and Expenses any more, it is a
  // section inside Settlements, so the panel reads Expenses / Income / Settlements / Savings and nothing else.
  // Closed sections fold away into "Settled" at the bottom, where two or more of them can be merged into one.
  const GroupBlock = (kind, sections, { mKey, property, title, blockRun = null, settledAccounts = [], sharedHistory = null }, state, ctx) => {
    const group = GROUPS[kind];
    const heading = title || group.title;
    const l = state.ledgerDraft;
    const newForm = l?.newSection === kind && l.month === mKey && l.property === property ? SectionForm({ kind }, ctx) : '';
    const live = !isYearKey(mKey) && !isEventKey(mKey);
    // The block is not part of a month until it is asked for: with nothing in it and nothing being added, it is not
    // drawn at all. The first one is added from the currency header (press and hold, or its row menu).
    const yearlyShared = isYearKey(mKey) && kind === 'settlement'
      && (sharedHistory?.settled?.length || sharedHistory?.ongoing?.length) ? sharedHistory : null;
    if (!sections.length && !newForm && !yearlyShared) return '';
    const open = sections.filter(section => !section._meta.closed);
    const done = sections.filter(section => section._meta.closed);
    // The block's own figures are its sections added up, each only where its own calculations set one.
    const stats = {};
    sections.forEach(section => Object.entries(section._meta.stats || {}).forEach(([field, amount]) => { if (amount !== undefined) stats[field] = (stats[field] || 0) + amount; }));
    const blockOf = section => TypeSection('net', [section], { mKey, property }, state, ctx, false, null, { title: section._meta.id, section: section._meta.id, meta: section._meta });
    // No Add button here: it sat alone on a line of its own above the figures and left the block looking lopsided.
    // A new one is added the way the first one was — hold this block's heading, or the currency header, or their
    // row menus. Merge only appears when there is actually something to merge, so the row is never empty.
    const tools = live && done.length > 1
      ? `<div class="ledger-block-tools"><button type="button" class="mini-btn" data-group-merge="${kind}" data-month="${mKey}" data-property="${property}" title="Bring closed ${ctx.esc(group.one)}s of the same sort together into one"><i class="ti ti-arrow-merge" aria-hidden="true"></i><span>Merge settled (${done.length})</span></button></div>`
      : '';
    const settledKey = ctx.esc([mKey, property, kind, 'settled'].join('|'));
    const yearAccounts = isYearKey(mKey) ? settledAccounts : [];
    const accountHtml = yearAccounts.map(account => {
      const history = account.history.map(item =>
        `<li class="year-settled-event"><time datetime="${ctx.esc(item.date)}">${ctx.esc(ctx.dayLabel(item.date))}</time><span>${ctx.esc(item.description)}</span><strong>${item.amount < 0 ? '−' : '+'}${ctx.fmt(Math.abs(item.amount), property)}</strong></li>`
      ).join('');
      const month = Number(account.date.slice(5, 7)) - 1;
      return `<details class="year-settled-account"><summary><span class="year-settled-name">${ctx.esc(account.description)}</span><small>${global.ExpenseStore.MONTH_NAMES[month]} ${account.date.slice(0, 4)}</small><strong>Settled</strong><i class="ti ti-chevron-down" aria-hidden="true"></i></summary><ol>${history}</ol></details>`;
    }).join('');
    const sharedHistoryGroup = (label, items, status) => {
      const capsules = items.map(series => {
        const history = series.history.map(item => {
          return `<li class="year-shared-event is-${item.kind}"><time datetime="${ctx.esc(item.date)}">${ctx.esc(ctx.dayLabel(item.date))}</time><div><strong>${ctx.esc(item.title)}</strong><small>${ctx.esc(item.detail)}</small></div><b>${ctx.fmt(item.amount, property)}</b></li>`;
        }).join('');
        const balance = Math.abs(Number(series.balance) || 0);
        const balanceLabel = status === 'ongoing'
          ? `${ctx.fmt(balance, property)} ${series.balance < 0 ? 'you owe' : 'owed to you'}`
          : 'Settled';
        const colour = /^#[\da-f]{6}$/i.test(series.colour) ? series.colour : 'var(--brand)';
        const count = series.history.filter(item => item.kind === 'source').length;
        return `<details class="year-shared-capsule" style="--shared-series-color:${colour}"><summary><span class="year-shared-title">${ctx.esc(series.title)}</span><small>${ctx.esc(series.with)} · ${count} expense${count === 1 ? '' : 's'}</small><strong class="is-${status}">${ctx.esc(balanceLabel)}</strong><i class="ti ti-chevron-down" aria-hidden="true"></i></summary><ol>${history}</ol></details>`;
      }).join('');
      return `<section class="year-shared-group is-${status}"><h4>${ctx.esc(label)}<small>${items.length}</small></h4>${capsules || `<p class="ledger-none">${status === 'ongoing' ? 'Nothing is outstanding.' : 'No shared expenses settled yet.'}</p>`}</section>`;
    };
    const sharedHistoryHtml = yearlyShared
      ? `<div class="year-shared-history">${sharedHistoryGroup('So far', yearlyShared.settled || [], 'settled')}${sharedHistoryGroup('Ongoing', yearlyShared.ongoing || [], 'ongoing')}</div>`
      : '';
    const settledCount = done.length + yearAccounts.length;
    const settledHtml = !settledCount ? '' : `<details class="ledger-settled" data-key="${settledKey}"><summary><i class="ti ti-chevron-right" aria-hidden="true"></i><span>Settled</span><small>${settledCount}</small></summary><div>${done.map(blockOf).join('')}${accountHtml}</div></details>`;
    // A settlement block and each settlement show one figure: what it posts to the month, in its own colour.
    // Double-clicking the heading renames the block for this month and currency.
    const e = state.editDraft;
    const renaming = live && e?.kind === 'block' && e.month === mKey && e.property === property && e.block === kind;
    const renameForm = renaming
      ? `<form class="ledger-form cat-rename-form block-rename-form" data-ledger-form="rename-block" data-month="${mKey}" data-property="${property}" data-block="${kind}" novalidate><input name="name" value="${ctx.esc(heading)}" maxlength="40" aria-label="Name for this block" autocomplete="off"><p class="ledger-form-hint" aria-live="polite">Renames this block for this month · leave it empty to go back to “${ctx.esc(group.title)}”</p></form>`
      : '';
    const body = `${renameForm}${newForm}${open.map(blockOf).join('')}${sharedHistoryHtml}${settledHtml}`;
    const settlementNet = blockRun
      ? Number(blockRun.stats?.balance ?? ((blockRun.adds?.income || 0) - (blockRun.adds?.expenses || 0))) || 0
      : sections.reduce((sum, section) =>
        sum + (Number(section._meta.stats?.balance ?? (section._meta.settle?.cashIn - section._meta.settle?.cashOut)) || 0), 0);
    const totalsHtml = kind === 'settlement'
      ? (sections.length ? SettleTotals(settlementNet, property, ctx) : '')
      : Object.keys(stats).length ? SectionTotals(stats, property, ctx) : '';
    const isOpen = Boolean(newForm) || Boolean(renameForm) || body.includes('data-ledger-form=');
    const count = kind === 'settlement' ? '' : `<small class="ledger-group-count">${sections.length}</small>`;
    return `<details class="ledger-type-section is-group is-${kind}" data-type="net" data-group="${kind}" data-key="${ctx.esc([mKey, property, 'group', kind].join('|'))}" ${isOpen ? 'open' : ''}><summary><i class="ti ti-chevron-right ledger-type-caret" aria-hidden="true"></i><strong>${ctx.esc(heading)}</strong>${count}${tools}${totalsHtml}</summary><div>${body || `<p class="ledger-none">${group.empty}</p>`}</div></details>`;
  };

  // Level 2: one currency's panel for a month. Same blueprint for every country; `country._meta.color` drives the tint.
  const CurrencyPanel = (country, { year, monthIndex, mKey: key }, state, ctx) => {
    const property = country._meta.id;
    const mKey = key || ctx.keyOf(year, monthIndex);
    const byType = { income: [], expense: [], net: [] };
    const blocks = [];
    Object.values(country.sections).forEach(section => (section._meta.block ? blocks : byType[section._meta.type]).push(section));
    const m = country._meta;
    const carried = Number(m.carried) || 0;
    const carryFor = type => (type === 'income' ? carried > 0 : carried < 0) ? { amount: Math.abs(carried), from: m.carriedFrom } : null;
    // An event's own section (the first expense section) fills the panel untitled, other expense sections are open blocks
    // under their own names, and an Income block follows for money the event brought in (gifts, refunds…).
    const isEvent = isEventKey(mKey);
    // Only counted postings belong in Income or Expenses. Show-only values remain visible in their own settlement or
    // savings block, but must not be duplicated here.
    const lines = blocks.filter(section => section._meta.type === 'net' && section._meta.adds)
      .flatMap(section => section._meta.adds.lines)
      .filter(line => line.counted);
    // How much of a settlement or a pot the main blocks spell out. A control account posts one figure and keeps its
    // detail in the subsidiary ledger; here the subsidiary ledger is the Settlements block in this same panel, so
    // Income and Expenses carry one line per block, and the settlements themselves are read below, where each already
    // states its own cash and what is outstanding. What each section posts is set in its own setup (how it counts).
    const GROUPS_KINDS = Object.keys(GROUPS);
    // A block only counts for itself once someone has set it up; until then its sections post themselves exactly as
    // they always have, so nothing here changes for a ledger that has never opened a block's setup. Worked out once
    // per block and kept, because the panel asks for it per side.
    const blockRuns = new Map();
    const blockRun = kind => {
      if (blockRuns.has(kind)) return blockRuns.get(kind);
      const stored = m.blockCalcs?.[kind] || null;
      const parts = blocks.filter(section => section._meta.type === 'net' && groupOf(section).kind === kind && section._meta.adds)
        .map(section => ({ name: section._meta.id, stats: section._meta.stats, settle: section._meta.settle, adds: section._meta.adds }));
      const run = stored && parts.length && store()?.runBlockCalc
        ? store().runBlockCalc({ name: blockTitleOf(kind), kind, calc: stored }, parts)
        : null;
      blockRuns.set(kind, run);
      return run;
    };
    // The figures a settlement's own equations read. A section whose equations reshape its posting has no honest split
    // (runCalc leaves parts null rather than invent one), but what went into it is still worth showing — so these are
    // offered as inputs, and the rows say so instead of pretending they add up to the figure above them.
    const sectionByName = new Map(blocks.filter(section => section._meta.type === 'net').map(section => [section._meta.id, section]));
    const inputsOf = name => {
      const section = sectionByName.get(name);
      if (!section) return null;
      const rows = Object.entries(section.categories)
        .map(([label, category]) => ({ label, amount: category._meta.total }))
        .filter(part => part.amount);
      return rows.length ? rows : null;
    };
    const blockTitleOf = kind => m.blockNames?.[kind] || (GROUPS[kind] || GROUPS.settlement).title;
    const balancesFor = type => {
      const own = lines.filter(line => line.type === type && line.amount);
      // One figure per block. Counted and shown-only never go in the same total: one is money the month claims, the
      // other is only being reported, and adding them would say the month holds more than it does.
      const groups = new Map();
      own.forEach(line => {
        const kind = GROUPS[line.kind] ? line.kind : 'settlement';
        if (blockRun(kind)) return; // a block that counts for itself says its own figure below
        const key = `${kind}|${line.counted ? 'counted' : 'shown'}`;
        const group = groups.get(key) || groups.set(key, { label: blockTitleOf(kind), kind, section: null, counted: line.counted, amount: 0, from: [], parts: [] }).get(key);
        group.amount += line.amount;
        group.from.push(line.section);
        // What the one figure is made of: the settlement that sent it, and the subsections its own equations read.
        // Kept so the line can be opened; without it the reader would have to match names against the block below.
        group.parts.push({
          label: line.section, amount: line.amount, section: line.section,
          parts: line.parts || null, inputs: line.parts ? null : inputsOf(line.section)
        });
      });
      // A block with a calculation of its own posts what that works out to, in place of its sections' own figures.
      GROUPS_KINDS.forEach(kind => {
        const run = blockRun(kind);
        (run?.adds.lines || []).filter(line => line.type === type && line.counted && line.amount).forEach(line => {
          groups.set(`${kind}|own|${line.counted ? 'counted' : 'shown'}`, {
            ...line, label: blockTitleOf(kind), kind, section: null,
            from: (line.parts || []).map(part => part.label),
            parts: (line.parts || []).map(part => ({ label: part.label, amount: part.amount, section: part.label, parts: null }))
          });
        });
      });
      return [...groups.values()];
    };
    // Every custom section belongs to one of the two blocks, so the panel holds four at most: Income, Expenses,
    // Settlements, Savings. An event's own sections are drawn as before — an event is not a month.
    const settlements = blocks.filter(section => section._meta.type === 'net' && groupOf(section).kind === 'settlement');
    const savings = blocks.filter(section => section._meta.type === 'net' && groupOf(section).kind === 'savings');
    const other = blocks.filter(section => section._meta.type !== 'net');
    const sections = isEvent
      ? byType.expense.map((section, index) => TypeSection('expense', [section], { mKey, property }, state, ctx, true, null, { title: section._meta.id, section: section._meta.id, bare: index === 0, panel: m.name })).join('')
        + TypeSection('income', byType.income, { mKey, property }, state, ctx, true)
      : TypeSection('income', byType.income, { mKey, property }, state, ctx, false, carryFor('income'), null, balancesFor('income'))
        + TypeSection('expense', byType.expense, { mKey, property }, state, ctx, true, carryFor('expense'), null, balancesFor('expense'))
        + GROUPS_KINDS.map(kind => GroupBlock(kind, blocks.filter(section => section._meta.type === 'net' && groupOf(section).kind === kind), { mKey, property, title: m.blockNames?.[kind], blockRun: blockRun(kind), settledAccounts: m.settledAccounts?.[kind], sharedHistory: m.sharedHistory }, state, ctx)).join('')
        + other.map(section => TypeSection(section._meta.type, [section], { mKey, property }, state, ctx, false, null, { title: section._meta.id, section: section._meta.id, meta: section._meta })).join('');
    // The figures read the way a cash-flow statement does: what comes in, then what goes out, then what is set aside, then where it leaves
    // you. Money in is Income and Borrowed; money out is Expenses and Lent out; set aside is Savings and On hold; Balance closes the line.
    // Each group is told apart by space and a hairline, not by dots.
    const hold = {};
    if (m.holdings) [['saved', 'savings', 'Savings'], ['held', 'held', 'On hold'], ['lent', 'lent', 'Lent out'], ['borrowed', 'borrowed', 'Borrowed']].forEach(([key, kind, label]) => {
      const amount = Number(m.holdings[key]) || 0;
      // A fully settled debt nets to 0 here, so without this it would vanish with no trace of what was paid back.
      // Once there is nothing left owing, the pill switches to showing what was repaid in that period instead of a dash.
      const repaid = key === 'borrowed' ? Number(m.holdings.repaidBorrowed) || 0 : 0;
      const showRepaid = !amount && repaid > 0;
      const value = amount ? ctx.fmt(amount, property) : showRepaid ? ctx.fmt(repaid, property) : '·';
      const title = showRepaid ? `Paid back: ${value}` : `${label}: ${value}`;
      // A ✓ marks it as settled history, not an amount still owed — a tap on a phone never shows the title, so the
      // tag itself has to say that, not just the tooltip.
      const shown = showRepaid ? `✓ ${value}` : value;
      hold[key] = (extra = '') => `<span class="holding ${kind}${amount || showRepaid ? '' : ' is-zero'}${showRepaid ? ' is-repaid' : ''}${extra}" title="${title}" aria-label="${title}">${shown}</span>`;
    });
    const h = key => (hold[key] ? hold[key]() : '');
    const hFirst = key => (hold[key] ? hold[key](' group-start') : '');
    const balanceTitle = isEvent ? 'Net: income minus expenses' : isYearKey(mKey) ? 'Closing balance at year end' : 'Closing balance at month end';
    const totals = `<span class="income" title="Income">${ctx.fmt(m.income, property)}</span>${h('borrowed')}`
      + `<span class="expense group-start" title="Expenses">${ctx.fmt(m.expense, property)}</span>${h('lent')}`
      + `${hFirst('saved')}${h('held')}`
      + `<span class="balance group-start" title="${balanceTitle}">${ctx.fmt(m.closing, property)}</span>`;
    return `<section class="ledger-panel ${m.color}" data-property="${property}" aria-label="${m.name}">
        <header class="ledger-panel-head">
          <h3>${m.code}</h3>
          <div class="ledger-totals">${totals}</div>
        </header>
        <div class="ledger-sections">${sections}</div>
      </section>`;
  };

  // The selected year's tab also opens its settings, so it carries a small settings mark.
  // While the special cards and hashtags page is showing (its button sits beside the tabs), no year tab is chosen.
  // The years, then the special cards and #hashtags as one more tab in the same group.
  const YearTabs = (years, activeYear, special = false) =>
    years.map(value => value === activeYear && !special
      ? `<button type="button" class="year-tab" data-ledger-year="${value}" aria-pressed="true" title="${value} settings">${value}<i class="ti ti-adjustments-horizontal" aria-hidden="true"></i></button>`
      : `<button type="button" class="year-tab" data-ledger-year="${value}" aria-pressed="false" title="Show ${value}">${value}</button>`).join('')
    + `<button type="button" class="year-tab year-tab-special" data-ledger-special aria-pressed="${special ? 'true' : 'false'}" title="${special ? 'Back to the year' : 'Special cards and #hashtags'}" aria-label="Special cards and hashtags"><i class="ti ti-star-filled" aria-hidden="true"></i><i class="ti ti-hash" aria-hidden="true"></i></button>`;

  // Pills next to a closed month's name: In / Out / Bal per currency, or a countdown for upcoming months.
  // With `mKey`, each currency's summary is a button: on a closed month it opens the month with just that currency; on an
  // open one it shows or hides that currency's panel (`shown` lists the currencies whose panels are showing).
  // `slots` (every currency, in order) keeps each currency's figures in the same columns in every month: a currency a
  // month does not have leaves an invisible placeholder of the same width.
  const MonthSummary = (rows, { isFuture, daysAway, mKey = '', shown = null, slots = null }, ctx) => {
    if (isFuture) return `<span class="month-summary"><span class="month-tag">Upcoming · in ${daysAway} ${daysAway === 1 ? 'day' : 'days'}</span></span>`;
    // The short-form suffix (K, L, Cr, M, B) is set apart so it reads as a unit, not a digit.
    const unitTag = text => text.replace(/([A-Za-z]+)$/, '<span class="ms-unit">$1</span>');
    const value = (amount, property, kind, label) => `<span class="ms-kv ${kind}${amount ? '' : ' is-zero'}" title="${ctx.regions[property].code} ${label === 'Bal' ? 'closing balance' : label === 'In' ? 'income' : 'expenses'} ${ctx.fmt(amount, property)}">${amount || label === 'Bal' ? unitTag(ctx.compact(amount, property)) : '·'}</span>`;
    // A debt that is fully repaid nets to 0, so without `repaid` the tag would show nothing where it once showed what
    // was owed — the repayment itself would be invisible. Once there is nothing left owing, the tag falls back to
    // showing what was repaid in that period instead of the usual dash.
    const holding = (amount, property, kind, label, repaid = 0) => {
      const showRepaid = !amount && repaid > 0;
      const shown = amount || (showRepaid ? repaid : 0);
      const title = showRepaid ? `${ctx.regions[property].code} paid back ${ctx.fmt(repaid, property)}` : `${ctx.regions[property].code} ${label} ${ctx.fmt(amount, property)}`;
      // A ✓ marks it as settled history, not an amount still owed — a tap on a phone never shows the title, so the
      // tag itself has to say that, not just the tooltip.
      const text = shown ? `${showRepaid ? '✓ ' : ''}${unitTag(ctx.compact(shown, property))}` : '·';
      return `<span class="ms-kv is-holding ${kind}${amount || showRepaid ? '' : ' is-zero'}${showRepaid ? ' is-repaid' : ''}" aria-label="${title}" title="${title}">${text}</span>`;
    };
    const ordered = slots ? slots.map(property => rows.find(row => row.property === property) || { property, placeholder: true }) : rows;
    while (ordered.length && ordered[ordered.length - 1].placeholder) ordered.pop(); // nothing to line up after the last
    return `<span class="month-summary">${ordered.map(({ property, income, expense, balance, saved, held, lent, borrowed, repaidBorrowed, placeholder }) => {
        if (placeholder) return `<span class="month-tag ms-cur is-placeholder has-holdings" aria-hidden="true"></span>`;
        // Same order as the currency heading: in (Income, Borrowed), out (Expenses, Lent out), set aside (Savings, On hold), then Balance.
        const gap = html => html.replace('class="ms-kv ', 'class="ms-kv is-gap ');
        const body = `<span class="ms-code">${ctx.regions[property].code}</span>${value(income, property, 'income', 'In')}${holding(borrowed || 0, property, 'borrowed', 'borrowed', repaidBorrowed || 0)}`
          + gap(value(expense, property, 'expense', 'Out')) + holding(lent || 0, property, 'lent', 'lent out')
          + gap(holding(saved || 0, property, 'savings', 'savings')) + holding(held || 0, property, 'held', 'on hold')
          + gap(value(balance, property, 'balance', 'Bal'));
        if (!mKey) return `<span class="month-tag ms-cur ${ctx.regions[property].color}">${body}</span>`;
        const on = Boolean(shown?.includes(property));
        const tip = shown ? `${on ? 'Hide' : 'Show'} ${ctx.regions[property].code}` : `Open with ${ctx.regions[property].code} only`;
        return `<button type="button" class="month-tag ms-cur ${ctx.regions[property].color}" data-month-currency="${property}" data-month="${mKey}" aria-pressed="${on}" title="${tip}">${body}</button>`;
      }).join('')}</span>`;
  };

  // Month row: header always, currency panels only while open (closed months stay cheap).
  // The year card (isYear) leads the list: the year's months as one ledger.
  const MonthBlock = ({ mKey, label, name, open, isNow, isFuture, isEmpty, isEvent, isYear, summaryHtml, panelsHtml, single }) =>
    `<section class="month-block${open ? ' is-open' : ''}${isNow ? ' is-now' : ''}${isFuture ? ' is-future' : ''}${isEmpty ? ' is-empty' : ''}${isEvent ? ' is-event' : ''}${isYear ? ' is-year' : ''}" data-month-key="${mKey}" aria-label="${label}">
        <header class="month-ledger-head">
          <h2><button type="button" class="month-name" data-toggle-month="${mKey}" aria-expanded="${open}" aria-controls="month-body-${mKey}" title="${open ? 'Hide' : 'Show'} ${label} · right-click for ${isEvent || isYear ? 'year' : 'month'} settings">${isEvent ? '<i class="ti ti-star-filled month-name-star" aria-hidden="true"></i>' : ''}${isYear ? '<i class="ti ti-calendar-stats month-name-star" aria-hidden="true"></i>' : ''}${name}</button></h2>
          ${summaryHtml}
        </header>
        ${open ? `<div class="ledger-panels${single ? ' is-single' : ''}" id="month-body-${mKey}">${panelsHtml}</div>` : ''}
      </section>`;

  const MonthGroup = (title, count, blocksHtml, unit = 'months') =>
    `<div class="month-group"><p class="month-group-label"><span>${title}</span>${count > 1 ? `<small>${count} ${unit}</small>` : ''}</p>${blocksHtml}</div>`;

  global.LedgerBlueprints = { DIRECT_SUBSECTION, SortHint, SectionRuleFields, SplitMark, AllocMark, PurposeMark, SORT_LABELS, GROUPS, ROLE_CHOICES, StatusCapsule, AboutMark, AboutTags, StateCapsule, SettleTotals, EntryForm, SubEntryForm, EditEntryForm, SubsectionForm, SectionForm, SubEntryRow, EntryRow, CategoryBlock, TypeSection, GroupBlock, CurrencyPanel, YearTabs, MonthSummary, MonthBlock, MonthGroup };
})(typeof globalThis !== 'undefined' ? globalThis : window);
