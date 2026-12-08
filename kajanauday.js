const STORAGE_KEY = 'kajanauday-static-demo-v1';
    // How much of the ledger this device may keep offline.
    const OFFLINE_BUDGET = 200 * 1024 * 1024;
    // The app's own files are kept on the device too (sw.js), so it opens with no connection; the ledger's data is kept
    // separately, by offline-store.js.
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => navigator.serviceWorker.register(new URL('../sw.js', document.baseURI)).catch(error => console.warn('The app cannot be kept on this device.', error)));
    }
    // Data now lives in Firebase; drop what older builds kept in this browser.
    try { [STORAGE_KEY, `${STORAGE_KEY}-year-settings`, `${STORAGE_KEY}-view`].forEach(key => localStorage.removeItem(key)); } catch (error) { /* Nothing to clean up. */ }
    // Signed in means a Firebase Auth session (see firebase-auth.js), for this tab or kept on this device; without one,
    // back to the sign-in page.
    const LOGIN_PAGE = '../kajanauday-vertical.html';
    (async () => {
    const authSession = window.FamilyAuth ? await FamilyAuth.restore() : null;
    if (!authSession) return window.location.replace(LOGIN_PAGE);
    // View-only accounts: everything can be seen, nothing can be changed. The store itself cannot write,
    // and every way into editing below stops with a short note instead. Database rules enforce the same on the server.
    const isViewer = authSession.role === 'viewer';
    if (isViewer) document.documentElement.classList.add('is-viewer');
    let store;
    // This device and Firebase (see "Sync markers and panel"); set up before the store opens, which already reports.
    // pending: paths changed here and not in Firebase yet; outdated: nodes kept here that Firebase has newer; newer: the
    // paths written elsewhere; busy: a sync in progress; needsRefresh: the page shows something Firebase has changed.
    const syncState = { pending: [], outdated: [], newer: [], kept: 0, bytes: 0, offline: false, error: null, checkedAt: null, mirroredAt: null, busy: null, needsRefresh: false };
    let syncNow = () => Promise.resolve();
    try {
      // Every request carries the signed-in user's ID token; a session Firebase no longer accepts goes back to sign-in.
      const auth = () => FamilyAuth.token().catch(error => {
        if (error.code === 'signed-out') window.location.replace(LOGIN_PAGE);
        throw error;
      });
      // The copy of the ledger kept on this device: the app opens and takes new entries with no connection, and what was
      // added offline goes out as soon as there is one. Without it (a private window, say) the app runs online-only.
      const vault = window.OfflineVault ? await OfflineVault.open({ budget: OFFLINE_BUDGET }) : null;
      const offline = vault ? { vault, deviceId: deviceId(), onState: setSyncStatus, onConflict: askAboutConflict } : null;
      store = await ExpenseStore.open({ databaseURL: FIREBASE_CONFIG.databaseURL, root: FIREBASE_ROOT, readOnly: isViewer, auth, offline });
    } catch (error) {
      console.error('Could not load data from Firebase.', error);
      setSaveStatus('load-error');
      return;
    }
    // Currencies, years and months all come from Firebase; entries are fetched per month as they are needed.
    const regions = store.currencies;
    const { MONTH_NAMES } = ExpenseStore;
    const transactions = store.transactions;
    // Start on the remembered month, else today's, else the newest month Firebase has.
    let currentMonth = (() => {
      const today = new Date();
      const savedMonth = sessionStorage.getItem(`${STORAGE_KEY}-month`);
      if (savedMonth && /^\d{4}-\d{2}$/.test(savedMonth)) {
        const [year, month] = savedMonth.split('-').map(Number);
        if (store.monthNode(year, month - 1)) return new Date(year, month - 1, 1);
      }
      if (store.monthNode(today.getFullYear(), today.getMonth())) return new Date(today.getFullYear(), today.getMonth(), 1);
      const latest = Number(store.yearIds().pop());
      return latest ? new Date(latest, latest < today.getFullYear() ? 11 : 0, 1) : new Date(today.getFullYear(), today.getMonth(), 1);
    })();
    let toastTimer;

    function saveTransactions() {
      store.syncRepayFlags();
      trackSave(store.saveTransactions());
    }

    const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    // ---- Money that sits somewhere and comes back: each source entry has its own running balance --------------------
    const CLOSE_TEXT = {
      savings: { title: 'Update savings', menu: 'Record withdrawal…', hint: 'for this savings entry', amount: 'Amount withdrawn', role: 'save', transaction: 'Withdrawal for', addition: 'Added to savings', extraType: 'income', extraLabel: 'Interest or gain' },
      hold: { title: 'Update held money', menu: 'Record refund…', hint: 'for this held amount', amount: 'Amount you got back', role: 'hold', transaction: 'Refund for', addition: 'Additional amount on hold', extraType: 'income', extraLabel: 'Extra returned' },
      lent: { title: 'Update lending', menu: 'Record repayment…', hint: 'for this amount lent', amount: 'Amount they paid back', role: 'lend', transaction: 'Repaid for', addition: 'Additional lending', extraType: 'income', extraLabel: 'Interest earned' },
      borrowed: { title: 'Update borrowing', menu: 'Record repayment…', hint: 'for this borrowed amount', amount: 'Amount you paid back', role: 'borrow', transaction: 'Repaid for', addition: 'Additional borrowing', extraType: 'expense', extraLabel: 'Interest paid' }
    };
    const closeState = { moneyId: '', link: '', sourceDate: '', sourceDescription: '', sourceSection: '', sourceCategory: '', kind: '', property: '', balance: 0 };
    const moneyRoleForKind = Object.fromEntries(Object.entries(CLOSE_TEXT).map(([kind, text]) => [kind, text.role]));
    const sourceOfMoneyId = moneyId => transactions.find(item => !item.parentId && item.moneyId === moneyId && !item.moneyRef) || null;
    function moneyBalance(moneyId, property, kind, throughDate = '9999-12-31') {
      return ExpenseStore.linkedMoneyBalance(
        moneyId, kind, transactions.filter(item => item.property === property), item => store.entryTotal(item.id), throughDate
      );
    }
    function linkLegacyMoneyItems(moneyId, source, kind, link, property) {
      const locations = store.linkedSections(link, property);
      const locationKeys = new Set(locations.map(({ year, monthIndex, section }) => `${keyOf(year, monthIndex)}|${section.name}`));
      const linked = transactions.filter(item => !item.parentId && item.property === property
        && locationKeys.has(`${item.date.slice(0, 7)}|${item.section}`));
      const sections = new Map(locations.map(({ year, monthIndex, section }) => [`${keyOf(year, monthIndex)}|${section.name}`, section]));
      const roleOf = item => item.moneyRole || ExpenseStore.subsectionRole(
        sections.get(`${item.date.slice(0, 7)}|${item.section}`), item.category
      );
      const sourceRole = CLOSE_TEXT[kind].role;
      const accountingRoles = {
        savings: new Set(['save', 'return']),
        hold: new Set(['hold', 'kept']),
        lent: new Set(['lend', 'earned', 'writeoff']),
        borrowed: new Set(['borrow', 'charged'])
      }[kind];
      const legacy = linked.filter(item => !item.moneyId && accountingRoles.has(roleOf(item))
        && (roleOf(item) !== sourceRole || Number(item.amount) < 0));
      if (!legacy.length) return true;
      const origins = linked.filter(item => !item.moneyRef && roleOf(item) === sourceRole && Number(item.amount) > 0);
      if (origins.length !== 1 || origins[0].id !== source.id) return false;
      legacy.forEach(item => {
        item.moneyId = moneyId;
        item.moneyRole = roleOf(item);
        item.moneyRef = { date: source.date, description: source.description, section: source.section, category: source.category };
      });
      return true;
    }
    function syncHoldIncome(item) {
      if (item.type !== 'net' || item.moneyRole !== 'hold') return;
      const existing = item.moneyFlowKey
        ? transactions.find(row => row !== item && row.moneyFlowKey === item.moneyFlowKey && row.type === 'income')
        : null;
      if (!(Number(item.amount) < 0) || item.description.startsWith('Closed remainder for')) {
        if (existing) transactions.splice(transactions.indexOf(existing), 1);
        delete item.moneyFlowKey;
        return;
      }
      const key = item.moneyFlowKey || newSharedKey('hf');
      item.moneyFlowKey = key;
      const [year, monthIndex] = yearMonthOf(item.date.slice(0, 7));
      const sections = store.ownSections(year, monthIndex, item.property);
      let section = sections.find(row => row.type === 'income');
      if (!section) sections.push(section = { name: 'Income', type: 'income', subsections: [] });
      const category = 'On hold';
      if (!section.subsections.includes(category)) section.subsections.push(category);
      const fields = {
        id: existing?.id || newRowId(),
        type: 'income',
        property: item.property,
        date: item.date,
        section: section.name,
        category,
        description: `Returned from hold: ${item.description}`,
        place: '',
        amount: Math.abs(Number(item.amount)),
        moneyFlowKey: key,
        ...(item.moneyPaymentId ? { moneyPaymentId: item.moneyPaymentId } : {})
      };
      if (existing) Object.assign(existing, fields);
      else transactions.push(fields);
      trackSave(store.saveMonthSections(year, monthIndex, item.property, sections));
    }
    async function openCloseDialog(mKey, property, entryId, kind, targetMonth = mKey, how = 'less', moreIds = [], where = null, targetDate = '') {
      if (isViewer) return viewOnly();
      if (!CLOSE_TEXT[kind]) return;
      const scope = panelScope(mKey, property);
      const source = transactions.find(item => item.id === entryId && !item.parentId);
      const section = source && scope.own().find(item => item.type === 'net' && item.name === source.section);
      if (!source || !section || source.moneyRef) return showToast('Could not find the original entry here.');
      const sourceRole = source.moneyRole || ExpenseStore.subsectionRole(section, source.category);
      if (sourceRole !== CLOSE_TEXT[kind].role || store.entryTotal(source.id) <= 0) {
        return showToast('Only a positive original savings, hold, lending, or borrowing entry can be repaid.');
      }
      source.moneyRole = CLOSE_TEXT[kind].role;
      if (!section.link) section.link = newSharedKey('lk');
      scope.save();
      try {
        await Promise.all(store.linkedSections(section.link, property).map(({ year, monthIndex }) => store.ensureMonth(year, monthIndex)));
      } catch (error) { return showToast('Could not load every month this is in. Try again.'); }
      const moneyId = source.moneyId || newSharedKey('ml');
      if (!linkLegacyMoneyItems(moneyId, source, kind, section.link, property)) {
        return showToast('This section has older repayments shared by multiple original entries. They were left unchanged; start repayments on an unambiguous entry or separate the entries first.');
      }
      source.moneyId = moneyId;
      if (kind === 'hold') {
        transactions.filter(item => item.moneyId === moneyId && item.moneyRef && item.moneyRole === 'hold'
          && Number(item.amount) < 0 && !item.description.startsWith('Closed remainder for')).forEach(syncHoldIncome);
      }
      saveTransactions();
      const targetCutoff = targetDate || `${targetMonth}-31`;
      const balance = moneyBalance(source.moneyId, property, kind, targetCutoff);
      if (balance <= 0 && how !== 'more') return showToast(`Nothing remains open for “${source.description}”.`);
      Object.assign(closeState, {
        moneyId: source.moneyId, link: section.link, sourceDate: source.date, sourceDescription: source.description,
        sourceSection: source.section, sourceCategory: source.category, kind, property, balance, how, where
      });
      // The other entries chosen with it (the same section): each is made ready the same way and kept in order.
      closeState.sources = [{ moneyId: source.moneyId, link: section.link, sourceDate: source.date, sourceDescription: source.description, sourceSection: source.section, sourceCategory: source.category, balance }];
      for (const id of moreIds) {
        const other = transactions.find(item => item.id === id && !item.parentId);
        const otherScope = other && panelScope(other.date.slice(0, 7), property);
        const otherSection = other && otherScope.own().find(item => item.type === 'net' && item.name === other.section);
        if (!other || !otherSection || other.moneyRef) continue;
        other.moneyRole = CLOSE_TEXT[kind].role;
        if (!otherSection.link) otherSection.link = section.link;
        otherScope.save();
        const otherMoney = other.moneyId || newSharedKey('ml');
        if (!linkLegacyMoneyItems(otherMoney, other, kind, otherSection.link, property)) continue;
        other.moneyId = otherMoney;
        const otherBalance = moneyBalance(otherMoney, property, kind, targetCutoff);
        if (otherBalance > 0) closeState.sources.push({ moneyId: otherMoney, link: otherSection.link, sourceDate: other.date, sourceDescription: other.description, sourceSection: other.section, sourceCategory: other.category, balance: otherBalance });
      }
      saveTransactions();
      const text = CLOSE_TEXT[kind];
      const form = document.querySelector('#close-form');
      const today = new Date();
      const [targetYear, targetMonthIndex] = yearMonthOf(targetMonth);
      const day = Math.min(today.getDate(), new Date(targetYear, targetMonthIndex + 1, 0).getDate());
      form.elements.date.value = targetDate || `${targetMonth}-${String(day).padStart(2, '0')}`;
      const openTotal = closeState.sources.reduce((sum, row) => sum + row.balance, 0);
      form.elements.paymentMode.value = how === 'more' ? 'partial' : 'full';
      form.elements.remainderTreatment.value = 'carry';
      form.elements.amount.value = how === 'more' ? '' : exactMoney(openTotal, property);
      form.elements.amount.disabled = how !== 'more';
      form.elements.label.value = source.description;
      document.querySelector('#close-title').textContent = closeState.sources.length > 1 ? `${LINK_WORDS[kind][how]}: ${source.section}` : `${LINK_WORDS[kind][how]}: ${source.description}`;
      document.querySelector('#close-where').textContent = `${regions[property]?.code || property} · ${closeState.sources.length > 1 ? `${closeState.sources.length} entries` : source.description}`;
      document.querySelector('#close-amount-label').textContent = how === 'more' ? `Amount to add (${LINK_WORDS[kind].more.toLowerCase()})` : text.amount;
      document.querySelector('#close-payment-choice').hidden = how === 'more';
      document.querySelector('#close-remainder-choice').hidden = how === 'more' || form.elements.paymentMode.value === 'full';
      document.querySelector('#close-current-label').textContent = kind === 'borrowed' ? 'Record forgiven remainder as income this month' : kind === 'savings' ? 'Record lost remainder this month' : 'Record the remainder as an expense this month';
      document.querySelector('#close-origin-label').textContent = kind === 'borrowed' ? 'Record forgiven remainder as income in the original month' : kind === 'savings' ? 'Record lost remainder in the original month' : 'Record the remainder as an expense in the original month';
      const destination = where ? ` It will be recorded in “${where.section}”.` : '';
      document.querySelector('#close-open').textContent = how === 'more'
        ? `Still open on “${source.description}”: ${formatMoney(balance, property)}. The amount you enter is added to it.${destination}`
        : `Still open: ${formatMoney(openTotal, property)}${closeState.sources.length > 1 ? ` across ${closeState.sources.length} entries, taken oldest first` : ''}. Choose full payment or enter a part payment. For a part payment, you can carry the remainder forward or close it in this month or its original month.${destination}`;
      document.querySelector('#close-error').hidden = true;
      document.querySelector('#close-dialog').showModal();
      form.elements.amount.focus();
    }
    const MONEY_SOURCE_ROLES = {
      savings: { source: 'save', other: new Set(['return']) },
      hold: { source: 'hold', other: new Set(['kept']) },
      lent: { source: 'lend', other: new Set(['earned', 'writeoff']) },
      borrowed: { source: 'borrow', other: new Set(['charged']) }
    };
    function unlinkedMoneyBalance(source, kind, section, throughDate) {
      const amount = Math.max(0, store.entryTotal(source.id));
      if (!section?.link) return amount;
      const locations = store.linkedSections(section.link, source.property)
        .filter(location => `${keyOf(location.year, location.monthIndex)}-31` <= throughDate);
      const locationKeys = new Set(locations.map(location => `${keyOf(location.year, location.monthIndex)}|${location.section.name}`));
      const linked = transactions.filter(item => !item.parentId && !item.moneyId && !item.moneyRef
        && item.property === source.property && item.date <= throughDate
        && locationKeys.has(`${item.date.slice(0, 7)}|${item.section}`));
      const accounting = MONEY_SOURCE_ROLES[kind];
      const roleOf = item => {
        const owner = locations.find(location => keyOf(location.year, location.monthIndex) === item.date.slice(0, 7)
          && location.section.name === item.section)?.section;
        return item.moneyRole || ExpenseStore.subsectionRole(owner, item.category);
      };
      const origins = linked.filter(item => roleOf(item) === accounting.source && store.entryTotal(item.id) > 0);
      if (origins.length !== 1 || origins[0].id !== source.id) return amount;
      const legacyRows = linked.filter(item => roleOf(item) === accounting.source || accounting.other.has(roleOf(item)))
        .map(item => ({ ...item, moneyId: 'legacy-preview', moneyRole: roleOf(item) }));
      return ExpenseStore.linkedMoneyBalance('legacy-preview', kind, legacyRows, item => store.entryTotal(item.id));
    }
    // Every open loan, hold or saving, each with two ways to touch it: take from it (repay, get back, withdraw) or add to it (borrow more,
    // give more). The entry is written for you in the same section and subsection as the original, so each one is followed on its own.
    const LINK_WORDS = {
      borrowed: { less: 'Repaying', more: 'Borrowing more' }, lent: { less: 'Getting back', more: 'Giving more' },
      hold: { less: 'Got back', more: 'Held more' }, savings: { less: 'Withdrawn', more: 'Saving more' }
    };
    async function openMoneyPicker(mKey, property, options = {}) {
      if (isViewer) return viewOnly();
      const [targetYear, targetMonthIndex] = yearMonthOf(mKey);
      const { kind: onlyKind = '', how = '', where = null, targetDate = '', selection = null, global = false } = options;
      if (onlyKind && !CLOSE_TEXT[onlyKind]) return showToast('Choose a valid money type.');
      const cutoff = targetDate || `${mKey}-31`;
      const locations = [];
      store.yearIds().forEach(year => {
        if (Number(year) > targetYear) return;
        const lastMonth = Number(year) === targetYear ? targetMonthIndex : 11;
        for (let monthIndex = 0; monthIndex <= lastMonth; monthIndex++) {
          store.sections(year, monthIndex, property).forEach(section => {
            const kind = ExpenseStore.sectionKind(section);
            if (section.type === 'net' && MONEY_SOURCE_ROLES[kind] && (!onlyKind || kind === onlyKind)) locations.push({ year: Number(year), monthIndex, section, kind });
          });
        }
      });
      try {
        await Promise.all([...new Map(locations.map(location => [
          keyOf(location.year, location.monthIndex), [location.year, location.monthIndex]
        ])).values()].map(([year, monthIndex]) => store.ensureMonth(year, monthIndex)));
      } catch (error) {
        console.error('Could not load open savings, holds, or loans.', error);
        return showToast('Could not load all outstanding amounts. Try again.');
      }
      const locationByKey = new Map(locations.map(location => [
        `${keyOf(location.year, location.monthIndex)}|${location.section.name}`, location
      ]));
      const sources = transactions.filter(item => !item.parentId && !item.eventId && !item.moneyRef && item.property === property
        && item.type === 'net' && item.date <= cutoff && locationByKey.has(`${item.date.slice(0, 7)}|${item.section}`))
        .map(source => {
          const location = locationByKey.get(`${source.date.slice(0, 7)}|${source.section}`);
          const kind = location.kind;
          const role = source.moneyRole || ExpenseStore.subsectionRole(location.section, source.category);
          if (role !== MONEY_SOURCE_ROLES[kind].source || store.entryTotal(source.id) <= 0) return null;
          const balance = source.moneyId
            ? moneyBalance(source.moneyId, property, kind, cutoff)
            : unlinkedMoneyBalance(source, kind, location.section, cutoff);
          return balance > 0 || how === 'more' ? { source, kind, balance, location } : null;
        }).filter(Boolean).sort((a, b) => a.source.date.localeCompare(b.source.date)
          || a.source.description.localeCompare(b.source.description));
      const list = document.querySelector('#money-picker-list');
      // The list follows the month hierarchy. Contextually selected section, subsection, or entry targets start checked; global actions
      // can include more entries or sections before their amounts are allocated oldest first.
      const selectedByContext = source => Boolean(selection
        && (!selection.section || source.section === selection.section)
        && (!selection.category || source.category === selection.category)
        && (!selection.entryId || source.id === selection.entryId));
      const BLOCK_ORDER = ['savings', 'hold', 'lent', 'borrowed'];   // the order the month draws them in
      const firstOpen = BLOCK_ORDER.find(kind => sources.some(item => item.kind === kind));
      const groups = BLOCK_ORDER.filter(kind => !onlyKind || kind === onlyKind).map(kind => {
        const entries = sources.filter(item => item.kind === kind);
        const title = window.LedgerBlueprints.GROUPS[kind].title;
        const blockTotal = entries.reduce((sum, item) => sum + item.balance, 0);
        const sections = new Map();
        entries.forEach(item => {
          const key = `${item.source.section}|${item.location?.section?.link || ''}`;
          (sections.get(key) || sections.set(key, { name: item.source.section, rows: [] }).get(key)).rows.push(item);
        });
        const body = entries.length ? [...sections.values()].map(group => {
          const total = group.rows.reduce((sum, row) => sum + row.balance, 0);
          const categories = new Map();
          group.rows.forEach(row => {
            if (!categories.has(row.source.category)) categories.set(row.source.category, []);
            categories.get(row.source.category).push(row);
          });
          const sectionChecked = group.rows.every(row => selectedByContext(row.source));
          const rows = [...categories].map(([category, categoryRows]) => {
            const subsectionChecked = categoryRows.every(row => selectedByContext(row.source));
            return `<div class="mp-subsection" data-money-subsection>
              <label class="mp-subsection-head"><input type="checkbox" data-money-sub-all aria-label="Every entry in ${escapeHtml(category)}"${subsectionChecked ? ' checked' : ''}><strong>${escapeHtml(category)}</strong><em>${formatMoney(categoryRows.reduce((sum, row) => sum + row.balance, 0), property)}</em></label>
              <div class="mp-rows">${categoryRows.map(({ source, balance }) => `<label class="mp-row"><input type="checkbox" value="${escapeHtml(source.id)}"${selectedByContext(source) ? ' checked' : ''}><time>${escapeHtml(source.date.slice(8))} ${SHORT_MONTHS[Number(source.date.slice(5, 7)) - 1]}</time><span><b>${escapeHtml(source.description)}</b></span><em>${formatMoney(balance, property)}</em></label>`).join('')}</div>
            </div>`;
          }).join('');
          return `<div class="mp-section" data-money-section data-money-pick-kind="${kind}">
            <label class="mp-section-head"><input type="checkbox" data-money-all aria-label="Every entry of ${escapeHtml(group.name)}"${sectionChecked ? ' checked' : ''}><strong>${escapeHtml(group.name)}</strong><em>${formatMoney(total, property)}</em></label>
            ${rows}
            ${global ? '' : `<div class="mp-actions">${(how ? [how] : ['less', 'more']).map(action => `<button type="button" class="quiet-button" data-money-how="${action}" data-money-pick-kind="${kind}">${LINK_WORDS[kind][action]}</button>`).join('')}</div>`}
          </div>`;
        }).join('') : '<p class="mp-none">Nothing open.</p>';
        return `<details class="mp-block is-${kind}${entries.length ? '' : ' is-empty'}"${kind === firstOpen ? ' open' : ''}><summary><i class="ti ti-chevron-right" aria-hidden="true"></i><strong>${escapeHtml(title)}</strong><span class="mp-count">${entries.length}</span><em class="mp-total">${entries.length ? formatMoney(blockTotal, property) : '·'}</em></summary>${body}</details>`;
      }).join('');
      const globalActions = global && sources.length
        ? `<div class="mp-actions mp-global-actions">${(how ? [how] : ['less', 'more']).map(action => `<button type="button" class="quiet-button" data-money-how-global="${action}" data-money-pick-kind="${onlyKind}">${LINK_WORDS[onlyKind][action]}</button>`).join('')}</div>`
        : '';
      list.innerHTML = (sources.length ? groups + globalActions : `<p class="ledger-none">No open ${onlyKind ? window.LedgerBlueprints.GROUPS[onlyKind].title.toLowerCase() : 'savings, holds, lending, or borrowing'} found through ${cutoff}.</p>`);
      document.querySelector('#money-picker-where').textContent = `${regions[property]?.code || property} · recording in ${monthLabel(new Date(targetYear, targetMonthIndex, 1))}`;
      const dialog = document.querySelector('#money-picker-dialog');
      dialog.dataset.targetMonth = mKey;
      dialog.dataset.moneyWhere = where ? JSON.stringify(where) : '';
      dialog.dataset.targetDate = targetDate;
      dialog.dataset.moneySelectionRequired = String(Boolean(selection));
      document.querySelector('#money-picker-hint').textContent = global
        ? 'Choose one or more entries to link to this payment; amounts allocate oldest first. To add more, choose exactly one entry.'
        : 'Choose the original amount to update. Tick one or more entries; with none ticked, the action applies to the whole section.';
      dialog.showModal();
    }
    // Records money moving on one original (or on several chosen together, oldest first): what came back, or what was added. `state` is
    // what the dialog (closeState) or the money page builds: { moneyId, link, sourceDate, sourceDescription, sourceSection, sourceCategory,
    // kind, property, sources? }. `amount` is minor units, above zero; `how` is 'less' (take from the balance) or 'more' (add to it);
    // `where` ({ section, category }) puts the main entry in a section of that kind of the caller's choosing instead of the section's own
    // entries. A closed remainder is linked on the actual payment date, while its income/expense is attributed to the selected month.
    // Returns { error } or { message }.
    async function writeMoney(state, { date, amount, how = 'less', label = '', remainderTreatment = 'carry', where = null }) {
      const { moneyId, link, sourceDate, sourceDescription, sourceSection, kind, property } = state;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return { error: 'Pick the date it happened.' };
      const [dateYear, dateMonth, dateDay] = date.split('-').map(Number);
      const checkedDate = new Date(dateYear, dateMonth - 1, dateDay);
      if (checkedDate.getFullYear() !== dateYear || checkedDate.getMonth() !== dateMonth - 1 || checkedDate.getDate() !== dateDay) return { error: 'Pick a valid date.' };
      if (!Number.isFinite(amount) || amount < 1) return { error: 'Enter an amount of at least one minor currency unit.' };
      const year = dateYear;
      const monthIndex = dateMonth - 1;
      if (!store.year(year)) return { error: `${year} is not set up yet. Set it up in Year settings first.` };
      try { await store.ensureMonth(year, monthIndex); } catch (problem) { return { error: 'Could not load that month. Try again.' }; }
      const source = sourceOfMoneyId(moneyId);
      if (!source || source.date !== sourceDate || source.property !== property) return { error: 'The original entry could not be found. Reload and try again.' };
      if (date < sourceDate) return { error: 'The repayment or return cannot be dated before the original entry.' };
      const direct = window.LedgerBlueprints.DIRECT_SUBSECTION;
      const role = CLOSE_TEXT[kind].role;
      const ref = { date: sourceDate, description: sourceDescription, section: sourceSection, category: state.sourceCategory };
      // The section the main entry goes in: the one chosen, else this series' own section in that month (made if need be).
      const homeSection = (sections, sourceSectionName = sourceSection) => {
        if (where?.section && !where?.perSource) {
          const named = sections.find(item => item.type === 'net' && item.name === where.section);
          if (named) {
            if (ExpenseStore.sectionKind(named) !== kind) return { error: `“${named.name}” is not a ${(window.LedgerBlueprints.GROUPS[kind] || {}).one || kind} section.` };
            if (named.closed && named.autoClosed) {
              delete named.closed; delete named.closedOn; delete named.autoClosed;
            } else if (named.closed) return { error: `“${named.name}” is closed. Reopen it to add to it.` };
            return { section: named };
          }
          if (sections.some(item => item.name === where.section)) return { error: `That month already has a different section called “${where.section}”.` };
          const made = { name: where.section, type: 'net', kind, block: true, subsections: [], roles: {}, calc: ExpenseStore.defaultCalc(kind) };
          sections.push(made);
          return { section: made };
        }
        // This series' own section in that month; else the month's section of the same name and kind, even one another series' link runs through
        // (several originals share one section, and what ties an entry to its series is its moneyId, not the section); else a new one.
        let section = (!where?.perSource && sections.find(item => item.type === 'net' && item.link === link))
          || sections.find(item => item.type === 'net' && item.name === sourceSectionName && ExpenseStore.sectionKind(item) === kind);
        if (!section && sections.some(item => item.name === sourceSectionName)) return { error: `That month already has a different section called “${sourceSectionName}”. Rename one of them first.` };
        if (!section) sections.push(section = { name: sourceSectionName, type: 'net', kind, block: true, subsections: [], roles: {}, calc: ExpenseStore.defaultCalc(kind) });
        if (!section.link) section.link = link;
        return { section };
      };
      const sections = store.ownSections(year, monthIndex, property);
      if (how === 'more') {
        const home = homeSection(sections);
        if (home.error) return home;
        const category = where?.category ? ExpenseStore.safeKey(where.category) : direct;
        if (!home.section.subsections.includes(category)) home.section.subsections.push(category);
        (home.section.roles ||= {})[category] = role;
        transactions.push({ id: newRowId(), property, date, section: home.section.name, category, description: label || sourceDescription, place: '', amount, type: 'net', moneyId, moneyRole: role, moneyRef: ref });
        trackSave(store.saveMonthSections(year, monthIndex, property, sections));
        saveTransactions();
        return { message: `Added ${formatMoney(amount, property)} to “${sourceDescription}”; future balances include it.` };
      }
      // Money taken from the chosen entries together, oldest first, whatever way it first came: 60K then 40K against two 50K entries is
      // 50K off the first, 10K off the second, then the rest off the second. Each part is written in the section's own entries.
      const chosen = state.sources?.length ? state.sources : [{ moneyId, link, sourceDate, sourceDescription, sourceSection, sourceCategory: state.sourceCategory }];
      const pool = chosen.filter(src => date >= src.sourceDate)
        .map(src => ({ ...src, balance: moneyBalance(src.moneyId, property, kind, date) })).filter(src => src.balance > 0);
      if (!pool.length) return { error: 'Nothing remains open on the chosen entries at that date.' };
      const poolBalance = pool.reduce((sum, src) => sum + src.balance, 0);
      const extraAmount = Math.max(0, amount - poolBalance);
      const extra = extraAmount ? { amount: extraAmount, type: CLOSE_TEXT[kind].extraType, label: CLOSE_TEXT[kind].extraLabel } : null;
      const extraSection = extra && sections.find(item => item.type === extra.type && !item.closed && item.subsections?.length);
      if (extra && !extraSection) return { error: `Add an ${extra.type} section with a subsection in that month first, so the extra amount has somewhere to go.` };
      const home = homeSection(sections);
      if (home.error) return home;
      const section = home.section;
      const isClosing = remainderTreatment === 'current' || remainderTreatment === 'origin';
      let paymentLeft = Math.min(amount, poolBalance);
      const allocations = pool.map(src => {
        const paid = Math.min(paymentLeft, src.balance);
        paymentLeft -= paid;
        const destination = where?.perSource ? homeSection(sections, src.sourceSection) : { section };
        if (destination.error) return { source: src, paid, remaining: src.balance - paid, error: destination.error };
        const category = where?.category ? ExpenseStore.safeKey(where.category) : direct;
        if (!destination.section.subsections.includes(category)) destination.section.subsections.push(category);
        (destination.section.roles ||= {})[category] = role;
        return { source: src, paid, remaining: src.balance - paid, section: destination.section };
      });
      const destinationError = allocations.find(allocation => allocation.error);
      if (destinationError) return { error: destinationError.error };
      const paymentId = newSharedKey('mp');
      const closedRows = isClosing ? allocations.filter(row => row.remaining > 0) : [];
      const closedLabel = {
        borrowed: 'Forgiven borrowing', savings: 'Lost savings',
        hold: 'Amount kept', lent: 'Amount written off'
      }[kind];
      const savedSections = new Map([[`${year}-${monthIndex}`, { year, monthIndex, sections }]]);
      const postingSection = (postingYear, postingMonthIndex, type) => {
        const key = `${postingYear}-${postingMonthIndex}`;
        let record = savedSections.get(key);
        if (!record) {
          if (!store.year(postingYear)) return { error: `${postingYear} is not set up yet. Set it up in Year settings first.` };
          record = { year: postingYear, monthIndex: postingMonthIndex, sections: store.ownSections(postingYear, postingMonthIndex, property) };
          savedSections.set(key, record);
        }
        let target = record.sections.find(item => item.type === type && !item.closed);
        if (!target && record.sections.some(item => item.type === type)) return { error: `The ${type} section in ${keyOf(postingYear, postingMonthIndex)} is closed. Reopen it before closing this remainder.` };
        if (!target) record.sections.push(target = { name: type === 'income' ? 'Income' : 'Expenses', type, subsections: [] });
        const category = ExpenseStore.safeKey('Closed remainder');
        if (!target.subsections.includes(category)) target.subsections.push(category);
        return { record, target, category };
      };
      const postings = [];
      const postingMonths = new Map();
      for (const { source: src, remaining } of closedRows) {
        const accountingDate = remainderTreatment === 'origin' ? src.sourceDate : date;
        const [accountingYear, accountingMonthIndex] = yearMonthOf(accountingDate.slice(0, 7));
        if (!store.year(accountingYear)) return { error: `${accountingYear} is not set up yet. Set it up in Year settings first.` };
        postingMonths.set(`${accountingYear}-${accountingMonthIndex}`, [accountingYear, accountingMonthIndex]);
        postings.push({ src, remaining, accountingDate, accountingYear, accountingMonthIndex });
      }
      try {
        await Promise.all([...postingMonths.values()].map(([postingYear, postingMonthIndex]) => store.ensureMonth(postingYear, postingMonthIndex)));
      } catch (problem) {
        return { error: 'Could not load the month for the remainder accounting. Try again.' };
      }
      for (const posting of postings) {
        const accountingType = kind === 'borrowed' || kind === 'savings' ? 'income' : 'expense';
        const result = postingSection(posting.accountingYear, posting.accountingMonthIndex, accountingType);
        if (result.error) return result;
        posting.target = result.target;
        posting.category = result.category;
      }
      allocations.forEach(({ source: src, paid, section: targetSection }) => {
        if (paid > 0) {
          const category = where?.category ? ExpenseStore.safeKey(where.category) : direct;
          const movement = {
            id: newRowId(), property, date, section: targetSection.name, category,
            description: label || src.sourceDescription, place: '', amount: -paid, type: 'net',
            moneyId: src.moneyId, moneyRole: role, moneyPaymentId: paymentId,
            moneyRef: { date: src.sourceDate, description: src.sourceDescription, section: src.sourceSection, category: src.sourceCategory }
          };
          transactions.push(movement);
          if (kind === 'hold') syncHoldIncome(movement);
        }
      });
      for (const { src, remaining, accountingDate, target, category: postingCategory } of postings) {
        const category = where?.category ? ExpenseStore.safeKey(where.category) : direct;
        const targetSection = allocations.find(allocation => allocation.source.moneyId === src.moneyId)?.section || section;
        const isMemoClose = kind === 'hold' || kind === 'lent';
        transactions.push({
          id: newRowId(), property, date, section: targetSection.name, category,
          description: closedLabel, place: '', amount: isMemoClose ? remaining : -remaining, type: 'net', moneyId: src.moneyId,
          moneyRole: kind === 'hold' ? 'kept' : kind === 'lent' ? 'writeoff' : role, moneyPaymentId: paymentId,
          moneyRef: { date: src.sourceDate, description: src.sourceDescription, section: src.sourceSection, category: src.sourceCategory }
        });
        const postedAmount = kind === 'savings' ? -remaining : remaining;
        transactions.push({
          id: newRowId(), property, date: accountingDate,
          section: target.name, category: postingCategory,
          description: closedLabel,
          place: '', amount: postedAmount, type: kind === 'borrowed' || kind === 'savings' ? 'income' : 'expense',
          moneyPaymentId: paymentId
        });
      }
      if (extra) {
        transactions.push({
          id: newRowId(), property, date, section: extraSection.name, category: extraSection.subsections[0],
          description: `${extra.label} for “${sourceDescription}”`, place: '', amount: extra.amount, type: extra.type,
          moneyPaymentId: paymentId
        });
      }
      savedSections.forEach(({ year: savedYear, monthIndex: savedMonthIndex, sections: savedMonthSections }) => {
        trackSave(store.saveMonthSections(savedYear, savedMonthIndex, property, savedMonthSections));
      });
      saveTransactions();
      return { message: `Written in ${monthLabel(new Date(year, monthIndex, 1))}, linked to “${sourceDescription}”${extra ? `; the extra is recorded separately as ${extra.type}` : ''}.` };
    }
    function closeOpenTotal(date = '') {
      const sources = closeState.sources?.length ? closeState.sources : [{
        moneyId: closeState.moneyId, sourceDate: closeState.sourceDate, balance: closeState.balance
      }];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sources.reduce((sum, source) => sum + source.balance, 0);
      return sources.reduce((sum, source) => sum + (date >= source.sourceDate
        ? moneyBalance(source.moneyId, closeState.property, closeState.kind, date)
        : 0), 0);
    }
    async function saveClose(form) {
      const error = document.querySelector('#close-error');
      const fail = message => { error.textContent = message; error.hidden = false; };
      const date = form.elements.date.value;
      const full = closeState.how !== 'more' && form.elements.paymentMode.value === 'full';
      const openTotal = closeOpenTotal(date);
      const parsed = ExpenseStore.readAmount(form.elements.amount.value);
      const amount = full ? openTotal : Math.round(Math.abs(parsed.value || 0) * 100);
      if (!full && (parsed.error || parsed.empty || !Number.isFinite(parsed.value) || parsed.value === 0)) return fail('Enter an amount.');
      if (full && openTotal < 1) return fail('Nothing remains open to pay.');
      const outcome = await writeMoney(closeState, {
        date, amount, how: closeState.how, label: form.elements.label.value.trim(),
        remainderTreatment: full ? 'carry' : form.elements.remainderTreatment.value, where: closeState.where
      });
      if (outcome.error) return fail(outcome.error);
      document.querySelector('#close-dialog').close();
      renderLedger();
      showToast(outcome.message);
    }
    async function openMoneySource(date, property, moneyId) {
      const year = Number(date.slice(0, 4));
      const monthIndex = Number(date.slice(5, 7)) - 1;
      try { await store.ensureMonth(year, monthIndex); } catch (error) {
        return showToast(`Could not load the original entry from ${monthLabel(new Date(year, monthIndex, 1))}.`);
      }
      const source = sourceOfMoneyId(moneyId);
      if (!source || source.property !== property || source.date !== date) return showToast('The original entry could not be found.');
      return openSearchResult({
        year, mKey: keyOf(year, monthIndex), property, entryId: source.id, noteId: null, category: source.category
      });
    }
    // A subsection the app made for repaying or adding to a loan (made by an older version) remembers which original it belongs to. An entry added
    // there the normal way is tied to that original on the spot, and its sign follows what the subsection is for.
    function stampMoneyLink(entry, month, property) {
      const section = panelScope(month, property).own().find(item => item.type === 'net' && item.name === entry.section);
      // A subsection made for one original, or ("*") a whole section made for all of them, where any subsection you add belongs to it.
      const map = section?.moneyMap?.[entry.category] || section?.moneyMap?.['*'];
      const kind = section && ExpenseStore.sectionKind(section);
      if (!map?.sources?.length || !CLOSE_TEXT[kind]) return [];
      const role = CLOSE_TEXT[kind].role;
      const tie = (row, src, signed) => { row.moneyId = src.moneyId; row.moneyRole = role; row.moneyRef = { ...src.ref }; row.amount = signed; };
      const sources = map.sources.slice().sort((a, b) => String(a.ref.date).localeCompare(String(b.ref.date)));
      const open = src => moneyBalance(src.moneyId, property, kind, entry.date);
      const size = Math.abs(entry.amount);
      if (map.how === 'more') { tie(entry, sources.find(src => open(src) > 0) || sources[0], size); return []; }
      if (map.how !== 'less') {
        // Both ways in one section: the sign you typed says which, and it goes to the oldest original with something open.
        tie(entry, sources.find(src => open(src) > 0) || sources[sources.length - 1], entry.amount);
        return [];
      }
      // Taking from the balance: it comes off the originals oldest first, so a payment bigger than the first original continues onto the next.
      const pieces = [];
      let left = size;
      sources.forEach(src => {
        const take = Math.min(left, open(src));
        if (take <= 0) return;
        pieces.push({ src, take });
        left -= take;
      });
      if (!pieces.length) pieces.push({ src: sources[sources.length - 1], take: 0 });
      pieces[pieces.length - 1].take += left;
      const extras = [];
      pieces.forEach(({ src, take }, at) => {
        if (!at) { tie(entry, src, -take); return; }
        const copy = { ...entry, id: `${entry.id}-s${at}` };
        delete copy.formula;
        tie(copy, src, -take);
        extras.push(copy);
      });
      return extras;
    }
    function moneyKindForLedgerSection(mKey, property, sectionName) {
      if (!mKey || !property || !sectionName || mKey.startsWith('ev:') || mKey.startsWith('yr:')) return '';
      const section = panelScope(mKey, property).sections().find(item => item.type === 'net' && item.name === sectionName);
      const kind = section && ExpenseStore.sectionKind(section);
      return CLOSE_TEXT[kind] ? kind : '';
    }
    function moneyKindForLedgerEntry(entryId) {
      const item = transactions.find(row => row.id === entryId);
      const entry = item?.parentId ? transactions.find(row => row.id === item.parentId) : item;
      if (!entry?.section || !entry.date) return '';
      const section = panelScope(entry.date.slice(0, 7), entry.property).sections().find(row => row.type === 'net' && row.name === entry.section);
      const kind = section && ExpenseStore.sectionKind(section);
      return CLOSE_TEXT[kind] ? kind : '';
    }
    function moneyKindForLedgerForm(form) {
      const entryId = form.dataset.entryId || form.dataset.parentId;
      if (entryId) return moneyKindForLedgerEntry(entryId);
      if (CLOSE_TEXT[form.dataset.kind]) return form.dataset.kind;
      return moneyKindForLedgerSection(
        form.dataset.month || ledgerDraft?.month || entryDraft?.month,
        form.dataset.property || ledgerDraft?.property || entryDraft?.property,
        form.dataset.section || ledgerDraft?.section || entryDraft?.section
      );
    }
    // Adds an entry straight to a section, with no subsection of the user's making: it goes in the reserved "Direct entries"
    // subsection, which is drawn without a heading (see CategoryBlock) and made the first time it is needed.
    function addDirectEntry(mKey, property, type, sectionName, moneyRole = '') {
      if (isViewer) return viewOnly();
      if (hasDraft()) return showToast('Save or cancel the current inline edit first.');
      const direct = window.LedgerBlueprints.DIRECT_SUBSECTION;
      const scope = panelScope(mKey, property);
      const candidates = scope.own().filter(item => item.type === type);
      const section = candidates.find(item => item.name === sectionName) || candidates.find(item => !item.closed);
      if (!section) return showToast('Add a section for this month first: right-click the currency header.');
      if (section.closed && section.autoClosed) {
        delete section.closed; delete section.closedOn; delete section.autoClosed;
        scope.save();
      }
      if (section.closed) return showToast(`“${section.name}” is closed. Reopen it to add to it.`);
      if (!section.subsections.includes(direct)) {
        section.subsections.push(direct);
        if (type === 'net') (section.roles ||= {})[direct] = ExpenseStore.SECTION_ROLES.fallback[ExpenseStore.sectionKind(section)];
        scope.save();
      }
      entryDraft = { month: mKey, property, section: section.name, type, category: direct, ...(moneyRole && { moneyRole }) };
      revealKey = catKey(mKey, property, type, direct);
      renderLedger();
      showToast(`Add an entry to ${section.name}.`);
    }
    // A loan, hold or lending that has been paid back in full is closed in every month it runs through (it takes no more entries until it is
    // reopened); if something is added to it again, it opens by itself. Only what the app closed is reopened this way, never a section you closed.
    function autoCloseLoans() {
      if (isViewer) return;
      const groups = new Map();
      store.yearIds().forEach(year => {
        for (let monthIndex = 0; monthIndex < 12; monthIndex++) {
          store.currencyKeys().forEach(property => store.sections(year, monthIndex, property).forEach(section => {
            const kind = ExpenseStore.sectionKind(section);
            if (section.type !== 'net' || !['hold', 'lent', 'borrowed'].includes(kind) || !section.link) return;
            const key = `${property}|${section.link}`;
            (groups.get(key) || groups.set(key, { property, kind, link: section.link, parts: [] }).get(key)).parts.push({ year: Number(year), monthIndex, section });
          }));
        }
      });
      const changed = new Map();
      groups.forEach(({ property, kind, parts, link }) => {
        if (!parts.every(part => store.isLoaded(part.year, part.monthIndex))) return;
        // Judged as one across every month it is linked through, so repayments written by hand count as well as linked ones.
        const { total, positives } = store.linkedRoleTotals(link, property, kind);
        if (!positives) return;
        const open = Math.max(0, total);
        parts.forEach(({ year, monthIndex, section }) => {
          if (open === 0 && !section.closed && !section.moneyReopened) { section.closed = true; section.closedOn = todayKey().slice(0, 10); section.autoClosed = true; changed.set(`${year}|${monthIndex}|${property}`, { year, monthIndex, property }); }
          else if (open > 0 && (section.moneyReopened || (section.closed && section.autoClosed))) {
            delete section.moneyReopened; delete section.closed; delete section.closedOn; delete section.autoClosed;
            changed.set(`${year}|${monthIndex}|${property}`, { year, monthIndex, property });
          }
        });
      });
      changed.forEach(({ year, monthIndex, property }) => trackSave(store.saveMonthSections(year, monthIndex, property, store.ownSections(year, monthIndex, property))));
    }
    function setupCloseDialog() {
      const form = document.querySelector('#close-form');
      if (!form) return;
      form.addEventListener('submit', event => { event.preventDefault(); saveClose(form); });
      form.addEventListener('change', event => {
        const modeChanged = event.target.name === 'paymentMode';
        const dateChanged = event.target.name === 'date';
        if (!modeChanged && !dateChanged) return;
        const full = form.elements.paymentMode.value === 'full' && closeState.how !== 'more';
        if (modeChanged) {
          form.elements.amount.disabled = full;
          document.querySelector('#close-remainder-choice').hidden = full || closeState.how === 'more';
          if (!full) form.elements.amount.value = '';
        }
        if (full) form.elements.amount.value = exactMoney(closeOpenTotal(form.elements.date.value), closeState.property);
      });
      const picker = document.querySelector('#money-picker-dialog');
      const pickerList = document.querySelector('#money-picker-list');
      pickerList.addEventListener('click', event => {
        const all = event.target.closest('[data-money-all]');
        if (all) { all.closest('[data-money-section]').querySelectorAll('.mp-row input[type="checkbox"]').forEach(box => { box.checked = all.checked; }); return; }
        const subsectionAll = event.target.closest('[data-money-sub-all]');
        if (subsectionAll) { subsectionAll.closest('[data-money-subsection]').querySelectorAll('.mp-row input[type="checkbox"]').forEach(box => { box.checked = subsectionAll.checked; }); return; }
        const choice = event.target.closest('[data-money-how], [data-money-how-global]');
        if (!choice) return;
        const globalAction = Boolean(choice.dataset.moneyHowGlobal);
        const card = globalAction ? null : choice.closest('[data-money-section]');
        const { moneyPickKind: kind, moneyHow: how } = choice.dataset;
        const boxes = [...(globalAction ? document.querySelector('#money-picker-list') : card).querySelectorAll('.mp-row input[type="checkbox"]')];
        const ticked = boxes.filter(box => box.checked);
        const chosenBoxes = ticked.length ? ticked : picker.dataset.moneySelectionRequired === 'true' ? [] : boxes;
        const chosen = chosenBoxes.map(box => transactions.find(item => item.id === box.value && !item.parentId)).filter(Boolean);
        if (!CLOSE_TEXT[kind]) return showToast('That original entry is no longer available.');
        if (!chosen.length) return showToast(picker.dataset.moneySelectionRequired === 'true' ? 'Choose at least one original entry.' : 'That original entry is no longer available.');
        // Adding more goes to one entry: if the section has several, say which.
        if (how === 'more' && chosen.length > 1) return showToast('Tick the one entry you are adding to.');
        chosen.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
        picker.close();
        // The amount is asked next, for the entries chosen (the whole section when none was ticked): taken oldest first, any amount up to
        // what is open. It is written in this month, in the same section's own entries.
        const [first, ...rest] = chosen;
        let where = null;
        try { where = picker.dataset.moneyWhere ? JSON.parse(picker.dataset.moneyWhere) : null; } catch (error) {
          console.error('Could not read the selected money destination.', error);
          return showToast('Could not determine where to record that action. Close the picker and try again.');
        }
        return openCloseDialog(first.date.slice(0, 7), first.property, first.id, kind, picker.dataset.targetMonth, how, rest.map(row => row.id), where, picker.dataset.targetDate);
      });
      pickerList.addEventListener('change', event => {
        const section = event.target.closest('[data-money-section]');
        if (!section || !box) return;
        const update = (control, boxes) => {
          const checked = boxes.filter(box => box.checked).length;
          control.checked = checked === boxes.length;
          control.indeterminate = checked > 0 && checked < boxes.length;
        };
        section.querySelectorAll('[data-money-subsection]').forEach(subsection => {
          update(subsection.querySelector('[data-money-sub-all]'), [...subsection.querySelectorAll('.mp-row input[type="checkbox"]')]);
        });
        update(section.querySelector('[data-money-all]'), [...section.querySelectorAll('.mp-row input[type="checkbox"]')]);
      });
    }
    // Opens a linked month (from the link on a section's heading).
    function openLinkedMonth(mKey, property) {
      const [year] = yearMonthOf(mKey);
      openSearchResult({ year, mKey, property, entryId: null, noteId: null, category: null });
    }
    function saveYearConfig(year, config = {}) { trackSave(store.saveYear(year, config)); }
    const yearMonthOf = mKey => [Number(mKey.slice(0, 4)), Number(mKey.slice(5, 7)) - 1];
    function saveMonthSections(mKey, property) {
      const [year, monthIndex] = yearMonthOf(mKey);
      trackSave(store.saveMonthSections(year, monthIndex, property, store.ownSections(year, monthIndex, property)));
    }
    // The save status in the top bar is only a coloured dot: green saved, amber saving, red when saving or loading
    // failed, blue for a view-only sign-in. The words are its tooltip and are read out by screen readers.
    function setSaveStatus(state) {
      const text = { saved: 'All changes saved', saving: 'Saving…', pending: 'Waiting to send to Firebase', offline: 'Offline — changes are saved on this device', behind: 'Newer data in Firebase — updating this device', error: 'Could not save to Firebase', 'load-error': 'Could not load data from Firebase', viewer: 'View only' }[state] || '';
      const el = document.querySelector('.save-state');
      if (!el) return;
      el.dataset.state = state;
      el.title = text;
      el.innerHTML = `<span class="save-dot" aria-hidden="true"></span><span class="sr-only">${text}</span>`;
    }
    // The name this device signs its writes with, so its own saves are never mistaken for another device's.
    function deviceId() {
      try {
        const kept = localStorage.getItem(`${STORAGE_KEY}-device`);
        if (kept) return kept;
        const made = `d${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
        localStorage.setItem(`${STORAGE_KEY}-device`, made);
        return made;
      } catch (error) {
        return 'device';
      }
    }
    // What the sync layer reports, as the dot in the top bar. A viewer's dot stays on 'viewer'. All saved, but Firebase
    // holding something newer than this device, shows as 'behind'; the month markers follow the outbox (see syncMarks).
    function setSyncStatus(state) {
      if (isViewer) return;
      const behind = state === 'synced' && syncState.outdated.length;
      setSaveStatus(behind ? 'behind' : { synced: 'saved', pending: 'pending', offline: 'offline', saving: 'saving', error: 'error' }[state] || 'saved');
      if (store?.sync) refreshPendingMarks();
    }
    // Another device wrote the same part of the ledger after this one last read it. Nothing is merged on its own: the
    // choice is this device's queued change or the newer one already in Firebase.
    // However this dialog goes away — a button, Esc, the backdrop, anything closing it — it answers. Left unanswered it
    // would hold the outbox open for good: the flush waiting on it never ends, so nothing after it could save or sync,
    // and the dot would sit on amber with Sync now doing nothing. Dismissing it keeps this device's change, which loses
    // nothing; only “Use the other version” drops it.
    function askAboutConflict({ paths, at }) {
      const dialog = document.querySelector('#conflict-dialog');
      if (!dialog) return Promise.resolve('mine');
      const names = [...new Set(paths.map(describePath))];
      document.querySelector('#conflict-what').textContent = `${names.length === 1 ? names[0] : `${names.length} parts of the ledger`} changed on another device after this one went offline.`;
      document.querySelector('#conflict-when').textContent = `Changed here ${new Date(at).toLocaleString()}.`;
      const list = document.querySelector('#conflict-paths');
      list.replaceChildren(...names.map(name => Object.assign(document.createElement('li'), { textContent: name })));
      // An earlier one still on screen is closed first, before anything here listens for that.
      if (dialog.open) dialog.close();
      return new Promise(resolve => {
        let answer = 'mine';
        const done = () => {
          dialog.removeEventListener('click', choose);
          dialog.removeEventListener('close', done);
          resolve(answer);
        };
        const choose = event => {
          const button = event.target.closest('[data-conflict]');
          if (!button) return;
          answer = button.dataset.conflict;
          dialog.close();
        };
        dialog.addEventListener('click', choose);
        dialog.addEventListener('close', done);
        try {
          dialog.showModal();
        } catch (error) {
          // It could not be put on screen, so there is nobody to ask: this device's change stays.
          console.warn('Could not ask which version to keep.', error);
          done();
        }
      });
    }
    // A Firebase path as something to read: "October 2026", "the 2026 totals", an event's name.
    function describePath(path) {
      const month = /^months\/(\d{4})_(\w+)$/.exec(path);
      if (month) return `${month[2]} ${month[1]}`;
      const year = /^years\/(\d{4})$/.exec(path);
      if (year) return `the ${year[1]} totals`;
      const event = /^events\/([^/]+)/.exec(path);
      if (event) return `the event “${store?.eventName?.(event[1]) || 'special'}”`;
      return path;
    }
    function trackSave(write) {
      if (isViewer) return;
      setSaveStatus('saving');
      write.then(() => {
        setSaveStatus('saved');
      }).catch(error => {
        console.error('Could not save to Firebase.', error);
        // With a copy on this device the change is already safe here and goes out when the connection returns.
        if (store.sync) return showToast('No connection. The change is saved on this device and will go out later.');
        setSaveStatus('error');
        showToast('Could not save to Firebase. Check your connection and try again.');
      });
    }
    function monthKey(date = currentMonth) {
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    }
    const localeOf = property => regions[property]?.locale || 'en-US';
    function formatMoney(minor, property) {
      const value = Number(minor || 0) / 100;
      const formatted = new Intl.NumberFormat(localeOf(property), { maximumFractionDigits: 0 }).format(Math.abs(value));
      return `${value < 0 ? '-' : ''}${formatted}`;
    }
    // Short form for dense cells: 1.33L / 40.8K for INR, 300K / 1.2M for JPY. Full value stays in titles and the ledger.
    // Suffixes are fixed here because browsers disagree on Intl compact labels for en-IN (some print "T" for thousand).
    function compactMoney(minor, property) {
      const value = Math.abs(Number(minor || 0) / 100);
      const steps = localeOf(property) === 'en-IN' ? [[1e7, 'Cr'], [1e5, 'L'], [1e3, 'K']] : [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
      const [size, suffix] = steps.find(([limit]) => value >= limit) || [1, ''];
      const digits = suffix === 'L' || suffix === 'Cr' ? 2 : suffix && value / size < 100 ? 1 : 0;
      return `${minor < 0 ? '−' : ''}${new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(value / size)}${suffix}`;
    }
    function monthLabel(date = currentMonth) {
      return date.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    }
    function dayLabel(date) {
      // A row standing for a group carries day 0, which is no date at all: shown as a dash rather than put through a
      // date it would come back from as "Invalid Date".
      if (String(date).slice(8, 10) === '00') return '—';
      return new Date(`${date}T12:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
    }
    // ---- Monthly ledger (months.html) ----
    // Inline ledger drafts: subsection adds and unsaved transaction fields.
    let ledgerDraft = null;
    let entryDraft = null;
    let subEntryDraftParentId = null;
    // { kind: 'entry' | 'note', id }, { kind: 'category', month, property, type, category, section }, or in the year card
    // { kind: 'year-section', month, property, type, block, group, section } and
    // { kind: 'year-item', month, property, type, section, category, item }
    let editDraft = null;
    const hasDraft = () => Boolean(ledgerDraft || entryDraft || subEntryDraftParentId || editDraft);
    const expandedEntries = new Set();
    let revealKey = null; // subsection to open on the next render, e.g. the one that just got an entry
    const catKey = (month, property, section, category) => [month, property, section, category].join('|');
    const keyOf = (year, month) => `${year}-${String(month + 1).padStart(2, '0')}`;
    // Months whose ledger is open. A fresh session opens the current month on wider screens; on phones every month
    // starts closed so the whole year's list fits on screen (an open month is several screens tall there).
    const isPhone = () => window.matchMedia('(max-width: 700px)').matches;
    const expandedMonths = new Set(JSON.parse(sessionStorage.getItem(`${STORAGE_KEY}-open-months`) || 'null') || (isPhone() ? [] : [keyOf(new Date().getFullYear(), new Date().getMonth())]));
    const CURRENCY_VIEW_KEY = `${STORAGE_KEY}-currency-view`;
    const savedCurrencyView = localStorage.getItem(CURRENCY_VIEW_KEY);
    let currencyView = ['both', 'INR', 'JPY'].includes(savedCurrencyView) ? savedCurrencyView : 'both';
    // Which currencies an open month (or event) shows, when chosen from its summary: month key → currency list. A month
    // not listed shows every currency. Remembered for the tab, like the open months.
    const monthCurrencies = new Map(JSON.parse(sessionStorage.getItem(`${STORAGE_KEY}-month-currencies`) || '[]'));
    function saveMonthCurrencies() {
      sessionStorage.setItem(`${STORAGE_KEY}-month-currencies`, JSON.stringify([...monthCurrencies]));
    }
    function saveExpandedMonths() {
      sessionStorage.setItem(`${STORAGE_KEY}-open-months`, JSON.stringify([...expandedMonths]));
    }
    // The ledger is painted from the ExpenseStore tree by LedgerRenderer using LedgerBlueprints.
    // Inline-edit state lives here and is handed to each render, so blueprints stay pure.
    // Child order per subsection (its data-key → 'date-asc' | 'amount-desc' | 'amount-asc'), chosen with the subsection's
    // sort button. A display preference, so it stays in this browser; no key means the default order.
    const SORT_KEY = `${STORAGE_KEY}-sort`;
    const sortModes = (() => {
      try { return JSON.parse(localStorage.getItem(SORT_KEY) || '{}') || {}; } catch (error) { return {}; }
    })();
    // Orders one subsection by day or amount (a second use flips the direction). Used by the row menu and the swipe gesture.
    function sortSubsection(key, field, name) {
      const current = sortModes[key] || 'date-desc';
      const active = current.startsWith(field);
      const dir = active ? current.slice(field.length + 1) : 'desc';
      const to = active ? `${field}-${dir === 'desc' ? 'asc' : 'desc'}` : `${field}-desc`;
      if (to === 'date-desc') delete sortModes[key]; else sortModes[key] = to;
      saveSortModes();
      renderLedger({ loadMissing: false });
      showToast(`${name}: ${B().SORT_LABELS[to]}.`);
    }
    function saveSortModes() {
      try { localStorage.setItem(SORT_KEY, JSON.stringify(sortModes)); } catch (error) { /* Not remembered; still applies now. */ }
    }
    // Swipe across a subsection's heading to sort it: right for day, left for amount (again flips the direction).
    {
      let start = null;
      let swiped = 0;
      document.addEventListener('pointerdown', event => {
        const head = event.target.closest?.('.ledger-cat[data-sortable] > summary');
        start = head && event.isPrimary ? { x: event.clientX, y: event.clientY, t: Date.now(), head } : null;
      }, true);
      document.addEventListener('pointerup', event => {
        if (!start) return;
        const { x, y, t, head } = start;
        start = null;
        const dx = event.clientX - x;
        const dy = event.clientY - y;
        if (Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) / 2 || Date.now() - t > 700) return;
        swiped = Date.now();
        const cat = head.parentElement;
        sortSubsection(cat.dataset.key, dx > 0 ? 'date' : 'amount', cat.dataset.category);
      }, true);
      // A swipe must not also open or close the subsection.
      document.addEventListener('click', event => {
        if (swiped && Date.now() - swiped < 500 && event.target.closest?.('.ledger-cat[data-sortable] > summary')) { event.preventDefault(); event.stopPropagation(); swiped = 0; }
      }, true);
    }
    // The ledger shows one year's months, or (the ★ tab beside the years) the special cards and hashtags page (see
    // renderHub). Remembered for the tab.
    let specialMode = sessionStorage.getItem(`${STORAGE_KEY}-special`) === 'true';
    function setSpecialMode(on) {
      specialMode = Boolean(on);
      sessionStorage.setItem(`${STORAGE_KEY}-special`, String(specialMode));
    }
    function syncSpecialMenuButton() {
      const button = document.querySelector('[data-special-cards-menu]');
      if (!button) return;
      const label = specialMode ? 'Back to months' : 'Special cards & tags';
      button.setAttribute('aria-pressed', String(specialMode));
      button.setAttribute('aria-label', specialMode ? 'Back to months' : 'Special cards and hashtags');
      button.title = specialMode ? 'Back to months' : 'Special cards and hashtags';
      button.querySelector('span').textContent = label;
    }
    const currencyViewLabels = { both: 'All', INR: 'INR', JPY: 'JPY' };
    function syncCurrencyViewControl() {
      const ledger = document.querySelector('#ledger');
      const toggle = document.querySelector('#currency-view-toggle');
      const current = document.querySelector('#currency-view-current');
      const menu = document.querySelector('#currency-view-options');
      if (!ledger || !toggle || !current || !menu) return;
      ledger.dataset.currencyView = currencyView;
      current.textContent = currencyViewLabels[currencyView];
      toggle.setAttribute('aria-label', `Currency view: ${currencyViewLabels[currencyView]}`);
      menu.querySelectorAll('[data-currency-view-choice]').forEach(option => {
        option.setAttribute('aria-pressed', String(option.dataset.currencyViewChoice === currencyView));
      });
    }
    function closeCurrencyViewMenu() {
      const toggle = document.querySelector('#currency-view-toggle');
      const menu = document.querySelector('#currency-view-options');
      if (!toggle || !menu) return;
      menu.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
    }
    const renderState = () => ({ expandedEntries, expandedMonths, monthCurrencies: Object.fromEntries(monthCurrencies), currencyView, entryDraft, subEntryDraftParentId, ledgerDraft, editDraft, sortModes, moneyKind: mpState.open ? mpState.kind : '' });
    const B = () => window.LedgerBlueprints;
    const ledgerCtx = {
      fmt: formatMoney, compact: compactMoney, esc: escapeHtml, dayLabel, keyOf, catKey, monthLabel, regions,
      // The shared lookups need the store's instance, which the blueprints cannot reach (they only see the class).
      sharedSeries: entry => store.sharedSeriesStatus(entry),
      linkedMonths: (link, property) => store.linkedSections(link, property).map(({ year, monthIndex }) => ({ key: keyOf(year, monthIndex), label: monthLabel(new Date(year, monthIndex, 1)), short: `${SHORT_MONTHS[monthIndex]} ${year}` })),
      cardName: id => store.events[id]?.name || '',
      groupMarks: ids => groupMarksHtml(ids),
      payerStats: entry => store.payerStats(entry),
      receiverStats: entry => store.receiverStats(entry),
      linkJumps: entry => (entry.sid && entry.shared
        ? store.payersOf(entry.sid).map(item => store.rowBySignature(item.sig)).filter(Boolean)
        : store.payerStats(entry).targets.map(sid => transactions.find(row => row.sid === sid)).filter(Boolean)).map(row => sharedJump(row)),
      repayUse: entry => store.repayUse(entry),
      sharedOwed: entry => store.sharedOwed(entry),
      sharedPaid: entry => (entry?.sid ? store.sharedPaid(entry.sid) : []),
      exact: (minor, property) => exactMoney(minor, property),
      today: () => { const now = new Date(); return `${keyOf(now.getFullYear(), now.getMonth())}-${String(now.getDate()).padStart(2, '0')}`; }
    };
    const ledgerRenderer = new LedgerRenderer(store, ledgerCtx);
    function renderMonthGroups(year) { return ledgerRenderer.monthGroups(year, renderState()); }
    // loadMissing: false redraws from what is already in memory only, without starting any Firebase load.
    let allYearsRequested = false;
    function renderLedger({ loadMissing = true } = {}) {
      const ledger = document.querySelector('#ledger');
      if (!ledger) return;
      store.syncRepayFlags();
      autoCloseLoans();
      store.refreshSeries();
      updateTrashBadge();
      // Every year is read once in the background, so a series that runs past its own month shows its colour in every month.
      if (!allYearsRequested) {
        allYearsRequested = true;
        store.ensureAllYears().then(() => renderLedger({ loadMissing: false })).catch(() => {});
      }
      const year = currentMonth.getFullYear();
      document.querySelector('#year-tabs').innerHTML = ledgerRenderer.yearTabs(year, specialMode);
      syncSpecialMenuButton();
      syncCurrencyViewControl();
      // Keep open subsections open across re-renders (e.g. after saving an entry).
      const host = document.querySelector('#month-ledger');
      const keepOpen = [...host.querySelectorAll('.ledger-cat[open], .ledger-cat.is-editing')].map(cat => cat.dataset.key);
      const keepOpenTypes = new Set([...host.querySelectorAll('details.ledger-type-section[open]')].map(section => section.dataset.key));
      const keepSettled = new Set([...host.querySelectorAll('details.ledger-settled[open]')].map(fold => fold.dataset.key));
      // A posted balance line opened for its breakdown stays open too: it is read while entries are being added, and
      // closing it on every save would shut the one thing the reader was looking at.
      const keepPosted = new Set([...host.querySelectorAll('details.ledger-carry[open]')].map(line => line.dataset.key));
      // The year card's section groups (open by default), description lists and months (closed by default) stay as they were.
      const yearFolds = new Map([...host.querySelectorAll('.month-block.is-year details.ledger-year-group, .month-block.is-year details.ledger-year-items, .month-block.is-year details.ledger-year-month')].map(item => [item.dataset.key, item.open]));
      const typingFilter = document.activeElement?.matches?.('[data-hub-filter]');
      host.innerHTML = specialMode ? renderHub() : store.year(year) ? renderMonthGroups(year) : '<p class="ledger-none">No years in Firebase yet. Add one from Year settings.</p>';
      if (specialMode) {
        applyHubFilter(host);
        if (typingFilter) host.querySelector('[data-hub-filter]')?.focus({ preventScroll: true });
        loadHubYears();
      }
      host.querySelectorAll('.ledger-cat').forEach(cat => { if (keepOpen.includes(cat.dataset.key) || cat.dataset.key === revealKey) cat.open = true; });
      // Income / Expenses blocks open before stay open, and an open subsection keeps its block open.
      host.querySelectorAll('details.ledger-type-section').forEach(section => { if (keepOpenTypes.has(section.dataset.key)) section.open = true; });
      host.querySelectorAll('details.ledger-settled').forEach(fold => { if (keepSettled.has(fold.dataset.key)) fold.open = true; });
      host.querySelectorAll('details.ledger-carry').forEach(line => { if (keepPosted.has(line.dataset.key)) line.open = true; });
      host.querySelectorAll('.ledger-cat[open], .ledger-cat.is-editing').forEach(cat => { const section = cat.closest('details.ledger-type-section'); if (section) section.open = true; });
      // A settlement inside Settlements (or a pot inside Savings) keeps the block around it open too, so reopening
      // one row never hides the rest of it.
      host.querySelectorAll('details.ledger-type-section[open], details.ledger-settled[open], .ledger-type-section form').forEach(item => {
        for (let parent = item.parentElement?.closest('details'); parent; parent = parent.parentElement?.closest('details')) parent.open = true;
      });
      host.querySelectorAll('.month-block.is-year details.ledger-year-group, .month-block.is-year details.ledger-year-items, .month-block.is-year details.ledger-year-month').forEach(item => {
        if (yearFolds.has(item.dataset.key) && !item.querySelector('form')) item.open = yearFolds.get(item.dataset.key);
      });
      revealKey = null;
      markPicks();
      paintStaged();
      focusDrafts(host);
      fitSummaryColumns();
      applySyncMarks();
      if (moneyPageOpen()) renderMoneyPage();
      if (!loadMissing) return;
      loadOpenMonths(year);
      if (!specialMode && expandedMonths.has(`yr:${year}`)) loadYearForCard(year);
    }
    // The month list's figure columns are as wide as the widest figure showing (plus a small gap), so every month's
    // figures line up without spreading out; a longer figure (say −13.135K) widens them all. Fonts arriving late
    // re-measure once.
    function fitSummaryColumns() {
      let widest = 0;
      document.querySelectorAll('#month-ledger .ms-cur .ms-kv').forEach(kv => {
        const range = document.createRange();
        range.selectNodeContents(kv);
        widest = Math.max(widest, range.getBoundingClientRect().width);
      });
      if (widest) document.documentElement.style.setProperty('--ms-slot', `${Math.ceil(widest) + 8}px`);
    }
    document.fonts?.ready.then(fitSummaryColumns);
    // Focus an open inline form without jumping the page, and give its name fields suggestions.
    function focusDrafts(host) {
      const focusQuietly = input => {
        if (!input) return;
        input.focus({ preventScroll: true });
        input.closest('form').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      };
      focusQuietly(host.querySelector('[data-ledger-form="subsection"]')?.elements.name);
      const adding = host.querySelector('[data-ledger-form="entry"], [data-ledger-form="sub-entry"]');
      focusQuietly(adding?.elements.day || adding?.elements.description);
      focusQuietly(host.querySelector('[data-ledger-form="edit-entry"], [data-ledger-form="edit-note"]')?.elements.description);
      const rename = host.querySelector('[data-ledger-form="rename-category"], [data-ledger-form="rename-year-section"], [data-ledger-form="rename-year-item"]')?.elements.name;
      focusQuietly(rename);
      rename?.select();
      attachLedgerSuggestions(host);
    }
    // The year card's section and description fields suggest names already in use: sections of the same type, or past
    // entry and note descriptions (those filed under the same subsection first). The current name is left out. Picking
    // one only fills it in; Enter then renames, merging into that name after asking.
    function attachYearRenameSuggestions(field, { level, type, category, original }) {
      const items = () => {
        if (level === 'section') return sectionChoices([original]).filter(item => item.type === type);
        const owner = { type, category };
        const merged = new Map();
        [...descriptionChoices('notes', owner, original), ...descriptionChoices('entries', owner, original)].forEach(item => {
          const key = nameKey(item.name);
          const seen = merged.get(key);
          if (!seen) return merged.set(key, item);
          const uses = seen.uses + item.uses;
          const near = seen.near || item.near;
          merged.set(key, { ...seen, uses, near, last: seen.last > item.last ? seen.last : item.last, note: near ? `here · ${usesNote(uses)}` : usesNote(uses) });
        });
        return [...merged.values()];
      };
      suggest.attach(field, {
        items,
        onPick: item => {
          field.value = item.name;
          field.removeAttribute('aria-invalid');
          field.focus();
        }
      });
    }
    // Inline name fields get suggestions: a new subsection offers names this month and currency do not have yet, and a
    // rename offers every other name of the same type.
    function attachLedgerSuggestions(host) {
      suggest.close();
      const subForm = host.querySelector('[data-ledger-form="subsection"]');
      if (subForm && ledgerDraft) {
        const sections = panelScope(ledgerDraft.month, ledgerDraft.property).sections();
        const type = sections.find(section => section.name === ledgerDraft.section)?.type || 'expense';
        suggest.attach(subForm.elements.name, {
          items: () => subsectionChoices(type, sections.filter(section => section.type === type).flatMap(section => section.subsections)),
          onPick: item => {
            subForm.elements.name.value = item.name;
            subForm.requestSubmit();
          }
        });
      }
      // Entry fields suggest past entries, note fields past notes; the subsection they belong to ranks its own first.
      host.querySelectorAll('[data-ledger-form="entry"], [data-ledger-form="edit-entry"], [data-ledger-form="sub-entry"], [data-ledger-form="edit-note"]').forEach(form => {
        const kind = form.dataset.ledgerForm === 'entry' || form.dataset.ledgerForm === 'edit-entry' ? 'entries' : 'notes';
        const owner = form.dataset.ledgerForm === 'entry' ? form.dataset
          : transactions.find(item => item.id === (form.dataset.entryId || form.dataset.parentId));
        const input = form.elements.description;
        suggest.attach(input, { items: () => descriptionChoices(kind, owner || {}, form.dataset.ledgerForm.startsWith('edit') ? input.defaultValue : ''), onPick: pickDescription(form) });
      });
      const sectionForm = host.querySelector('[data-ledger-form="rename-year-section"]');
      if (sectionForm) attachYearRenameSuggestions(sectionForm.elements.name, { level: 'section', type: sectionForm.dataset.type, original: sectionForm.dataset.section });
      const itemForm = host.querySelector('[data-ledger-form="rename-year-item"]');
      if (itemForm) attachYearRenameSuggestions(itemForm.elements.name, { level: 'item', type: itemForm.dataset.type, category: itemForm.dataset.category, original: itemForm.dataset.name });
      const renameForm = host.querySelector('[data-ledger-form="rename-category"]');
      if (renameForm) {
        suggest.attach(renameForm.elements.name, {
          items: () => subsectionChoices(renameForm.dataset.type, [renameForm.dataset.category]),
          onPick: item => {
            renameForm.elements.name.value = item.name;
            renameForm.elements.name.focus();
          }
        });
      }
    }
    // The year card needs every month's entries; they load once per year, then the ledger repaints.
    const yearLoads = new Set();
    function loadYearForCard(year) {
      if (!store.year(year) || store.isYearLoaded(year) || yearLoads.has(year)) return;
      yearLoads.add(year);
      store.ensureYear(year).then(() => renderLedger(), error => {
        console.error('Could not load the year from Firebase.', error);
        showToast(`Could not load every month of ${year}.`);
      }).finally(() => yearLoads.delete(year));
    }
    // Open months show "Loading entries…" until their entries arrive from Firebase, then the ledger repaints.
    function loadOpenMonths(year) {
      const pending = [...expandedMonths]
        .filter(key => key.startsWith(`${year}-`))
        .map(key => Number(key.slice(5, 7)) - 1)
        .filter(month => store.monthNode(year, month) && !store.isLoaded(year, month));
      if (!pending.length) return;
      Promise.all(pending.map(month => store.ensureMonth(year, month))).then(() => renderLedger(), error => {
        console.error('Could not load entries from Firebase.', error);
        showToast('Could not load entries from Firebase.');
      });
    }
    function selectLedgerYear(year) {
      const today = new Date();
      currentMonth = new Date(year, year === today.getFullYear() ? today.getMonth() : 0, 1);
      sessionStorage.setItem(`${STORAGE_KEY}-month`, monthKey());
      // A past year opens on its latest month with entries, unless one of its months is already open.
      const hasOpen = [...expandedMonths].some(key => key.startsWith(`${year}-`));
      if (!hasOpen && year !== today.getFullYear() && !isPhone()) {
        const latest = ledgerRenderer.months(year).filter(month => store.monthNode(year, month).metadata.entries).pop();
        if (latest !== undefined) expandedMonths.add(keyOf(year, latest));
        saveExpandedMonths();
      }
      ledgerDraft = null;
      renderLedger();
    }
    // A panel is a month ("2026-10") or a special event ("ev:<id>"). Each has its own entries and section list per
    // currency; everything that adds, edits, moves or deletes rows goes through this so both behave alike.
    function panelScope(mKey, property) {
      if (String(mKey).startsWith('ev:')) {
        const id = mKey.slice(3);
        return {
          isEvent: true,
          id,
          label: `the event “${store.eventName(id)}”`,
          match: item => item.eventId === id && item.property === property,
          sections: () => store.eventSections(id, property),
          own: () => store.ownEventSections(id, property),
          save: () => trackSave(store.saveEventMeta(id, { sections: store.events[id].sections })),
          fields: { eventId: id }
        };
      }
      const [year, monthIndex] = yearMonthOf(mKey);
      return {
        isEvent: false,
        label: monthLabel(new Date(year, monthIndex, 1)),
        match: item => !item.eventId && item.property === property && item.date.startsWith(mKey),
        sections: () => store.sections(year, monthIndex, property),
        own: () => store.ownSections(year, monthIndex, property),
        save: () => saveMonthSections(mKey, property),
        fields: {}
      };
    }
    // An entry or note's date from its form: a full date in an event, else the day within the panel's month.
    // The day box takes digits only, and never a day past the end of its month (0, or 1 to 28/29/30/31; 0 means no date).
    document.addEventListener('beforeinput', event => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || !box.hasAttribute('data-day-input') || !event.data) return;
      const next = box.value.slice(0, box.selectionStart) + event.data + box.value.slice(box.selectionEnd);
      const last = Number(box.max) || 31;
      if (!/^\d{1,2}$/.test(next) || Number(next) > last || (next.length === 2 && Number(next) < 1)) event.preventDefault();
    });
    document.addEventListener('input', event => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || !box.hasAttribute('data-day-input')) return;
      const last = Number(box.max) || 31;
      let digits = box.value.replace(/\D/g, '').slice(0, 2);
      if (Number(digits) > last) digits = digits.slice(0, 1);
      if (digits !== box.value) box.value = digits;
    });
    function dateFromForm(fields, month) {
      if (fields.date) return /^\d{4}-\d{2}-\d{2}$/.test(fields.date.value) ? fields.date.value : null;
      if (fields.day.value.trim() === '') return null;
      const day = Number(fields.day.value);
      // Any day to 31 is accepted; a day past the end of a shorter month lands on its last day.
      const last = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate() || 31;
      // Day 0 is no date: the entry is not tied to a day and is listed above the dated ones.
      return Number.isInteger(day) && day >= 0 && day <= 31 ? `${month}-${String(Math.min(day, last)).padStart(2, '0')}` : null;
    }
    // Adds a subsection to this panel's own list for this currency; other months and events keep theirs.
    function saveDraftSubsection(form) {
      const input = form.elements.name;
      // A name becomes a Firebase key (a section keeps its roles per subsection name), and six characters cannot
      // go in one. safeKey swaps each for the character that looks like it and is allowed, so the name reads as
      // typed and the month can still be saved. See safeKey in data-layer.js.
      const name = ExpenseStore.safeKey(input.value.trim().replace(/\s+/g, ' '));
      const hint = form.querySelector('.ledger-form-hint');
      const { month, property } = ledgerDraft;
      const scope = panelScope(month, property);
      const problem = !name ? 'Type a name first.' : !scope.sections().some(item => item.name === ledgerDraft.section) ? 'This section is no longer set up here.' : '';
      if (problem) {
        hint.textContent = problem;
        input.setAttribute('aria-invalid', 'true');
        return input.focus();
      }
      const sections = scope.own();
      const section = sections.find(item => item.name === ledgerDraft.section);
      if (section.closed) {
        hint.textContent = `“${section.name}” is closed. Reopen it to add to it.`;
        input.setAttribute('aria-invalid', 'true');
        return input.focus();
      }
      // A settlement's subsections are kept to that settlement: "My share" means something different in each one, so
      // the same name in two of them is two different rows, not one shared between them.
      const grouped = section.type === 'net';
      const pool = grouped ? [section] : sections.filter(item => item.type === section.type);
      const existing = pool.flatMap(item => item.subsections).find(item => item.toLowerCase() === name.toLowerCase());
      const category = existing || name;
      const holder = existing ? pool.find(item => item.subsections.includes(existing)) : section;
      if (!existing) section.subsections.push(name);
      // What the new subsection stands for inside a settlement or a pot: money that moved, or a note about the split.
      if (!existing && grouped) {
        const kind = ExpenseStore.sectionKind(section);
        const picked = form.elements.role?.value;
        section.roles ||= {};
        section.roles[name] = ExpenseStore.SECTION_ROLES.roles[kind].includes(picked) ? picked : ExpenseStore.SECTION_ROLES.fallback[kind];
      }
      // A new subsection in a custom section gets its id (E1, E2…) for the section's equations now, so it keeps it.
      if (!existing && section.type === 'net') ExpenseStore.ensureCalc(section);
      scope.save();
      // Go straight to the first entry for the subsection.
      ledgerDraft = null;
      entryDraft = { month, property, section: holder.name, type: section.type, category };
      revealKey = catKey(month, property, section.type, category);
      renderLedger();
      showToast(existing ? `Add an entry to "${category}".` : `Added "${name}" to ${section.name}${scope.isEvent ? '' : ' for this month'}.`);
      // A custom section whose equations name subsections by id does not count a new one until it is put in, so ask.
      if (!existing && section.type === 'net' && usesSubsectionIds(section)) openSectionSetup(month, property, section.name, name);
    }
    // Adds a section inside Settlements or Savings for this month and currency, then asks for its first subsection.
    // Its entries may be negative, and it comes counting realistically from the start: for a settlement everything that
    // came in is income and everything that went out is an expense, so +X and -X never cancel each other out; for a
    // pot, only what it earned is income, because moving your own money into savings is neither.
    function saveDraftSection(form) {
      const input = form.elements.name;
      const name = ExpenseStore.safeKey(input.value.trim().replace(/\s+/g, ' '));
      const hint = form.querySelector('.ledger-form-hint');
      const { month, property } = ledgerDraft;
      const kind = ExpenseStore.SECTION_ROLES.kinds.includes(form.elements.kind?.value) ? form.elements.kind.value : 'settlement';
      const one = (window.LedgerBlueprints.GROUPS[kind] || window.LedgerBlueprints.GROUPS.settlement).one;
      const scope = panelScope(month, property);
      const reserved = ['income', 'expenses', 'other income', 'other expenses', 'other balance', 'settlements', 'savings', 'on hold', 'lent out', 'borrowed'];
      const problem = !name ? 'Type a name first.'
        : reserved.includes(name.toLowerCase()) || scope.sections().some(item => item.name.toLowerCase() === name.toLowerCase()) ? `There is already a section called "${name}" here.` : '';
      if (problem) {
        hint.textContent = problem;
        input.setAttribute('aria-invalid', 'true');
        return input.focus();
      }
      scope.own().push({ name, type: 'net', kind, subsections: [], roles: {}, block: true, calc: ExpenseStore.defaultCalc(kind) });
      scope.save();
      ledgerDraft = { month, property, section: name, role: ExpenseStore.SECTION_ROLES.fallback[kind] };
      renderLedger();
      showToast(`Added the ${one} "${name}". Name its first subsection.`);
    }
    // A settlement is finished when nothing is outstanding; closing it keeps every figure it ever had and stops it
    // taking new entries. Closing one that is still open asks first, because that is almost always a slip.
    function setSectionClosed(mKey, property, name, closed) {
      if (isViewer) return viewOnly();
      const scope = panelScope(mKey, property);
      const section = scope.own().find(item => item.type === 'net' && item.name === name);
      if (!section) return showToast('That section is no longer set up here.');
      if (closed) {
        const owed = sectionSettle(mKey, property, section)?.owed || 0;
        if (owed && !window.confirm(`“${name}” still has ${formatMoney(Math.abs(owed), property)} ${owed > 0 ? 'owed to you' : 'for you to pay'}.\n\nClose it anyway?`)) return;
        section.closed = true;
        section.closedOn = todayKey().slice(0, 10);
      } else {
        delete section.closed;
        delete section.closedOn;
      }
      scope.save();
      renderLedger();
      showToast(closed ? `Closed “${name}”.` : `“${name}” is open again.`);
    }
    // One section's own figures right now (what is outstanding, what moved either way), worked out from its entries.
    function sectionSettle(mKey, property, section) {
      const scope = panelScope(mKey, property);
      const amounts = Object.fromEntries((section.subsections || []).map(sub => [sub, []]));
      transactions.filter(item => !item.parentId && scope.match(item) && item.type === 'net'
        && (item.section === section.name || (!item.section && (section.subsections || []).includes(item.category))))
        .forEach(item => (amounts[item.category] ||= []).push(store.entryTotal(item.id)));
      return ExpenseStore.runCalc(section, amounts).settle;
    }
    // Closed sections of one kind, brought together into one. Their subsections move across (a name already taken is
    // kept apart by its section's name), every entry is re-pointed at the section it lands in, and enough of each
    // original section is retained to put it back. Only closed ones merge: a settlement still in progress has
    // somewhere else to go.
    function mergeSections(mKey, property, kind, names, targetName) {
      const scope = panelScope(mKey, property);
      const own = scope.own();
      const sources = names.map(name => own.find(item => item.type === 'net' && item.name === name)).filter(Boolean);
      if (sources.length < 2) return showToast('Pick at least two closed sections to merge.');
      const target = sources.find(item => item.name === targetName) || sources[0];
      const rest = sources.filter(item => item !== target);
      const copy = value => JSON.parse(JSON.stringify(value));
      const targetParts = target.mergedSections?.length
        ? copy(target.mergedSections)
        : [{ section: copy(target), subsections: (target.subsections || []).map(name => ({ from: name, to: name })) }];
      const addedParts = [];
      target.roles ||= {};
      target.mergedFrom = [...new Set([...(target.mergedFrom || []), ...rest.flatMap(item => [...(item.mergedFrom || []), item.name])])];
      rest.forEach(source => {
        const sourceParts = source.mergedSections?.length
          ? copy(source.mergedSections)
          : [{ section: copy(source), subsections: (source.subsections || []).map(name => ({ from: name, to: name })) }];
        const landedBySub = new Map();
        (source.subsections || []).forEach(sub => {
          const taken = target.subsections.some(item => ExpenseStore.nameKey(item) === ExpenseStore.nameKey(sub));
          const landed = taken ? `${sub} (${source.name})` : sub;
          target.subsections.push(landed);
          landedBySub.set(sub, landed);
          target.roles[landed] = ExpenseStore.subsectionRole(source, sub);
          const note = source.subAbout?.[sub];
          if (note) (target.subAbout ||= {})[landed] = note;
          transactions.filter(item => scope.match(item) && item.type === 'net' && item.category === sub
            && (item.section === source.name || (!item.section && (source.subsections || []).includes(item.category))))
            .forEach(item => Object.assign(item, { section: target.name, category: landed }));
        });
        sourceParts.forEach(part => addedParts.push({
          section: part.section,
          subsections: part.subsections.map(mapping => ({
            from: mapping.from,
            to: landedBySub.get(mapping.to) || mapping.to
          }))
        }));
        own.splice(own.indexOf(source), 1);
      });
      target.mergedSections = [...targetParts, ...addedParts];
      // Ids follow the subsections that moved in, so any equation already written on the target still means the same.
      ExpenseStore.ensureCalc(target);
      target.closed = true;
      target.closedOn = todayKey().slice(0, 10);
      saveTransactions();
      scope.save();
      renderLedger();
      showToast(`Merged ${sources.length} into “${target.name}”.`);
    }
    function unpackSection(mKey, property, name) {
      if (isViewer) return viewOnly();
      const scope = panelScope(mKey, property);
      const own = scope.own();
      const merged = own.find(item => item.type === 'net' && item.name === name);
      const parts = merged?.mergedSections;
      if (!merged || !Array.isArray(parts) || parts.length < 2) return showToast('This section does not have enough saved merge details to unpack.');
      if (parts.some(part => !part?.section?.name || !Array.isArray(part.subsections))) {
        return showToast('Cannot unpack: the saved merge details are incomplete.');
      }
      const originals = parts.map(part => part.section?.name).filter(Boolean);
      const conflicts = originals.filter(original => original !== merged.name
        && own.some(item => item !== merged && item.type === 'net' && item.name === original));
      if (conflicts.length) return showToast(`Cannot unpack: ${conflicts.map(original => `“${original}”`).join(', ')} already ${conflicts.length === 1 ? 'exists' : 'exist'} here.`);

      const currentParts = parts.map(part => ({
        ...copySection(part.section),
        subsections: [...(part.section.subsections || [])],
        roles: { ...(part.section.roles || {}) },
        subAbout: { ...(part.section.subAbout || {}) }
      }));
      const restoredName = new Map(parts.map((part, index) => [part.section.name, currentParts[index]]));
      const mappings = parts.flatMap(part => part.subsections.map(mapping => ({
        from: mapping.from, to: mapping.to, section: part.section.name
      })));
      const assigned = new Set(mappings.map(mapping => mapping.to));
      // Subsections added after the merge have no original home; keep them with the section that was retained.
      const retained = restoredName.get(merged.name) || currentParts[0];
      (merged.subsections || []).filter(sub => !assigned.has(sub)).forEach(sub => {
        if (!retained.subsections.includes(sub)) retained.subsections.push(sub);
        if (merged.roles?.[sub]) retained.roles[sub] = merged.roles[sub];
        if (merged.subAbout?.[sub]) retained.subAbout[sub] = merged.subAbout[sub];
      });
      mappings.forEach(mapping => {
        transactions.filter(item => scope.match(item) && item.type === 'net'
          && item.section === merged.name && item.category === mapping.to)
          .forEach(item => Object.assign(item, { section: mapping.section, category: mapping.from }));
      });
      const index = own.indexOf(merged);
      own.splice(index, 1, ...currentParts);
      saveTransactions();
      scope.save();
      renderLedger();
      showToast(`Unpacked “${name}” into ${currentParts.length} sections.`);
    }
    function copySection(section) {
      const copy = JSON.parse(JSON.stringify(section));
      delete copy.mergedSections;
      delete copy.mergedFrom;
      return copy;
    }
    const legacyUnpackState = { month: null, property: null, name: null };
    function legacyUnpackParts() {
      const merged = panelScope(legacyUnpackState.month, legacyUnpackState.property).own()
        .find(item => item.type === 'net' && item.name === legacyUnpackState.name);
      if (!merged) return { merged: null, names: [], subsections: [] };
      const names = [...new Set([merged.name, ...(Array.isArray(merged.mergedFrom) ? merged.mergedFrom : [])].filter(Boolean))];
      return { merged, names, subsections: merged.subsections || [] };
    }
    function renderLegacyUnpackDialog() {
      const { merged, names, subsections } = legacyUnpackParts();
      const list = document.querySelector('#legacy-unpack-list');
      if (!merged || names.length < 2) {
        list.innerHTML = '<p class="config-muted">This section no longer has enough merge history to unpack.</p>';
        return;
      }
      const options = names.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
      list.innerHTML = subsections.map((sub, index) =>
        `<label class="legacy-unpack-row"><span>${escapeHtml(sub)}</span><select data-legacy-unpack="${index}" aria-label="Restore ${escapeHtml(sub)} under">${options}</select></label>`
      ).join('') || '<p class="config-muted">This merged section has no subsections.</p>';
      list.querySelectorAll('[data-legacy-unpack]').forEach(select => { select.value = names.slice(1).find(name => subsections[Number(select.dataset.legacyUnpack)].endsWith(` (${name})`)) || merged.name; });
    }
    function openLegacyUnpackDialog(mKey, property, name) {
      if (isViewer) return viewOnly();
      const section = panelScope(mKey, property).sections().find(item => item.type === 'net' && item.name === name);
      if (!section || !Array.isArray(section.mergedFrom) || !section.mergedFrom.length) return showToast('This section does not have enough saved merge history to unpack.');
      Object.assign(legacyUnpackState, { month: mKey, property, name });
      document.querySelector('#legacy-unpack-where').textContent = `${regions[property].code} · ${panelScope(mKey, property).label}`;
      renderLegacyUnpackDialog();
      document.querySelector('#legacy-unpack-dialog').showModal();
    }
    function unpackLegacySection() {
      const { merged, names, subsections } = legacyUnpackParts();
      if (!merged || names.length < 2) return showToast('This section no longer has enough merge history to unpack.');
      const own = panelScope(legacyUnpackState.month, legacyUnpackState.property).own();
      const conflicts = names.filter(name => name !== merged.name
        && own.some(item => item !== merged && item.type === 'net' && item.name === name));
      if (conflicts.length) return showToast(`Cannot unpack: ${conflicts.map(name => `“${name}”`).join(', ')} already ${conflicts.length === 1 ? 'exists' : 'exist'} here.`);
      const destinations = [...document.querySelectorAll('#legacy-unpack-list [data-legacy-unpack]')].map(select => select.value);
      if (destinations.length !== subsections.length || destinations.some(name => !names.includes(name))) {
        return showToast('Choose a destination for every subsection first.');
      }
      const kind = ExpenseStore.sectionKind(merged);
      const currentParts = names.map(name => {
        const part = name === merged.name
          ? copySection(merged)
          : { name, type: 'net', kind, block: true, subsections: [], roles: {}, subAbout: {}, calc: ExpenseStore.defaultCalc(kind), closed: true,
            ...(merged.closedOn ? { closedOn: merged.closedOn } : {}) };
        part.subsections = [];
        part.roles = {};
        part.subAbout = {};
        delete part.mergedFrom;
        delete part.mergedSections;
        return part;
      });
      const byName = new Map(currentParts.map(part => [part.name, part]));
      const mappings = subsections.map((sub, index) => {
        const owner = byName.get(destinations[index]);
        const source = names.slice(1).find(name => sub.endsWith(` (${name})`));
        const originalName = source === owner.name ? sub.slice(0, -(source.length + 3)) : sub;
        owner.subsections.push(originalName);
        if (merged.roles?.[sub]) owner.roles[originalName] = merged.roles[sub];
        if (merged.subAbout?.[sub]) owner.subAbout[originalName] = merged.subAbout[sub];
        return { sub, originalName, owner: owner.name };
      });
      const scope = panelScope(legacyUnpackState.month, legacyUnpackState.property);
      mappings.forEach(({ sub, originalName, owner }) => {
        transactions.filter(item => scope.match(item) && item.type === 'net' && item.section === merged.name && item.category === sub)
          .forEach(item => Object.assign(item, { section: owner, category: originalName }));
      });
      currentParts.forEach(part => ExpenseStore.ensureCalc(part));
      own.splice(own.indexOf(merged), 1, ...currentParts);
      saveTransactions();
      scope.save();
      document.querySelector('#legacy-unpack-dialog').close();
      renderLedger();
      showToast(`Unpacked “${merged.name}” into ${currentParts.length} sections. Review their calculation settings.`);
    }
    function setupLegacyUnpackDialog() {
      const form = document.querySelector('#legacy-unpack-form');
      if (!form) return;
      form.addEventListener('submit', event => {
        event.preventDefault();
        unpackLegacySection();
      });
    }
    function saveEntryDraft(form) {
      const fields = form.elements;
      const { month, property, section, type, category } = form.dataset;
      const holder = section ? panelScope(month, property).sections().find(item => item.name === section) : null;
      if (holder?.closed) {
        entryDraft = null;
        renderLedger();
        return showToast(`“${section}” is closed. Reopen it to add to it.`);
      }
      const date = dateFromForm(fields, month);
      const parsed = ExpenseStore.readAmount(fields.amount.value);
      const amount = parsed.empty ? 0 : parsed.value; // left empty, an entry is 0 until its notes add up
      const moneyRole = ExpenseStore.SECTION_ROLES.roles[ExpenseStore.sectionKind(holder)].includes(form.dataset.moneyRole)
        ? form.dataset.moneyRole : '';
      const checks = [
        [fields.date || fields.day, Boolean(date)],
        [fields.description, fields.description.value.trim() !== ''],
        [fields.amount, !parsed.error && (moneyRole ? amount >= 0 : amount >= 0 || type === 'net')] // empty or 0 is allowed: a gift, or an entry its notes will add up
      ];
      checks.forEach(([input, ok]) => input.toggleAttribute('aria-invalid', !ok));
      const invalid = checks.find(([, ok]) => !ok);
      if (invalid) return invalid[0].focus();
      const created = { id: `new-${Date.now()}`, property, date, section, category, description: fields.description.value.trim(), place: fields.place.value.trim(), amount: Math.round(amount * 100), ...(parsed.formula && { formula: parsed.formula }), ...(moneyRole && { moneyRole }), type, ...panelScope(month, property).fields };
      const spill = moneyRole ? [] : stampMoneyLink(created, month, property);
      transactions.push(created, ...spill);
      saveTransactions();
      entryDraft = null;
      revealKey = catKey(month, property, type, category);
      renderLedger();
      showToast(`Saved to ${category}.`);
    }
    // Double-click edit of an entry or a note: same day/description/place/amount fields as when it was added.
    function saveEditDraft(form) {
      const item = transactions.find(t => t.id === form.dataset.entryId);
      if (!item) {
        editDraft = null;
        renderLedger();
        return showToast('Could not find that entry. Refresh and try again.');
      }
      const fields = form.elements;
      const isNote = form.dataset.ledgerForm === 'edit-note';
      const date = dateFromForm(fields, item.date.slice(0, 7));
      const parsed = ExpenseStore.readAmount(fields.amount.value);
      const amount = parsed.empty ? 0 : parsed.value;
      const checks = [
        [fields.date || fields.day, Boolean(date)],
        [fields.description, fields.description.value.trim() !== ''],
        [fields.amount, !parsed.error && (amount >= 0 || item.type === 'net')]
      ];
      checks.forEach(([input, ok]) => input.toggleAttribute('aria-invalid', !ok));
      const invalid = checks.find(([, ok]) => !ok);
      if (invalid) return invalid[0].focus();
      Object.assign(item, {
        date,
        description: fields.description.value.trim(),
        place: fields.place.value.trim(),
        amount: Math.round(amount * 100),
        formula: parsed.formula || undefined
      });
      if (item.moneyId && !item.moneyRef) {
        transactions.filter(linked => linked.moneyId === item.moneyId && linked.moneyRef).forEach(linked => {
          linked.moneyRef = { ...linked.moneyRef, date: item.date, description: item.description };
        });
      }
      saveTransactions();
      editDraft = null;
      renderLedger();
      showToast(isNote ? 'Note updated.' : 'Entry updated.');
    }
    // Deletes one ledger row and everything under it, limited to the month and currency the row is shown in.
    // Deleting a subsection also takes it off that month's own section list.
    // `section`, when given, keeps a subsection's removal inside that one section: two settlements may each have a
    // row called "My share", and clearing one must not take the other with it.

    // ---- Repayments linked to shared expenses (from the right-click menu) ----
    // A repayment is money you paid (an Expense) or received (an Income) to settle a shared expense. Right-click it and link it to
    // the shared block or entry it pays; or right-click the shared one and pick the repayment. Either way the same thing happens:
    // the repayment's block becomes a repayment block for that person (kept out of your expenses), and its money goes onto the
    // shared items, oldest first. If the shared side is smaller, the rest stays on the repayment as buffer for other things; if
    // it is larger, the repayment is used up entirely and the shared side keeps what is still open.
    const fmtLink = (minor, property) => exactMoney(minor, property);
    function repayPayerRows(target) {
      if (target.kind === 'entry') { const row = transactions.find(item => item.id === target.id); return row && !row.parentId ? [row] : []; }
      if (target.kind === 'subsection') return entriesOf(target.mKey, target.property, target.type, target.section, target.category);
      if (target.kind === 'section' && target.section) return entriesOf(target.mKey, target.property, target.type, target.section);
      return [];
    }
    // Can these rows be repayments at all? Returns what is wrong, or ''.
    function repayPayerProblem(rows) {
      if (!rows.length) return 'There is nothing here to use.';
      if (rows.some(row => row.eventId)) return 'Special card entries cannot be repayments.';
      if (rows.some(row => row.type !== 'income' && row.type !== 'expense')) return 'Only Income or Expenses entries can be repayments.';
      if (new Set(rows.map(row => row.type)).size > 1) return 'Money paid and money received cannot be mixed.';
      if (rows.some(row => row.sid && row.shared)) return 'A shared expense cannot also be a repayment.';
      if (rows.some(row => row.cleared?.id && !String(row.cleared.id).startsWith('rp:'))) return 'Part of this already records a settlement.';
      if (rows.some(row => row.moneyId)) return 'Part of this is linked to a loan.';
      if (!rows.some(row => store.entryTotal(row.id))) return 'It has no amount.';
      return '';
    }
    // The shared entries still open, for a payer of this type: money I paid settles what I owe; money I received settles what is owed me.
    function openSharedFor(type, property) {
      const wanted = type === 'expense' ? 'friend' : 'me';
      return sharedRows().filter(row => row.property === property && !row.eventId && (row.shared.by === 'friend') === (wanted === 'friend') && (store.sharedOwed(row)?.owed || 0) > 0)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    }
    // Groups rows by person, then by block (section › subsection): the picker's list.
    function groupSharedBlocks(rows) {
      const people = new Map();
      rows.forEach(row => {
        const who = row.shared.with;
        const person = people.get(who) || people.set(who, new Map()).get(who);
        const key = `${row.section || ''}›${row.category}`;
        (person.get(key) || person.set(key, { section: row.section || '', category: row.category, rows: [] }).get(key)).rows.push(row);
      });
      return people;
    }
    // One reusable dialog: a titled list of radio options, grouped, and a confirm button.
    function openLinkPicker({ title, subtitle, groups, confirm, onPick }) {
      let dialog = document.querySelector('#link-picker');
      if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'link-picker';
        dialog.className = 'modal month-dialog link-picker';
        document.body.append(dialog);
      }
      const options = [];
      const html = groups.map(group => `<section class="lp-group"><h3>${escapeHtml(group.head)}</h3>${group.options.map(option => {
        options.push(option);
        return `<label class="lp-option${option.indent ? ' is-sub' : ''}"><input type="radio" name="lp" value="${options.length - 1}"><span class="lp-what"><b>${escapeHtml(option.label)}</b><small>${escapeHtml(option.hint || '')}</small></span><em>${escapeHtml(option.amount || '')}</em></label>`;
      }).join('')}</section>`).join('') || '<p class="lp-none">Nothing to choose from.</p>';
      dialog.innerHTML = `<form method="dialog" novalidate><div class="modal-header"><div><p>${escapeHtml(subtitle || '')}</p><h2>${escapeHtml(title)}</h2></div><button type="button" class="icon-button" data-close-dialog aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button></div><div class="lp-list">${html}</div><div class="modal-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="primary-button">${escapeHtml(confirm)}</button></div></form>`;
      dialog.querySelectorAll('[data-close-dialog]').forEach(button => button.addEventListener('click', () => dialog.close()));
      dialog.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        const chosen = dialog.querySelector('[name="lp"]:checked');
        if (!chosen) return showToast('Choose one first.');
        dialog.close();
        onPick(options[Number(chosen.value)]);
      });
      dialog.showModal();
    }
    // Links payer rows to shared rows: registers the payer as a repayment for that person, then settles oldest first from each
    // payer's balance. `registry` is the place to register ({ section, category?, entry? }). `offsetTargets` are shared rows the other
    // way round (what they owe me, when I am the one paying) that were chosen to be counted with this payment: they are cleared in
    // full in the same settlement and added to the money, so only the difference leaves my pocket. Nothing is counted against anything
    // that was not chosen.
    function applyRepayLink(payerRows, sharedTargets, who, property, registry, offsetTargets = []) {
      if (isViewer) return viewOnly();
      if (!sharedTargets.length) return showToast('Tick the shared expenses this payment pays, as well as what you count with it.');
      const direction = payerRows[0].type === 'expense' ? 'i-owe-friend' : 'friend-owes-me';
      const opposite = direction === 'i-owe-friend' ? 'friend-owes-me' : 'i-owe-friend';
      // Worked out first, without saving anything, so a payment that does not add up changes nothing.
      const start = sharedBundle(property, who);
      const openRows = [...start.pending.receivable, ...start.pending.payable];
      const left = new Map(openRows.map(row => [`${row.id}|${row.direction}`, row.owed]));
      const counted = offsetTargets.map(target => openRows.find(row => row.id === target.sid && row.direction === opposite)).filter(row => row && row.owed);
      const countedTotal = counted.reduce((sum, row) => sum + row.owed, 0);
      const plans = [];
      payerRows.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id.localeCompare(b.id)).forEach((payer, index) => {
        const open = new Map(sharedTargets.map(target => [target.sid, left.get(`${target.sid}|${direction}`) || 0]));
        const plan = SharedLedger.planCounted({ balance: store.payerStats(payer).balance, targets: sharedTargets.slice().sort((a, b) => String(a.date).localeCompare(String(b.date))).map(target => target.sid), open, counted: index === 0 ? counted.map(row => ({ id: row.id, owed: row.owed })) : [] });
        plan.items.forEach(row => left.set(`${row.to}|${direction}`, (left.get(`${row.to}|${direction}`) || 0) - row.a));
        plans.push({ payer, items: plan.items, total: plan.total, extra: plan.countedTotal || 0, failed: !plan.ok });
      });
      const first = plans[0];
      if (countedTotal && (first.failed || first.total < countedTotal)) return showToast(`What you count with it (${fmtLink(countedTotal, property)}) is more than the expenses this payment pays off (${fmtLink(first.total, property)}). Count less, or tick more expenses to pay.`);
      const missing = payerRows.some(row => store.repayFor(row) !== who);
      if (missing) {
        const problem = repayProblem({ property, with: who, ...registry });
        if (problem && !/^Already covered/.test(problem)) return showToast(problem);
        if (!problem) trackSave(store.changeRepay({ property, with: who, ...registry }));
      }
      store.syncRepayFlags();
      let paid = 0;
      let buffer = 0;
      let still = 0;
      plans.forEach(({ payer, items, total, extra }) => {
        if (items.length) {
          const bundle = sharedBundle(property, who);
          const withCounted = extra ? [...items, ...counted.map(row => ({ to: row.id, a: row.owed }))] : items;
          const net = total - extra;
          const cash = direction === 'i-owe-friend' ? -net : net;
          const result = SharedLedger.settle({ entries: bundle.entries, settlements: bundle.settles, items: withCounted, cash, treatment: 'none' });
          if (!result.ok) return showToast(result.error);
          trackSave(store.saveSettle({ id: newSharedKey('st'), date: payer.date, property, with: who, items: result.settlement.items, cash: result.settlement.cash, forgiven: 0, treatment: 'none', via: store.repaySignature(payer), name: payer.description, link: true }));
          paid += net;
        }
        buffer += store.payerStats(payer).balance;
      });
      sharedTargets.forEach(target => { still += store.sharedOwed(target)?.owed || 0; });
      saveTransactions();
      renderLedger();
      showToast(paid || countedTotal
        ? `Paid ${fmtLink(paid, property)} to ${who}${countedTotal ? `, counting ${fmtLink(countedTotal, property)} owed the other way` : ''}.${buffer ? ` ${fmtLink(buffer, property)} is left on the repayment as buffer.` : ''}${still ? ` ${fmtLink(still, property)} is still open on the shared side.` : ''}`
        : 'Nothing was paid: the repayment has no balance left, or nothing was open.');
    }
    // Menu action, from the repayment side: pick the shared block or entry it pays.
    function repayToShared(target) {
      const rows = repayPayerRows(target);
      const problem = repayPayerProblem(rows);
      if (problem) return showToast(problem);
      const property = rows[0].property;
      // What this repayment covers now (its settlements), and what it could cover: both are listed, the covered ones ticked,
      // so the set can be changed in one go instead of untangling what is already counted first.
      const signatures = new Set(rows.map(row => store.repaySignature(row)));
      const mine = store.realSettleList().filter(settle => signatures.has(settle.via));
      const covered = new Map();
      mine.forEach(settle => (settle.items || []).forEach(item => covered.set(item.to, (covered.get(item.to) || 0) + Math.abs(Number(item.a) || 0))));
      const coveredWho = rows.map(row => store.repayFor(row)).find(Boolean) || null;
      // Items that are settled, by a payment whose repayment entry can no longer be found (its link was lost): shown in their own
      // area so they can be tied to this repayment again.
      const wantBy = rows[0].type === 'expense' ? 'friend' : 'me';
      const lost = store.lostSettles().filter(settle => settle.property === property);
      const lostAmount = new Map();
      lost.forEach(settle => (settle.items || []).forEach(item => {
        const row = sharedRows().find(entry => entry.sid === item.to);
        if (!row || row.property !== property || (row.shared.by === 'friend') !== (wantBy === 'friend')) return;
        lostAmount.set(item.to, (lostAmount.get(item.to) || 0) + Math.abs(Number(item.a) || 0));
      }));
      const candidates = new Map();
      openSharedFor(rows[0].type, property).forEach(row => candidates.set(row.id, row));
      sharedRows().filter(row => covered.has(row.sid) && row.property === property).forEach(row => candidates.set(row.id, row));
      sharedRows().filter(row => lostAmount.has(row.sid) && !covered.has(row.sid)).forEach(row => candidates.set(row.id, row));
      const listed = [...candidates.values()].filter(row => !(covered.size && coveredWho) || row.shared.with === coveredWho)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      if (!listed.length) return showToast(rows[0].type === 'expense' ? 'There is no shared expense open that you owe.' : 'There is no shared expense open that is owed to you.');
      const wholeOf = row => (store.sharedOwed(row)?.owed || 0) + (covered.get(row.sid) || 0);
      const pool = rows.reduce((sum, row) => sum + store.payerStats(row).total, 0);
      const coveredTotal = [...covered.values()].reduce((sum, value) => sum + value, 0);
      const manyPeople = new Set(listed.map(row => row.shared.with)).size > 1;
      const item = row => ({ row, amount: lostAmount.has(row.sid) && !covered.has(row.sid) ? lostAmount.get(row.sid) : wholeOf(row), covered: covered.get(row.sid) || 0, lost: lostAmount.has(row.sid) && !covered.has(row.sid), where: [manyPeople ? row.shared.with : '', row.section, row.category].filter(Boolean).join(' › ') });
      const groups = [
        { head: 'Covered by this repayment', checked: true, items: listed.filter(row => covered.has(row.sid)).map(item) },
        { head: 'Settled, but not linked to any repayment', checked: false, note: 'Their link was lost. Tick the ones this repayment paid to tie them to it again.', items: listed.filter(row => lostAmount.has(row.sid) && !covered.has(row.sid)).map(item) },
        { head: 'Not covered yet', checked: false, items: listed.filter(row => !covered.has(row.sid) && !lostAmount.has(row.sid)).map(item) }
      ];
      // What the other way round is open with the same person: they owe me, when I am the one paying (or what I owe them, when this is
      // money I received). Offered to be counted with this payment; none is ticked, and nothing is counted unless it is.
      const offsetRows = openSharedFor(rows[0].type === 'expense' ? 'income' : 'expense', property).filter(row => !coveredWho || row.shared.with === coveredWho);
      if (offsetRows.length) groups.push({
        head: rows[0].type === 'expense' ? 'They owe me: count it with this payment' : 'I owe them: count it with this payment',
        note: 'Tick what you also get back (or owe). It is added to the money in this repayment, and the final settlement is the difference. Nothing is counted unless you tick it.',
        checked: false, offset: true,
        items: offsetRows.map(row => ({ row, amount: store.sharedOwed(row)?.owed || 0, covered: 0, lost: false, offset: true, where: [manyPeople ? row.shared.with : '', row.section, row.category].filter(Boolean).join(' › ') }))
      });
      const groupsShown = groups.filter(group => group.items.length);
      const registry = target.kind === 'entry'
        ? { section: rows[0].section, category: rows[0].category, entry: { date: rows[0].date, description: rows[0].description, amount: Number(rows[0].amount) } }
        : { section: target.section, ...(target.kind === 'subsection' ? { category: target.category } : {}) };
      openCoveragePicker({
        title: covered.size ? 'What does this repayment cover?' : 'Which shared expenses does it pay?',
        subtitle: `${fmtLink(pool, property)} in this repayment${coveredTotal ? ` · ${fmtLink(coveredTotal, property)} covers now` : ''} · ${rows.length === 1 ? rows[0].description : target.label}`,
        groups: groupsShown, pool, property, confirm: covered.size ? 'Save coverage' : 'Link and pay',
        onSave: (chosen, offset = []) => {
          if (new Set([...chosen, ...offset].map(item => item.shared.with)).size > 1) return showToast('Choose shared expenses of one person.');
          const who = chosen[0]?.shared.with || offset[0]?.shared.with || coveredWho;
          const chosenSids = new Set(chosen.map(row => row.sid));
          // What it covers is kept as it is: only what was unticked is taken back, and only what is newly ticked is paid, from
          // whatever the repayment has left. Nothing already counted is worked out again.
          let changed = false;
          mine.forEach(settle => {
            const keep = (settle.items || []).filter(item => chosenSids.has(item.to));
            if (keep.length === (settle.items || []).length) return;
            changed = true;
            if (!keep.length) return trackSave(store.removeSettle(settle.id));
            const { year, ...saved } = settle;
            const total = keep.reduce((sum, item) => sum + Math.abs(Number(item.a) || 0), 0);
            trackSave(store.saveSettle({ ...saved, items: keep, cash: (settle.cash < 0 ? -1 : 1) * total }));
          });
          // Settled items whose link was lost, and ticked here: their payments are tied to this repayment again (a payment that
          // also paid unticked items is split, so the unticked ones stay as they were).
          const relink = chosen.filter(row => lostAmount.has(row.sid) && !covered.has(row.sid));
          const relinkSids = new Set(relink.map(row => row.sid));
          if (relink.length) {
            const payers = rows.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
            lost.forEach(settle => {
              const items = settle.items || [];
              const take = items.filter(item => relinkSids.has(item.to));
              if (!take.length) return;
              const sum = list => list.reduce((total, item) => total + Math.abs(Number(item.a) || 0), 0);
              const payer = payers.find(row => store.payerStats(row).balance >= sum(take)) || payers[0];
              const sign = settle.cash < 0 ? -1 : 1;
              const { year, ...saved } = settle;
              const via = store.repaySignature(payer);
              if (take.length === items.length) trackSave(store.saveSettle({ ...saved, via }));
              else {
                const rest = items.filter(item => !relinkSids.has(item.to));
                trackSave(store.saveSettle({ ...saved, items: rest, cash: sign * sum(rest) }));
                trackSave(store.saveSettle({ ...saved, id: newSharedKey('st'), items: take, cash: sign * sum(take), via }));
              }
              changed = true;
            });
          }
          const added = chosen.filter(row => !covered.has(row.sid) && !relinkSids.has(row.sid));
          if (added.length || offset.length) return applyRepayLink(rows, added, who, property, registry, offset);
          saveTransactions();
          renderLedger();
          showToast(changed ? 'Coverage saved; what it still covers was kept as it was.' : 'No change.');
        }
      });
    }
    // The picker for a repayment's coverage: the shared expenses it covers (ticked) and, below, those it does not cover yet
    // (not ticked). Ticking an area's heading ticks all of it. The line under the list says how much of the repayment the ticks use.
    function openCoveragePicker({ title, subtitle, groups, pool, property, confirm, onSave }) {
      let dialog = document.querySelector('#link-picker');
      if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'link-picker';
        dialog.className = 'modal month-dialog link-picker';
        document.body.append(dialog);
      }
      const rowsById = new Map();
      // Laid out as the ledger lays out its entries: tick, day, description, amount. Two areas: what is covered (ticked) and
      // what is not yet (unticked).
      const html = groups.map(group => `<section class="lp-group"><h3><label><input type="checkbox" data-lp-area> ${escapeHtml(group.head)} <small>${group.items.length}</small></label><em class="lp-sum"></em></h3>${group.note ? `<p class="lp-note">${escapeHtml(group.note)}</p>` : ''}${group.items.map(entry => {
        rowsById.set(entry.row.id, entry);
        return `<label class="lp-entry" title="${escapeHtml(entry.where)}"><input type="checkbox" data-lp-row="${escapeHtml(entry.row.id)}"${group.checked ? ' checked' : ''}><time>${escapeHtml(String(entry.row.date).slice(5))}</time><span class="lp-what"><b>${escapeHtml(entry.row.description)}</b><small>${escapeHtml(entry.where)}${entry.covered ? ` · covers ${escapeHtml(fmtLink(entry.covered, property))}` : ''}${entry.lost ? ' · settled, link lost' : ''}</small></span><em>${escapeHtml(fmtLink(entry.amount, property))}</em></label>`;
      }).join('')}</section>`).join('');
      dialog.innerHTML = `<form method="dialog" novalidate><div class="modal-header"><div><p>${escapeHtml(subtitle || '')}</p><h2>${escapeHtml(title)}</h2></div><button type="button" class="icon-button" data-close-dialog aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button></div><div class="lp-list">${html}</div><p class="lp-total" aria-live="polite"></p><div class="modal-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="primary-button">${escapeHtml(confirm)}</button></div></form>`;
      const form = dialog.querySelector('form');
      const chosenRows = () => [...form.querySelectorAll('[data-lp-row]')].filter(box => box.checked).map(box => rowsById.get(box.dataset.lpRow));
      const refresh = () => {
        // An area's box follows its entries.
        form.querySelectorAll('.lp-group').forEach(section => {
          const own = [...section.querySelectorAll('[data-lp-row]')];
          const head = section.querySelector('[data-lp-area]');
          head.checked = own.every(box => box.checked);
          head.indeterminate = !head.checked && own.some(box => box.checked);
          // What is ticked in this list, added up, beside its heading.
          const ticked = own.filter(box => box.checked).map(box => rowsById.get(box.dataset.lpRow));
          section.querySelector('.lp-sum').textContent = ticked.length ? `${ticked.length} ticked · ${fmtLink(ticked.reduce((sum, entry) => sum + entry.amount, 0), property)}` : '';
        });
        const picked = chosenRows();
        const wanted = picked.filter(entry => !entry.offset).reduce((sum, entry) => sum + entry.amount, 0);
        const counted = picked.filter(entry => entry.offset).reduce((sum, entry) => sum + entry.amount, 0);
        const money = pool + counted;
        form.querySelector('.lp-total').textContent = counted
          ? `Pays ${fmtLink(wanted, property)} with ${fmtLink(pool, property)} here + ${fmtLink(counted, property)} counted = ${fmtLink(money, property)}${wanted > money ? ` · ${fmtLink(wanted - money, property)} stays open` : wanted < counted ? ' · you count more than you pay: untick some' : wanted < money ? ` · ${fmtLink(money - wanted, property)} is left as buffer` : ''}`
          : `Selected ${fmtLink(wanted, property)} of ${fmtLink(pool, property)}${wanted > pool ? ` · ${fmtLink(wanted - pool, property)} stays open` : wanted < pool ? ` · ${fmtLink(pool - wanted, property)} is left as buffer` : ''}`;
      };
      form.addEventListener('change', event => {
        const head = event.target.closest('[data-lp-area]');
        if (head) head.closest('.lp-group').querySelectorAll('[data-lp-row]').forEach(box => { box.checked = head.checked; });
        refresh();
      });
      dialog.querySelectorAll('[data-close-dialog]').forEach(button => button.addEventListener('click', () => dialog.close()));
      form.addEventListener('submit', event => {
        event.preventDefault();
        dialog.close();
        const picked = chosenRows();
        onSave(picked.filter(entry => !entry.offset).map(entry => entry.row), picked.filter(entry => entry.offset).map(entry => entry.row));
      });
      refresh();
      dialog.showModal();
    }
    // Menu action, from the shared side: pick the repayment block or entry that pays it.
    function repayFromPayer(target, sharedSide, direction) {
      const property = sharedSide[0].property;
      const who = sharedSide[0].shared.with;
      const type = direction === 'i-owe-friend' ? 'expense' : 'income';
      const usable = transactions.filter(row => !row.parentId && !row.eventId && row.property === property && row.type === type && !(row.sid && row.shared) && !repayPayerProblem([row])
        && (store.repayFor(row) === who || !store.repayFor(row)) && store.payerStats(row).balance > 0)
        .sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (!usable.length) return showToast(type === 'expense' ? 'There is no expense of yours to pay it with.' : 'There is no income entry to collect it with.');
      const blocks = new Map();
      usable.forEach(row => { const key = `${row.section || ''}›${row.category}`; (blocks.get(key) || blocks.set(key, { section: row.section || '', category: row.category, rows: [] }).get(key)).rows.push(row); });
      const groups = [{ head: type === 'expense' ? 'Money I paid (expenses)' : 'Money I received (income)', options: [...blocks.values()].slice(0, 40).flatMap(block => [
        { label: block.category, hint: `${block.section ? `${block.section} · ` : ''}whole subsection, ${block.rows.length} ${block.rows.length === 1 ? 'entry' : 'entries'}`, amount: fmtLink(block.rows.reduce((sum, row) => sum + store.payerStats(row).balance, 0), property), rows: block.rows, registry: { section: block.section, category: block.category } },
        ...block.rows.slice(0, 15).map(row => ({ indent: true, label: row.description, hint: row.date, amount: fmtLink(store.payerStats(row).balance, property), rows: [row], registry: { section: row.section, category: row.category, entry: { date: row.date, description: row.description, amount: Number(row.amount) } } }))
      ]) }];
      const owedNow = sharedSide.reduce((sum, row) => sum + (store.sharedOwed(row)?.owed || 0), 0);
      openLinkPicker({ title: 'Which repayment pays it?', subtitle: `${fmtLink(owedNow, property)} open · ${who}`, groups, confirm: 'Link and pay',
        onPick: option => applyRepayLink(option.rows, sharedSide, who, property, option.registry) });
    }
    // Moves what a person still owes me on shared expenses I paid into one of my settlement sections, as money I laid out for
    // them: an entry in its "paid for the group" subsection, the whole amount theirs. The shared expense itself stays as it
    // is (my own half remains my expense); its open amount is marked as counted elsewhere, with no cash and no effect on
    // income or expenses, so the same money is never asked for twice. From then on the settlement section carries it:
    // what they pay back there (a "settled up" entry) closes it, as with anything else I laid out for them.
    function countShareInSettlement(target, rows, sectionName) {
      if (isViewer) return viewOnly();
      const { mKey, property } = target;
      const scope = panelScope(mKey, property);
      const section = scope.own().find(item => item.type === 'net' && item.name === sectionName && ExpenseStore.sectionKind(item) === 'settlement');
      if (!section) return showToast('Could not find that settlement.');
      if (section.closed) return showToast(`“${section.name}” is closed. Reopen it first.`);
      const made = [];
      const settles = [];
      for (const row of rows) {
        const who = row.shared.with;
        const owed = store.sharedOwed(row)?.owed || 0;
        if (owed <= 0) continue;
        const bundle = sharedBundle(property, who);
        const open = bundle.pending.receivable.find(item => item.id === row.sid);
        if (!open) continue;
        const result = SharedLedger.settle({ entries: bundle.entries, settlements: bundle.settles, items: [{ to: row.sid, a: owed }], cash: 0, treatment: 'none' });
        if (!result.ok) return showToast(result.error);
        made.push({ row, who, owed, result });
      }
      if (!made.length) return showToast('Nothing is open on these for them to pay.');
      let sub = section.subsections.find(name => ExpenseStore.subsectionRole(section, name) === 'cost');
      if (!sub) {
        sub = 'Paid for them';
        if (!section.subsections.includes(sub)) section.subsections.push(sub);
        (section.roles ||= {})[sub] = 'cost';
      }
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      made.forEach(({ row, who, owed, result }) => {
        trackSave(store.saveSettle({ id: newSharedKey('st'), date: today, property, with: who, items: result.settlement.items, cash: 0, forgiven: result.settlement.forgiven, treatment: 'none', name: `Counted in “${section.name}”`, note: `${who}'s part of “${row.description}” is now money I paid for them in “${section.name}”` }));
        transactions.push({
          id: newRowId(), property, date: dateIn(mKey, row.date), section: section.name, category: sub,
          description: `${row.description} (${who}'s part)`, place: '', amount: -owed, type: 'net', split: { m: 'none' }, ...scope.fields
        });
        settles.push(owed);
      });
      scope.save();
      saveTransactions();
      revealKey = catKey(mKey, property, 'net', sub);
      renderLedger();
      showToast(`${fmtLink(settles.reduce((sum, value) => sum + value, 0), property)} now counts in “${section.name}” as money I paid for them. Entries there that they pay back will close it.`);
    }
    // What paid a shared expense, from the expense's side: every payment with the repayment entry it came from, or a note that the
    // entry is missing. A payment made from a repayment can be unlinked (the item becomes open again) or, when its entry is
    // missing, linked to another repayment entry. Payments recorded as cash in the shared panel are undone there.
    const paymentLinks = { rows: [], draw: null };
    function openPaymentLinks(rows) {
      let dialog = document.querySelector('#payment-links');
      if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'payment-links';
        dialog.className = 'modal month-dialog payment-links';
        document.body.append(dialog);
        dialog.addEventListener('click', event => {
          if (event.target.closest('[data-close-dialog]')) return dialog.close();
          const unlink = event.target.closest('[data-pl-unlink]');
          const relink = event.target.closest('[data-pl-relink]');
          const [kind, settleId, sid] = (unlink?.dataset.plUnlink || relink?.dataset.plRelink || '').split('|');
          if (!kind) return;
          const settle = store.realSettleList().find(item => item.id === settleId);
          const row = paymentLinks.rows.find(item => item.sid === sid);
          if (!settle || !row) return showToast('That payment is gone. Reopen this list.');
          if (isViewer) return viewOnly();
          if (relink) return relinkPayment(settle, row, () => paymentLinks.draw());
          if (!window.confirm(`Unlink this payment from “${row.description}”? The ${exactMoney(store.paymentsOn(sid).find(item => item.settle.id === settleId)?.amount, row.property)} it paid becomes open again; the repayment entry gets it back.`)) return;
          unlinkPayment(settle, sid);
          paymentLinks.draw();
        });
      }
      const draw = () => {
        const sections = rows.map(row => {
          const payments = store.paymentsOn(row.sid);
          const owed = store.sharedOwed(row)?.owed || 0;
          const lines = payments.map(({ settle, amount }) => {
            const source = settle.via ? store.rowBySignature(settle.via) : null;
            const linked = Boolean(settle.via || settle.link);
            const where = source ? `from “${source.description}” · ${source.date}` : linked ? 'its repayment entry is missing: link lost' : `cash settlement “${settle.name || 'Settled'}” (undo it in the shared panel)`;
            const buttons = linked ? `<button type="button" class="quiet-button" data-pl-unlink="u|${escapeHtml(settle.id)}|${escapeHtml(row.sid)}">Unlink</button>${source ? '' : `<button type="button" class="quiet-button" data-pl-relink="r|${escapeHtml(settle.id)}|${escapeHtml(row.sid)}">Link to…</button>`}` : '';
            return `<div class="pl-line${source || !linked ? '' : ' is-lost'}"><span>${escapeHtml(settle.date)}</span><span class="pl-what"><b>${escapeHtml(exactMoney(amount, row.property))}</b><small>${escapeHtml(where)}</small></span><span class="pl-actions">${buttons}</span></div>`;
          }).join('') || '<p class="ledger-none">Nothing has paid this yet.</p>';
          return `<section class="lp-group"><h3>${escapeHtml(row.description)} · ${escapeHtml(row.date)}<small> · ${owed ? `${escapeHtml(exactMoney(owed, row.property))} open` : 'settled'}</small></h3>${lines}</section>`;
        }).join('');
        dialog.innerHTML = `<div class="modal-header"><div><p>Payments and links</p><h2>${escapeHtml(rows.length === 1 ? rows[0].description : `${rows.length} shared expenses`)}</h2></div><button type="button" class="icon-button" data-close-dialog aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button></div><div class="lp-list">${sections}</div>`;
      };
      paymentLinks.rows = rows;
      paymentLinks.draw = draw;
      draw();
      dialog.showModal();
    }
    // Takes one item off a payment made from a repayment: the payment keeps its other items, or goes if it had no others.
    function unlinkPayment(settle, sid) {
      const keep = (settle.items || []).filter(item => item.to !== sid);
      if (!keep.length) trackSave(store.removeSettle(settle.id));
      else {
        const { year, ...saved } = settle;
        const total = keep.reduce((sum, item) => sum + Math.abs(Number(item.a) || 0), 0);
        trackSave(store.saveSettle({ ...saved, items: keep, cash: (settle.cash < 0 ? -1 : 1) * total }));
      }
      saveTransactions();
      renderLedger();
      showToast('Unlinked. It is open again, and the repayment has that amount free.');
    }
    // Links a payment whose entry is missing to one of the person's repayment entries, chosen from a list.
    function relinkPayment(settle, row, done) {
      const who = row.shared.with;
      const type = row.shared.by === 'friend' ? 'expense' : 'income';
      const need = store.paymentsOn(row.sid).find(item => item.settle.id === settle.id)?.amount || 0;
      const usable = transactions.filter(item => !item.parentId && !item.eventId && item.property === row.property && item.type === type && store.repayFor(item) === who && !repayPayerProblem([item]))
        .sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (!usable.length) return showToast('This person has no repayment entry to link to. Right-click an entry and use it as a repayment first.');
      openLinkPicker({
        title: 'Which repayment paid it?', subtitle: `${exactMoney(need, row.property)} · ${row.description}`, confirm: 'Link',
        groups: [{ head: type === 'expense' ? 'Money I paid' : 'Money I received', options: usable.slice(0, 60).map(item => ({ label: item.description, hint: `${item.date} · ${exactMoney(store.payerStats(item).balance, row.property)} free of ${exactMoney(store.payerStats(item).total, row.property)}`, amount: exactMoney(store.payerStats(item).total, row.property), item })) }],
        onPick: option => {
          const { year, ...saved } = settle;
          trackSave(store.saveSettle({ ...saved, via: store.repaySignature(option.item) }));
          saveTransactions();
          renderLedger();
          showToast(store.payerStats(option.item).used > store.payerStats(option.item).total ? 'Linked, but that entry has paid more than it holds. Check its payments.' : 'Linked.');
          done?.();
        }
      });
    }
    // The menu lines. Only what fits is offered: a repayment can only pay shared expenses, and a shared one can only be paid by a repayment.
    function repayLinkItems(target) {
      if (isViewer || target.mKey.startsWith('ev:') || !['entry', 'subsection', 'section'].includes(target.kind) || (target.kind === 'section' && !target.section)) return [];
      const rows = repayPayerRows(target);
      if (!rows.length) return [];
      const sharedHere = rows.filter(row => row.sid && row.shared);
      if (sharedHere.length) {
        const open = sharedHere.filter(row => (store.sharedOwed(row)?.owed || 0) > 0);
        const items = [];
        // Whatever state it is in, the payments on a shared expense can be looked at and unlinked from here.
        if (sharedHere.some(row => store.paymentsOn(row.sid).length)) items.push({ icon: 'unlink', label: 'Payments and links…', hint: 'see what paid it; unlink or relink a payment', run: () => openPaymentLinks(sharedHere) });
        ['i-owe-friend', 'friend-owes-me'].forEach(direction => {
          const mine = open.filter(row => (row.shared.by === 'friend') === (direction === 'i-owe-friend'));
          if (mine.length) items.push({ icon: 'coin', label: direction === 'i-owe-friend' ? 'Pay it from a repayment…' : 'Collect it with a repayment…', hint: direction === 'i-owe-friend' ? 'link an expense of yours that paid it' : 'link income that paid you back', run: () => repayFromPayer(target, mine, direction) });
        });
        // What they owe me on expenses I paid can be carried into one of my settlements instead, as money I laid out for them.
        const theirs = open.filter(row => row.shared.by !== 'friend');
        const settlements = target.mKey.startsWith('ev:') ? [] : panelScope(target.mKey, target.property).sections().filter(item => item.type === 'net' && !item.closed && ExpenseStore.sectionKind(item) === 'settlement');
        if (theirs.length && settlements.length) {
          items.push({ icon: 'transfer-in', label: 'Count their part in a settlement…', hint: 'as money I paid for them; the expense stays as it is',
            submenu: { title: 'Count their part in…', subtitle: target.label || '', items: settlements.map(section => ({ icon: 'arrows-exchange', label: section.name, hint: 'settlement', run: () => countShareInSettlement(target, theirs, section.name) })) } });
        }
        return items;
      }
      if (repayPayerProblem(rows)) return [];
      // Offered while anything is open, anything is covered by these, or any payment has lost its entry: otherwise a fully settled
      // ledger would leave no way in to relink them.
      if (!openSharedFor(rows[0].type, rows[0].property).length && !store.lostSettles().length && !rows.some(row => store.payerStats(row).used)) return [];
      return [{ icon: 'arrows-exchange', label: 'Use as repayment for a shared expense…', hint: rows[0].type === 'expense' ? 'money I paid, to settle what I owe' : 'money I received, to settle what I am owed', run: () => repayToShared(target) }];
    }
    // The pie on a row: one other end goes straight there; several are listed.
    function openJumpList(list) {
      let dialog = document.querySelector('#jump-list');
      if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'jump-list';
        dialog.className = 'modal month-dialog link-picker';
        document.body.append(dialog);
        dialog.addEventListener('click', event => {
          if (event.target.closest('[data-close-dialog]')) return dialog.close();
          const go = event.target.closest('[data-jump]');
          if (go) { dialog.close(); openSearchResult(JSON.parse(go.dataset.jump)); }
        });
      }
      dialog.innerHTML = `<div class="modal-header"><div><p>Linked</p><h2>Go to…</h2></div><button type="button" class="icon-button" data-close-dialog aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button></div><div class="lp-list">${list.map(jump => {
        const row = transactions.find(item => item.id === jump.entryId);
        return `<button type="button" class="lp-go" data-jump="${escapeHtml(JSON.stringify(jump))}"><b>${escapeHtml(row?.description || 'Entry')}</b><small>${escapeHtml(row?.date || '')}</small></button>`;
      }).join('')}</div>`;
      dialog.showModal();
    }

    // ---- The dustbin: the last 25 deleted things, restorable ----
    function binSubsection(scope, { month, property, type, within, category }, items, adjust = [], settles = [], extra = {}) {
      const holder = scope.own().find(item => item.type === type && (!within || item.name === within) && item.subsections.includes(category));
      trackSave(store.addTrash({
        kind: 'category', label: category, detail: `${scope.label} · ${property.toUpperCase()}${items.length ? ` · ${items.length} ${items.length === 1 ? 'item' : 'items'}` : ''}`,
        mKey: month, property, type, within: within || '', category, items, adjust, settles, ...extra,
        sectionName: holder?.name || '', role: holder?.roles?.[category] || '', about: holder?.subAbout?.[category] || ''
      }));
    }
    function updateTrashBadge() {
      const count = store.trashList.length;
      const badge = document.querySelector('#trash-count');
      if (!badge) return;
      badge.hidden = true; // the count is shown inside the bin, not on its icon
      badge.textContent = String(count);
      const button = document.querySelector('#trash-button');
      if (button) button.hidden = isViewer;
    }
    const TRASH_KIND = { entry: ['receipt', 'Entry'], note: ['corner-down-right', 'Note'], category: ['folder', 'Subsection'], section: ['layout-list', 'Section'], 'money-card': ['cash', 'Money card'] };
    function openTrashDialog() {
      let dialog = document.querySelector('#trash-dialog');
      if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'trash-dialog';
        dialog.className = 'modal month-dialog trash-dialog';
        document.body.append(dialog);
        dialog.addEventListener('click', event => {
          if (event.target.closest('[data-close-dialog]')) return dialog.close();
          const restore = event.target.closest('[data-trash-restore]');
          if (restore) return restoreTrash(restore.dataset.trashRestore);
          const drop = event.target.closest('[data-trash-drop]');
          if (drop) { trackSave(store.removeTrash(drop.dataset.trashDrop)); updateTrashBadge(); return renderTrashDialog(); }
          if (event.target.closest('[data-trash-empty]') && window.confirm('Remove everything in the bin for good?')) { trackSave(store.clearTrash()); updateTrashBadge(); renderTrashDialog(); }
        });
      }
      renderTrashDialog();
      dialog.showModal();
    }
    function renderTrashDialog() {
      const dialog = document.querySelector('#trash-dialog');
      if (!dialog) return;
      const list = store.trashList;
      dialog.innerHTML = `<div class="modal-header"><div><p>Recently deleted</p><h2>Dustbin</h2></div><button type="button" class="icon-button" data-close-dialog aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button></div>
        <p class="trash-note"><b>${list.length} of 25</b> kept, newest first. A new deletion over 25 pushes out the oldest.</p>
        <ul class="trash-list">${list.map(item => {
          const [icon, word] = TRASH_KIND[item.kind] || ['trash', 'Item'];
          const when = new Date(item.at);
          const extra = item.kind === 'entry' && item.items?.length > 1 ? ` · +${item.items.length - 1} ${item.items.length === 2 ? 'note' : 'notes'}` : '';
          return `<li><i class="ti ti-${icon}" aria-hidden="true"></i><span class="trash-what"><b>${escapeHtml(item.label || '(no name)')}</b><small>${word} · ${escapeHtml(item.detail || '')}${extra} · ${escapeHtml(when.toLocaleDateString())} ${escapeHtml(when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</small></span><button type="button" class="quiet-button" data-trash-restore="${escapeHtml(item.id)}">Restore</button><button type="button" class="icon-button trash-drop" data-trash-drop="${escapeHtml(item.id)}" aria-label="Delete for good" title="Delete for good"><i class="ti ti-x" aria-hidden="true"></i></button></li>`;
        }).join('') || '<li class="trash-empty">Nothing deleted recently.</li>'}</ul>
        <div class="modal-actions"><button type="button" class="quiet-button" data-trash-empty${list.length ? '' : ' disabled'}>Empty the bin</button><button type="button" class="primary-button" data-close-dialog>Close</button></div>`;
    }
    async function restoreTrash(id) {
      const rec = store.trashList.find(item => item.id === id);
      if (!rec) return;
      if (isViewer) return viewOnly();
      const done = () => {
        (rec.adjust || []).forEach(adjustId => trackSave(store.removeSettle(adjustId)));
        (rec.settles || []).forEach(settle => trackSave(store.saveSettle(settle)));
        trackSave(store.removeTrash(id));
        updateTrashBadge();
        renderTrashDialog();
        renderLedger();
        if (moneyPageOpen()) renderMoneyPage();
        showToast(`Restored “${rec.label}”.`);
      };
      if (rec.kind === 'money-card') {
        const parts = rec.moneyCardSections || [];
        const months = [...new Set([...parts.map(part => part.mKey), ...(rec.items || []).map(item => item.date.slice(0, 7))])];
        try {
          await Promise.all(months.map(mKey => {
            const [year, monthIndex] = yearMonthOf(mKey);
            return store.ensureMonth(year, monthIndex);
          }));
        } catch (error) {
          return showToast('Could not load every month for this Money card. Try again.');
        }
        for (const { mKey, sectionData } of parts) {
          const [year, monthIndex] = yearMonthOf(mKey);
          const sections = store.ownSections(year, monthIndex, rec.property);
          if (sections.some(item => item.name === sectionData.name)) {
            return showToast(`A section named “${sectionData.name}” already exists in ${mKey}. Rename or remove it before restoring this card.`);
          }
        }
        parts.forEach(({ mKey, sectionData }) => {
          const [year, monthIndex] = yearMonthOf(mKey);
          store.ownSections(year, monthIndex, rec.property).push(JSON.parse(JSON.stringify(sectionData)));
          trackSave(store.saveMonthSections(year, monthIndex, rec.property, store.ownSections(year, monthIndex, rec.property)));
        });
        const items = JSON.parse(JSON.stringify(rec.items || []));
        const stamp = Date.now().toString(36);
        const renamed = new Map(items.map(item => [item.id, `${item.id}-r${stamp}`]));
        items.forEach(item => {
          item.id = renamed.get(item.id);
          if (item.parentId && renamed.has(item.parentId)) item.parentId = renamed.get(item.parentId);
          transactions.push(item);
        });
        saveTransactions();
        return done();
      }
      // Where it goes: the place it was deleted from; failing that, the month of the items themselves; failing that (nothing says where),
      // this month, and everything comes back inside a section called "Restored". The same section is used when the place is known but
      // its section or subsection is gone, so a restored entry always has somewhere to show.
      const RESTORED = 'Restored';
      const loose = rec.items || [];
      const firstItem = loose.find(item => !item.parentId) || loose[0];
      let lost = false;
      let mKey = rec.mKey || (firstItem?.date ? String(firstItem.date).slice(0, 7) : '');
      const property = rec.property || firstItem?.property || Object.keys(regions)[0];
      if (!mKey) { const now = new Date(); mKey = keyOf(now.getFullYear(), now.getMonth()); lost = true; }
      const scope = panelScope(mKey, property);
      // A section is back under its own name, or as "Restored" when nothing says where it was.
      if (rec.kind === 'section') {
        const own = scope.own();
        const data = JSON.parse(JSON.stringify(rec.sectionData || { name: RESTORED, type: rec.type || 'expense', subsections: [] }));
        if (lost) {
          const there = own.find(item => item.name === RESTORED && item.type === data.type);
          if (there) data.subsections?.forEach(sub => { if (!there.subsections.includes(sub)) there.subsections.push(sub); });
          else own.push({ ...data, name: RESTORED });
        } else {
          if (own.some(item => item.name === data.name && item.type === data.type)) return showToast(`A section named “${data.name}” already exists there.`);
          own.push(data);
        }
        scope.save();
        return done();
      }
      // The months the items belong to must be loaded before they can be put back.
      const months = new Set(mKey.startsWith('ev:') ? [] : loose.map(item => String(item.date).slice(0, 7)));
      try { await Promise.all([...months].map(key => store.ensureMonth(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1))); } catch (error) { return showToast('Could not load that month. Try again.'); }
      const items = JSON.parse(JSON.stringify(rec.items || []));
      const stamp = Date.now().toString(36);
      const renamed = new Map(items.map(item => [item.id, `${item.id}-r${stamp}`]));
      if (rec.kind === 'note' && !transactions.some(row => row.id === items[0]?.parentId)) return showToast('The entry this note belonged to is gone. Restore that first.');
      items.forEach(item => {
        item.id = renamed.get(item.id);
        if (item.parentId && renamed.has(item.parentId)) item.parentId = renamed.get(item.parentId);
        transactions.push(item);
      });
      (rec.moneyLinks || []).forEach(link => {
        const row = transactions.find(item => item.id === link.id);
        const source = transactions.find(item => item.moneyId === link.moneyId && !item.moneyRef && !item.parentId);
        if (row && source) {
          Object.assign(row, { moneyId: link.moneyId, moneyRef: JSON.parse(JSON.stringify(link.moneyRef)) });
          delete row.moneyBuffer;
        }
      });
      // Its subsection (and section) must be on the month's list again, or the entry would have nowhere to show.
      const first = items.find(item => !item.parentId);
      const type = rec.type || first?.type || 'expense';
      const sectionName = rec.sectionName || rec.within || first?.section;
      const own = scope.own();
      const holder = lost ? null : own.find(item => item.type === type && (!sectionName || item.name === sectionName)) || own.find(item => item.type === type);
      const category = rec.category || first?.category;
      if (holder && category) {
        if (!holder.subsections.includes(category)) {
          holder.subsections.push(category);
          if (rec.role) (holder.roles ||= {})[category] = rec.role;
          if (rec.about) (holder.subAbout ||= {})[category] = rec.about;
          scope.save();
        }
      } else {
        // No section of that kind to go back to: they come back in "Restored", under a subsection of the same name.
        let place = own.find(item => item.name === RESTORED && item.type === type);
        if (!place) own.push(place = { name: RESTORED, type, subsections: [] });
        if (!place.subsections.includes(RESTORED)) place.subsections.push(RESTORED);
        items.forEach(item => { item.section = RESTORED; item.category = RESTORED; });
        scope.save();
      }
      saveTransactions();
      done();
    }
    function deleteRow({ deleteRow: kind, entryId, month, property, type, section, category }) {
      const within = type === 'net' && section ? section : null;
      const inRow = {
        note: item => item.id === entryId,
        entry: item => item.id === entryId,
        category: item => !item.parentId && panelScope(month, property).match(item) && item.type === type && item.category === category && (!within || item.section === within)
      }[kind];
      const rows = transactions.filter(inRow);
      const rowScope = month ? panelScope(month, property) : null;
      const emptyListed = kind === 'category' && !rows.length && rowScope.sections().some(item => item.type === type && (!within || item.name === within) && item.subsections.includes(category));
      if (emptyListed) {
        if (!window.confirm(`Remove the empty subsection "${category}" from ${rowScope.label}?`)) return;
        binSubsection(rowScope, { month, property, type, within, category }, []);
        rowScope.own().filter(item => item.type === type && (!within || item.name === within)).forEach(item => {
          item.subsections = item.subsections.filter(name => name !== category);
          delete item.roles?.[category];
          delete item.subAbout?.[category];
        });
        rowScope.save();
        editDraft = null;
        renderLedger();
        return showToast(`Removed "${category}". It is in the bin if you need it back.`);
      }
      if (!rows.length) {
        editDraft = null;
        renderLedger();
        return showToast('Nothing to delete. Refresh and try again.');
      }
      const ids = new Set(rows.map(item => item.id));
      const doomed = new Set(transactions.filter(item => ids.has(item.id) || ids.has(item.parentId)));
      const sourceMoneyIds = new Set(rows.filter(item => item.moneyId && !item.moneyRef).map(item => item.moneyId));
      const moneyLinks = transactions.filter(item => sourceMoneyIds.has(item.moneyId) && item.moneyRef && !doomed.has(item))
        .map(item => ({ id: item.id, moneyId: item.moneyId, moneyRef: JSON.parse(JSON.stringify(item.moneyRef)) }));
      const releasedMoney = transactions.filter(item => moneyLinks.some(link => link.id === item.id))
        .reduce((sum, item) => sum + Math.abs(Number(store.entryTotal(item.id)) || 0), 0);
      const moneyFlowKeys = new Set([...doomed].map(item => item.moneyFlowKey).filter(Boolean));
      if (moneyFlowKeys.size) transactions.filter(item => moneyFlowKeys.has(item.moneyFlowKey)).forEach(item => doomed.add(item));
      const notes = [...doomed].filter(item => item.parentId).length;
      const entries = doomed.size - notes;
      const plural = (n, word) => `${n} ${n === 1 ? word : word === 'entry' ? 'entries' : `${word}s`}`;
      const label = {
        note: `the note "${rows[0].description}"`,
        entry: `the entry "${rows[0].description}"`,
        category: `"${category}"`
      }[kind];
      const scope = kind === 'note' ? '' : ` (${plural(entries, 'entry')}${notes ? ` and ${plural(notes, 'note')}` : ''})`;
      const where = kind === 'category' ? ` for ${property.toUpperCase()} in ${rowScope.label}` : '';
      // A repayment entry that paid shared expenses takes its payments with it: they would be left settled with nothing behind
      // them. They are kept in the bin with the entry, so restoring it pays them again.
      const signatures = new Set([...doomed].filter(item => !item.parentId).map(item => store.repaySignature(item)));
      const unpaid = store.realSettleList().filter(settle => settle.via && signatures.has(settle.via)).map(({ year, ...saved }) => saved);
      const unpaidItems = unpaid.reduce((sum, settle) => sum + (settle.items || []).length, 0);
      const warning = unpaid.length ? ` It paid ${plural(unpaidItems, 'shared expense')}; they become open again (restoring it from the bin pays them again).` : '';
      const moneyWarning = moneyLinks.length
        ? ` ${plural(moneyLinks.length, 'linked repayment')} (${formatMoney(releasedMoney, rows[0].property)}) will be unlinked and kept as buffer.`
        : '';
      if (!window.confirm(`Delete ${label}${scope}${where}?${moneyWarning}${warning} This cannot be undone.`)) return;
      moneyLinks.forEach(link => {
        const row = transactions.find(item => item.id === link.id);
        if (!row) return;
        delete row.moneyId;
        delete row.moneyRef;
        row.moneyBuffer = true;
      });
      unpaid.forEach(settle => trackSave(store.removeSettle(settle.id)));
      // Into the dustbin first (with the adjustments shared payments make), so the delete can be undone.
      const adjust = [];
      [...doomed].forEach(item => releasePayments(item, adjust));
      const snapshot = [...doomed].map(item => JSON.parse(JSON.stringify(item)));
      if (kind === 'category') binSubsection(rowScope, { month, property, type, within, category }, snapshot, adjust, unpaid, { moneyLinks });
      else trackSave(store.addTrash({ kind, settles: unpaid, label: rows[0].description, detail: `${rows[0].date} · ${rows[0].property.toUpperCase()}`, mKey: month, property: rows[0].property, type: rows[0].type, items: snapshot, adjust, moneyLinks }));
      if (kind === 'category') {
        rowScope.own().filter(item => item.type === type && (!within || item.name === within)).forEach(item => {
          item.subsections = item.subsections.filter(name => name !== category);
          delete item.roles?.[category];
          delete item.subAbout?.[category];
        });
        rowScope.save();
      }
      for (let index = transactions.length - 1; index >= 0; index--) {
        if (doomed.has(transactions[index])) transactions.splice(index, 1);
      }
      saveTransactions();
      editDraft = null;
      renderLedger();
      showToast(kind === 'note' ? 'Note deleted.' : `Deleted ${plural(entries, 'entry')}${notes ? ` and ${plural(notes, 'note')}` : ''}.`);
    }
    // ---- The year card's renames: they change every month of the year, for the currency they are made in, exactly as
    // renaming in each month would. A name already used in a month by other entries is refused (rename there first). ----
    function saveYearCategoryRename(form) {
      const { month: key, property, type, category, section } = form.dataset;
      const year = Number(key.slice(3));
      const input = form.elements.name;
      const hint = form.querySelector('.ledger-form-hint');
      const name = ExpenseStore.safeKey(input.value.trim().replace(/\s+/g, ' '));
      if (name === category) {
        editDraft = null;
        return renderLedger();
      }
      const fail = text => {
        hint.textContent = text;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      };
      if (!name) return fail('Type a name first.');
      if (!store.isYearLoaded(year)) return fail(`Still loading ${year}; try again in a moment.`);
      const same = (a, b) => ExpenseStore.nameKey(a) === ExpenseStore.nameKey(b);
      // Each month's own spelling of the subsection, where it has it (on entries or in its list).
      const months = [];
      for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
        const scope = panelScope(keyOf(year, monthIndex), property);
        const rows = transactions.filter(item => scope.match(item) && item.type === type);
        const spelling = [...rows.map(item => item.category), ...scope.sections().filter(item => item.type === type).flatMap(item => item.subsections)].find(other => same(other, category));
        if (!spelling) continue;
        // Only where the month files it under the same section as the row renamed (as the year card groups it).
        const home = Object.values(store.monthSlice(year, monthIndex, property).sections).find(item => !item._meta.event && item._meta.type === type && spelling in item.categories);
        if (section && home && !same(home._meta.id, section)) continue;
        const clash = spelling !== name && rows.some(item => item.category !== spelling && item.category.toLowerCase() === name.toLowerCase());
        months.push({ monthIndex, scope, spelling, clash });
      }
      const clashes = months.filter(item => item.clash).map(item => ExpenseStore.MONTH_NAMES[item.monthIndex]);
      if (clashes.length) return fail(`"${name}" already has entries in ${clashes.join(', ')}. Rename it there first.`);
      if (!months.length) return fail(`Nothing in ${year} is filed under "${category}".`);
      let finalName = name;
      months.forEach(item => { finalName = renameCategoryIn(item.scope, type, item.spelling, name); });
      // One save: every changed month's entries and the year (its months' section lists and totals).
      trackSave(store.saveTransactions(year));
      editDraft = null;
      revealKey = catKey(key, property, type, finalName);
      renderLedger();
      showToast(`Renamed "${category}" to "${finalName}" in ${months.length} ${months.length === 1 ? 'month' : 'months'} of ${year}.`);
    }
    // A double-click on a section's heading in the year card: a custom section's, a section's own heading inside Income or
    // Expenses (`group`), or Income or Expenses itself, which renames the one section it holds.
    function startYearSectionRename(key, property, block, group = null) {
      if (!block) return;
      if (hasDraft()) return showToast('Save or cancel the current inline edit first.');
      const type = ['income', 'net'].includes(block.dataset.type) ? block.dataset.type : 'expense';
      const named = block.dataset.section || '';
      let section = group || named;
      if (!section) {
        const shown = [...new Set([...block.querySelectorAll('.ledger-cat:not([data-event-id])')].map(cat => cat.dataset.section))];
        if (shown.length !== 1) return showToast(shown.length ? 'Right-click a section’s own name below to rename it.' : 'No section to rename here.');
        section = shown[0];
      }
      editDraft = { kind: 'year-section', month: key, property, type, block: named, group, section };
      renderLedger();
    }
    // A description renamed in the year card: every entry and note of the year (in that currency, section and
    // subsection) that carries it.
    function saveYearItemRename(form) {
      const { month: key, property, type, section, category, item, name: original } = form.dataset;
      const year = Number(key.slice(3));
      const input = form.elements.name;
      const hint = form.querySelector('.ledger-form-hint');
      const name = input.value.trim().replace(/\s+/g, ' ');
      const fail = text => {
        hint.textContent = text;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      };
      if (name === original) {
        editDraft = null;
        return renderLedger();
      }
      if (!name) return fail('Type a name first.');
      if (!store.isYearLoaded(year)) return fail(`Still loading ${year}; try again in a moment.`);
      const plan = store.planRename(year, property, { level: 'item', type, section: ExpenseStore.nameKey(section), sub: ExpenseStore.nameKey(category), item }, name);
      if (!plan.months) return fail(`Nothing in ${year} is called "${original}" here.`);
      plan.apply();
      trackSave(store.saveTransactions(year));
      editDraft = null;
      renderLedger();
      const count = Number(form.dataset.count) || 0;
      showToast(`Renamed "${original}" to "${name}" (${count} ${count === 1 ? 'time' : 'times'}) in ${plan.months} ${plan.months === 1 ? 'month' : 'months'} of ${year}.`);
    }
    function saveYearSectionRename(form) {
      const { month: key, property, type, section } = form.dataset;
      const year = Number(key.slice(3));
      const input = form.elements.name;
      const hint = form.querySelector('.ledger-form-hint');
      const name = ExpenseStore.safeKey(input.value.trim().replace(/\s+/g, ' '));
      const fail = text => {
        hint.textContent = text;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      };
      if (name === section) {
        editDraft = null;
        return renderLedger();
      }
      if (!name) return fail('Type a name first.');
      if (!store.isYearLoaded(year)) return fail(`Still loading ${year}; try again in a moment.`);
      const linked = [];
      for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
        store.ownSections(year, monthIndex, property).filter(item => item.type === type
          && ExpenseStore.nameKey(item.name) === ExpenseStore.nameKey(section) && item.link)
          .forEach(item => linked.push({ monthIndex, section: item }));
      }
      const links = [...new Set(linked.map(item => item.section.link))];
      if (links.length > 1) return fail('This year row contains multiple separately linked accounts. Rename each from its month so their histories stay distinct.');
      if (links.length === 1) {
        const location = linked.find(item => item.section.link === links[0]);
        return saveSectionRename(form, { month: keyOf(year, location.monthIndex), section: location.section.name });
      }
      const plan = store.planRename(year, property, { level: 'section', type, section: ExpenseStore.nameKey(section) }, name);
      if (!plan.months) return fail(`Nothing in ${year} is filed under "${section}".`);
      if (plan.merged && !window.confirm(`"${name}" already exists in ${year}. Merge "${section}" into it?`)) return input.focus();
      plan.apply();
      trackSave(store.saveTransactions(year));
      editDraft = null;
      renderLedger();
      showToast(`Renamed the section "${section}" to "${name}" in ${plan.months} ${plan.months === 1 ? 'month' : 'months'} of ${year}.`);
    }
    // Renames a subsection in one month (or event) and currency: its entries and the panel's own list. Renaming onto an
    // empty subsection already listed merges into it, keeping its spelling and section. Saving is left to the caller.
    // `within`, when given, keeps the rename inside one section: a settlement's or a pot's subsections belong to it
    // alone ("My share" means a different thing in each), so one is never folded into another section's row.
    function renameCategoryIn(scope, type, category, name, within = null) {
      const inPanel = item => scope.match(item) && item.type === type && (!within || item.section === within);
      const sameName = other => other !== category && other.toLowerCase() === name.toLowerCase();
      // Copy the month's list before moving entries, so the copy still holds the old name.
      const sections = scope.own().filter(section => section.type === type && (!within || section.name === within));
      const target = sections.find(section => section.subsections.some(sameName));
      const finalName = target ? target.subsections.find(sameName) : name;
      const moved = transactions.filter(item => inPanel(item) && item.category === category);
      moved.forEach(item => {
        item.category = finalName;
        if (target) item.section = target.name;
      });
      // Every repayment that said it covered this subsection goes on saying so under its new name. Allocations name
      // subsections of their own settlement, so only rows in the same section are rewritten — the same reach the
      // rename itself has.
      transactions.forEach(item => {
        if (!inPanel(item) || !Array.isArray(item.alloc)) return;
        if (!item.alloc.some(part => part.to === category)) return;
        item.alloc = ExpenseStore.normalizeAlloc(item.alloc.map(part => (part.to === category ? { ...part, to: finalName } : part)));
      });
      sections.forEach(section => {
        const index = section.subsections.indexOf(category);
        if (index < 0) return;
        // A custom section's subsection keeps its id (E1, E2…) and what it counts as under its new name, so its
        // equations and its figures stay right.
        if (section.type === 'net' && !target) {
          const item = ExpenseStore.ensureCalc(section).vars.find(entry => entry.name === category);
          if (item) item.name = finalName;
          if (section.roles && category in section.roles) {
            section.roles[finalName] = section.roles[category];
            delete section.roles[category];
          }
          if (section.subAbout && category in section.subAbout) {
            section.subAbout[finalName] = section.subAbout[category];
            delete section.subAbout[category];
          }
        } else if (section.type === 'net' && target) {
          delete section.roles?.[category];
          delete section.subAbout?.[category];
        }
        if (target) section.subsections.splice(index, 1);
        else section.subsections[index] = name;
      });
      if (!sections.some(section => section.subsections.includes(finalName))) {
        sections.find(section => section.name === moved[0]?.section)?.subsections.push(finalName);
      }
      return finalName;
    }
    // Linked asset/liability sections keep one name across their full history, so a rename updates each linked month.
    async function saveSectionRename(form, override = {}) {
      const { property } = form.dataset;
      const month = override.month || form.dataset.month;
      const was = override.section || form.dataset.section;
      const input = form.elements.name;
      const hint = form.querySelector('.ledger-form-hint');
      const name = ExpenseStore.safeKey(input.value.trim().replace(/\s+/g, ' '));
      const scope = panelScope(month, property);
      if (name === was) {
        editDraft = null;
        return renderLedger();
      }
      const reserved = ['income', 'expenses', 'other income', 'other expenses', 'other balance'];
      const blocks = Object.values(store.blockNames(...yearMonthOf(month), property)).map(item => item.toLowerCase());
      const problem = !name ? 'Type a name first.'
        : reserved.includes(name.toLowerCase()) || blocks.includes(name.toLowerCase()) ? `"${name}" is the name of a block here.`
          : scope.sections().some(item => item.name !== was && item.name.toLowerCase() === name.toLowerCase()) ? `There is already a section called "${name}" here.` : '';
      if (problem) {
        hint.textContent = problem;
        input.setAttribute('aria-invalid', 'true');
        return input.focus();
      }
      const own = scope.own().find(item => item.type === 'net' && item.name === was);
      if (!own) {
        editDraft = null;
        renderLedger();
        return showToast('That section is no longer set up here.');
      }
      if (own.link) {
        let locations = store.linkedSections(own.link, property);
        try {
          await Promise.all(locations.map(({ year, monthIndex }) => store.ensureMonth(year, monthIndex)));
        } catch (error) {
          console.error('Could not load every linked month for a section rename.', error);
          hint.textContent = 'Could not load every linked month. Try again.';
          input.focus();
          return;
        }
        locations = store.linkedSections(own.link, property);
        const linked = locations.map(location => ({
          ...location,
          section: store.ownSections(location.year, location.monthIndex, property).find(item => item.link === own.link)
        }));
        if (!linked.length || linked.some(location => !location.section)) {
          hint.textContent = 'Could not find every linked section. Refresh and try again.';
          input.focus();
          return;
        }
        const collision = linked.find(location => {
          const names = store.blockNames(location.year, location.monthIndex, property);
          const reservedName = reserved.includes(name.toLowerCase())
            || Object.values(names).some(blockName => blockName.toLowerCase() === name.toLowerCase());
          return reservedName || store.ownSections(location.year, location.monthIndex, property)
            .some(item => item.link !== own.link && item.name.toLowerCase() === name.toLowerCase());
        });
        if (collision) {
          hint.textContent = `"${name}" is reserved or already used by another section in ${monthLabel(new Date(collision.year, collision.monthIndex, 1))}.`;
          input.setAttribute('aria-invalid', 'true');
          return input.focus();
        }
        const moneyIds = new Set(transactions.filter(item => item.property === property && item.moneyId
          && linked.some(location => item.date.startsWith(keyOf(location.year, location.monthIndex))
            && item.section === location.section.name)).map(item => item.moneyId));
        linked.forEach(location => {
          const monthKey = keyOf(location.year, location.monthIndex);
          const oldName = location.section.name;
          location.section.name = name;
          transactions.forEach(item => {
            if (item.property === property && item.date.startsWith(monthKey) && item.section === oldName) item.section = name;
          });
          trackSave(store.saveMonthSections(location.year, location.monthIndex, property,
            store.ownSections(location.year, location.monthIndex, property)));
        });
        transactions.forEach(item => {
          if (item.property !== property || !item.moneyRef) return;
          if (moneyIds.has(item.moneyId)) {
            item.moneyRef = { ...item.moneyRef, section: name };
          }
        });
        saveTransactions();
        editDraft = null;
        renderLedger();
        showToast(`Renamed "${was}" to "${name}" in ${linked.length} linked ${linked.length === 1 ? 'month' : 'months'}.`);
        return;
      }
      own.name = name;
      transactions.forEach(item => { if (scope.match(item) && item.type === 'net' && item.section === was) item.section = name; });
      scope.save();
      saveTransactions();
      editDraft = null;
      renderLedger();
      showToast(`Renamed "${was}" to "${name}" for this month.`);
    }
    // Renaming a block heading (Settlements / Savings). Only its name changes: nothing moves, and a month still has
    // exactly one of each. Emptying the field puts the default name back.
    function saveBlockRename(form) {
      const { month, property, block } = form.dataset;
      const input = form.elements.name;
      const hint = form.querySelector('.ledger-form-hint');
      const name = input.value.trim().replace(/\s+/g, ' ');
      const [year, monthIndex] = yearMonthOf(month);
      const other = ExpenseStore.SECTION_ROLES.kinds.find(kind => kind !== block);
      const names = store.blockNames(year, monthIndex, property);
      const scope = panelScope(month, property);
      const clash = name && (
        ['income', 'expenses'].includes(name.toLowerCase()) ? 'Income and Expenses are taken.'
          : name.toLowerCase() === names[other].toLowerCase() ? `The other block is already called "${name}".`
            : scope.sections().some(item => item.name.toLowerCase() === name.toLowerCase()) ? `A section here is already called "${name}".` : '');
      if (clash) {
        hint.textContent = clash;
        input.setAttribute('aria-invalid', 'true');
        return input.focus();
      }
      trackSave(store.saveBlockName(year, monthIndex, property, block, name));
      editDraft = null;
      renderLedger();
      showToast(name ? `This block is now called "${name}".` : `Back to "${ExpenseStore.BLOCK_NAMES[block]}".`);
    }
    // Renaming a subsection changes only the month and currency it is shown in: its entries and that month's own list.
    function saveCategoryRename(form) {
      const { month, property, type, category, section: inSection } = form.dataset;
      const input = form.elements.name;
      const hint = form.querySelector('.ledger-form-hint');
      const name = ExpenseStore.safeKey(input.value.trim().replace(/\s+/g, ' '));
      const scope = panelScope(month, property);
      if (name === category) {
        editDraft = null;
        return renderLedger();
      }
      const within = type === 'net' && inSection ? inSection : null;
      const inPanel = item => scope.match(item) && item.type === type && (!within || item.section === within);
      const sameName = other => other !== category && other.toLowerCase() === name.toLowerCase();
      const taken = transactions.some(item => inPanel(item) && sameName(item.category));
      const problem = !name ? 'Type a name first.' : taken ? `"${name}" is already used here.` : '';
      if (problem) {
        hint.textContent = problem;
        input.setAttribute('aria-invalid', 'true');
        return input.focus();
      }
      const finalName = renameCategoryIn(scope, type, category, name, within);
      scope.save();
      saveTransactions();
      editDraft = null;
      revealKey = catKey(month, property, type, finalName);
      renderLedger();
      showToast(`Renamed "${category}" to "${finalName}"${scope.isEvent ? '' : ' for this month'}.`);
    }
    // A subsection's stored name, taken from the row rather than from the text it draws. The two are not always the same
    // — a settlement's name is drawn without the arrows typed into it — and every lookup here (paste, rename, cut, the
    // search jump) matches against what is stored, so reading the drawn text would silently miss the row it meant.
    const catName = cat => cat?.dataset.category ?? cat?.querySelector('.ledger-cat-name')?.textContent.trim() ?? '';
    // Controls that live inside a row but act on their own: a click on one is not a click on the row around it.
    const ROW_BUTTONS = '[data-sort-cat], [data-section-close], [data-group-merge], [data-about], [data-posted-section], [data-posted-block], [data-money-open]';
    function setupLedger() {
      const ledger = document.querySelector('#ledger');
      if (!ledger) return;
      document.addEventListener('click', event => {
        if (!event.target.closest('.currency-view-controller')) closeCurrencyViewMenu();
      });
      document.addEventListener('click', event => {
        const toggle = event.target.closest('[data-currency-view-toggle]');
        if (toggle) {
          event.preventDefault();
          const menu = document.querySelector('#currency-view-options');
          const open = menu.hidden;
          menu.hidden = !open;
          toggle.setAttribute('aria-expanded', String(open));
          return;
        }
        const choice = event.target.closest('[data-currency-view-choice]');
        if (!choice) return;
        event.preventDefault();
        currencyView = choice.dataset.currencyViewChoice;
        try {
          localStorage.setItem(CURRENCY_VIEW_KEY, currencyView);
        } catch (error) {
          showToast('View changed, but this browser could not save the preference.');
        }
        closeCurrencyViewMenu();
        renderLedger({ loadMissing: false });
        renderMoneyPage();
        document.querySelector('#currency-view-toggle')?.focus();
      });
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const menu = document.querySelector('#currency-view-options');
        if (!menu || menu.hidden) return;
        closeCurrencyViewMenu();
        document.querySelector('#currency-view-toggle')?.focus();
      });
      // A press of about 0.8s on a phone opens the row's menu, the same one a right-click opens. Nothing is added,
      // edited or renamed by a gesture: that all happens from the menu.
      let longPressFired = false;
      let suppressClickUntil = 0;
      // Shows or hides an entry's notes in place; no re-render, so a second click lands on the same element.
      const setEntryOpen = (toggle, open) => {
        const entryId = toggle.dataset.entryId;
        if (open) expandedEntries.add(entryId);
        else expandedEntries.delete(entryId);
        toggle.setAttribute('aria-expanded', String(open));
        const notes = toggle.closest('.ledger-entry-cell').querySelector(':scope > .ledger-notes');
        if (notes) notes.hidden = !open;
      };
      ledger.addEventListener('click', event => {
        // The click released from a hold must not toggle the row that was just re-rendered. Enter-to-submit
        // synthesises a click on the form's button, so clicks inside forms are never swallowed.
        if (Date.now() < suppressClickUntil && !event.target.closest('form')) {
          suppressClickUntil = 0;
          return event.preventDefault();
        }
        // A subsection's Day or Amount sort button: orders its entries and their notes. It sits in the row's <summary>,
        // so the default (opening or closing the row) is prevented, and it never counts toward a double-click rename.
        // Only what is already loaded is redrawn: nothing is fetched from or written to Firebase.
        const linkChip = event.target.closest('[data-link-month]');
        if (linkChip) {
          event.preventDefault();
          event.stopPropagation();
          return openLinkedMonth(linkChip.dataset.linkMonth, linkChip.dataset.linkProperty);
        }
        const moneyLink = event.target.closest('[data-money-open]');
        if (moneyLink) {
          event.preventDefault();
          event.stopPropagation();
          return openMoneySource(moneyLink.dataset.moneyDate, moneyLink.dataset.moneyProperty, moneyLink.dataset.moneyOpen);
        }
        const dayOrb = event.target.closest('[data-day-orb]');
        if (dayOrb) {
          event.preventDefault();
          return openDayPopup(dayOrb.dataset.entryId);
        }
        const pie = event.target.closest('[data-link-jump]');
        if (pie) {
          event.preventDefault();
          event.stopPropagation();
          const list = JSON.parse(pie.dataset.linkJump);
          return list.length === 1 ? openSearchResult(list[0]) : openJumpList(list);
        }
        const moneyPane = event.target.closest('[data-money-pane]');
        if (moneyPane) {
          event.preventDefault();
          event.stopPropagation();
          return openMoneyPageForEntry(moneyPane.dataset.entryId);
        }
        const settleStatus = event.target.closest('[data-settle-status]');
        if (settleStatus) {
          event.preventDefault();
          event.stopPropagation();
          return openSharedEntry(settleStatus.dataset.sid);
        }
        const sortButton = event.target.closest('[data-sort-cat]');
        if (sortButton) {
          event.preventDefault();
          const { sortCat: key, sortTo: to, sortField: field, sortName: name } = sortButton.dataset;
          if (to === 'date-desc') delete sortModes[key];
          else sortModes[key] = to;
          saveSortModes();
          const focused = document.activeElement === sortButton;
          renderLedger({ loadMissing: false });
          if (focused) document.querySelector(`[data-sort-cat="${CSS.escape(key)}"][data-sort-field="${field}"]`)?.focus({ preventScroll: true });
          return showToast(`${name}: ${B().SORT_LABELS[to]}.`);
        }
        const yearJump = event.target.closest('[data-year-jump]');
        if (yearJump) {
          event.preventDefault();
          const { yearJump: mKey, property, category } = yearJump.dataset;
          return openSearchResult({ year: Number(mKey.slice(0, 4)), mKey, property, category });
        }
        // A posted line in Income or Expenses stands for a section below it. Clicking it opens that section and brings
        // it into view, so the trail from the figure to the entries behind it is one step and never a hunt by name.
        const posted = event.target.closest('[data-posted-section], [data-posted-block]');
        if (posted) {
          event.preventDefault();
          const panel = posted.closest('.ledger-panel');
          const name = posted.dataset.postedSection;
          const target = name
            ? panel?.querySelector(`.ledger-type-section[data-section="${CSS.escape(name)}"]`)
            : panel?.querySelector(`.ledger-type-section.is-group[data-group="${CSS.escape(posted.dataset.postedBlock || '')}"]`);
          if (!target) return showToast('That section is not showing in this panel.');
          for (let node = target; node; node = node.parentElement?.closest('details')) {
            if (node.tagName === 'DETAILS') node.open = true;
          }
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('is-revealed');
          setTimeout(() => target.classList.remove('is-revealed'), 1400);
          return;
        }
        const groupMerge = event.target.closest('[data-group-merge]');
        if (groupMerge) {
          event.preventDefault();
          const { groupMerge: kind, month, property } = groupMerge.dataset;
          return openMergeDialog(month, property, kind);
        }
        const closeButton = event.target.closest('[data-section-close]');
        if (closeButton) {
          event.preventDefault();
          const { sectionClose: name, month, property, to } = closeButton.dataset;
          if (moneyKindForLedgerSection(month, property, name)) return showToast('Manage this in the Money pane.');
          return setSectionClosed(month, property, name, to === 'closed');
        }
        const deleteButton = event.target.closest('[data-delete-row]');
        if (deleteButton) {
          event.preventDefault();
          const moneyKind = deleteButton.dataset.entryId
            ? moneyKindForLedgerEntry(deleteButton.dataset.entryId)
            : moneyKindForLedgerSection(deleteButton.dataset.month, deleteButton.dataset.property, deleteButton.dataset.section);
          if (moneyKind) return showToast('Manage this in the Money pane.');
          return deleteRow(deleteButton.dataset);
        }
        // A year tab switches years; the year already shown opens its settings.
        // The ★ # button opens the special cards and hashtags page, and from there goes back to the year's months; a
        // year tab goes back to that year's months (and, when that year is already showing, opens its settings).
        if (event.target.closest('[data-ledger-special]')) {
          setSpecialMode(!specialMode);
          renderLedger();
          return window.scrollTo({ top: 0 });
        }
        const yearTab = event.target.closest('[data-ledger-year]');
        if (yearTab) {
          const year = Number(yearTab.dataset.ledgerYear);
          if (specialMode) {
            setSpecialMode(false);
            return selectLedgerYear(year);
          }
          return year === currentMonth.getFullYear() ? openYearSettings(year) : selectLedgerYear(year);
        }
        // A currency's summary beside a month name: on a closed month, opens it with only that currency; on an open one,
        // shows or hides that currency's panel (hiding the last one closes the month).
        const currencyPack = event.target.closest('[data-month-currency]');
        if (currencyPack) {
          const key = currencyPack.dataset.month;
          const currency = currencyPack.dataset.monthCurrency;
          const all = [...currencyPack.closest('.month-summary').querySelectorAll('[data-month-currency]')].map(button => button.dataset.monthCurrency);
          if (!expandedMonths.has(key)) {
            expandedMonths.add(key);
            monthCurrencies.set(key, [currency]);
          } else {
            const shown = monthCurrencies.get(key) || all;
            const next = shown.includes(currency) ? shown.filter(item => item !== currency) : all.filter(item => item === currency || shown.includes(item));
            if (!next.length) expandedMonths.delete(key);
            if (!next.length || next.length === all.length) monthCurrencies.delete(key);
            else monthCurrencies.set(key, next);
          }
          saveExpandedMonths();
          saveMonthCurrencies();
          if (!expandedMonths.has(key)) {
            if (ledgerDraft?.month === key) ledgerDraft = null;
            if (entryDraft?.month === key) entryDraft = null;
            editDraft = null;
          }
          renderLedger();
          return document.querySelector(`[data-month-currency="${CSS.escape(currency)}"][data-month="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
        }
        // A month name opens or closes the month (with every currency); a double-click undoes that and opens the month's
        // settings instead.
        const eye = event.target.closest('[data-toggle-month]');
        if (eye) {
          const key = eye.dataset.toggleMonth;
          if (expandedMonths.has(key)) expandedMonths.delete(key);
          else expandedMonths.add(key);
          monthCurrencies.delete(key);
          saveMonthCurrencies();
          saveExpandedMonths();
          if (ledgerDraft?.month === key) ledgerDraft = null;
          if (entryDraft?.month === key) entryDraft = null;
          editDraft = null;
          renderLedger();
          return document.querySelector(`[data-toggle-month="${key}"]`)?.focus();
        }
        const addSub = event.target.closest('[data-add-subsection]');
        const addEntry = event.target.closest('[data-add-entry-row]');
        if (addEntry) event.preventDefault();
        const moneyKind = (addSub || addEntry)
          ? moneyKindForLedgerSection((addSub || addEntry).dataset.month, (addSub || addEntry).dataset.property, (addSub || addEntry).dataset.section)
          : '';
        if (moneyKind) return showToast('Add or change this in the Money pane.');
        if ((addSub || addEntry) && isViewer) return viewOnly();
        if ((addSub || addEntry) && hasDraft()) {
          showToast('Save or cancel the current inline edit first.');
          return;
        }
        if (addSub) {
          ledgerDraft = { month: addSub.dataset.month, property: addSub.dataset.property, section: addSub.dataset.section };
          return renderLedger();
        }
        if (addEntry) {
          entryDraft = { ...addEntry.dataset };
          revealKey = catKey(entryDraft.month, entryDraft.property, entryDraft.section, entryDraft.category);
          return renderLedger();
        }
        const toggleEntry = event.target.closest('[data-toggle-entry]');
        if (toggleEntry) return setEntryOpen(toggleEntry, !expandedEntries.has(toggleEntry.dataset.entryId));
        if (event.target.closest('[data-cancel-draft]')) {
          ledgerDraft = null;
          return renderLedger();
        }
        if (event.target.closest('[data-cancel-entry]')) {
          entryDraft = null;
          return renderLedger();
        }
        if (event.target.closest('[data-cancel-edit]')) {
          editDraft = null;
          return renderLedger();
        }
        if (event.target.closest('[data-cancel-sub-entry]')) {
          subEntryDraftParentId = null;
          return renderLedger();
        }
      });
      ledger.addEventListener('submit', event => {
        const form = event.target.closest('[data-ledger-form]');
        if (!form) return;
        event.preventDefault();
        if (moneyKindForLedgerForm(form)) return showToast('Add or change this in the Money pane.');
        if (form.dataset.ledgerForm === 'entry') return saveEntryDraft(form);
        if (form.dataset.ledgerForm === 'edit-entry' || form.dataset.ledgerForm === 'edit-note') return saveEditDraft(form);
        if (form.dataset.ledgerForm === 'rename-category') return form.dataset.month.startsWith('yr:') ? saveYearCategoryRename(form) : saveCategoryRename(form);
        if (form.dataset.ledgerForm === 'rename-year-section') return saveYearSectionRename(form);
        if (form.dataset.ledgerForm === 'rename-section') return saveSectionRename(form);
        if (form.dataset.ledgerForm === 'rename-block') return saveBlockRename(form);
        if (form.dataset.ledgerForm === 'rename-year-item') return saveYearItemRename(form);
        if (form.dataset.ledgerForm === 'sub-entry') {
          const description = form.elements.description.value.trim();
          if (!description) {
            showToast('Description is required.');
            return;
          }
          const parentId = form.dataset.parentId;
          const parentItem = transactions.find(item => item.id === parentId);
          if (!parentItem) {
            subEntryDraftParentId = null;
            renderLedger();
            showToast('Could not find parent entry. Refresh and try again.');
            return;
          }
          const parentYear = Number(parentItem.date.slice(0, 4));
          const parentMonth = Number(parentItem.date.slice(5, 7));
          const daysInMonth = new Date(parentYear, parentMonth, 0).getDate();
          // In an event a note may carry its own full date; in a month it takes a day within the entry's month.
          const day = form.elements.day?.value ? Math.min(Number(form.elements.day.value), daysInMonth) : undefined;
          const date = form.elements.date ? (form.elements.date.value || undefined) : day ? `${parentYear}-${String(parentMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}` : undefined;
          const parsed = ExpenseStore.readAmount(form.elements.amount.value);
          if (parsed.error || (parsed.value < 0 && parentItem.type !== 'net')) {
            form.elements.amount.setAttribute('aria-invalid', 'true');
            form.elements.amount.focus();
            return showToast('Enter an amount, or a formula like =120+80.');
          }
          const amount = parsed.empty ? 0 : Math.round(parsed.value * 100);
          const place = form.elements.place.value.trim() || undefined;
          const newSubEntry = {
            id: `${parentId}-sub-${Date.now()}`,
            parentId,
            property: parentItem.property,
            type: parentItem.type,
            category: parentItem.category,
            section: parentItem.section,
            description,
            place,
            date: date || parentItem.date,
            amount,
            ...(parsed.formula && { formula: parsed.formula }),
            ...(parentItem.eventId && { eventId: parentItem.eventId })
          };
          transactions.push(newSubEntry);
          saveTransactions();
          subEntryDraftParentId = null;
          renderLedger();
          return showToast('Sub-entry added.');
        }
        if (form.dataset.ledgerForm === 'subsection' && ledgerDraft) saveDraftSubsection(form);
        if (form.dataset.ledgerForm === 'section' && ledgerDraft) saveDraftSection(form);
      });
      ledger.addEventListener('keydown', event => {
        const form = event.target.closest('[data-ledger-form]');
        if (!form) return;

        if (event.key === 'Escape') {
          if (form.dataset.ledgerForm === 'entry') entryDraft = null;
          else if (form.dataset.ledgerForm === 'sub-entry') subEntryDraftParentId = null;
          else if (['edit-entry', 'edit-note', 'rename-category', 'rename-year-section', 'rename-year-item', 'rename-section', 'rename-block'].includes(form.dataset.ledgerForm)) editDraft = null;
          else ledgerDraft = null;
          renderLedger();
          return;
        }

        if (event.key === 'Enter') {
          const isEntryForm = ['entry', 'sub-entry', 'edit-entry', 'edit-note'].includes(form.dataset.ledgerForm);
          if (!isEntryForm) return;

          event.preventDefault();
          const fields = form.elements;
          const fieldNames = ['day', 'description', 'place', 'amount'];
          const currentField = event.target.name;
          const currentIndex = fieldNames.indexOf(currentField);

          if (currentIndex === -1) return;

          if (currentIndex === fieldNames.length - 1) {
            form.dispatchEvent(new Event('submit', { bubbles: true }));
          } else {
            const nextFieldName = fieldNames[currentIndex + 1];
            const nextField = fields[nextFieldName];
            if (nextField) nextField.focus();
          }
        }
      });

      let longPressTimer = null;
      let longPressTarget = null;
      let longPressStart = null;
      const LONG_PRESS_DURATION = 800;
      const LONG_PRESS_MOVE_THRESHOLD = 10;

      const getElement = (target) => {
        while (target && target.nodeType === Node.TEXT_NODE) {
          target = target.parentElement;
        }
        return target;
      };

      // The year card adds up the months: entries are added in their month (its "from <Month>" lines open it there).
      const blockYearAdd = monthBlock => {
        if (!monthBlock.dataset.monthKey.startsWith('yr:')) return false;
        showToast('Add entries in their month: click “from <month>” in a subsection to open it.');
        return true;
      };
      // An event's rows inside a month are read-only there; they are changed in the event itself.
      const blockEventRow = element => {
        const row = element.closest('.ledger-cat[data-event-id]');
        if (!row) return false;
        showToast(`This comes from the event “${store.eventName(row.dataset.eventId)}”. Edit it under Events.`);
        return true;
      };
      // Opens the inline add form for whatever was pressed: an entry → sub-entry, a category → entry,
      // an Income/Expenses header → subsection, a month's currency header → section. Month and currency come from the pressed panel, not the page state.
      const addAtRow = (element) => {
        if (isViewer) return false;
        element = getElement(element);
        if (!element || element.closest('form')) return false;
        const panel = element.closest('.ledger-panel');
        const monthBlock = element.closest('.month-block');
        if (!panel || !monthBlock) return false;
        if (blockEventRow(element)) return true;
        if (blockYearAdd(monthBlock)) return true;
        const property = panel.dataset.property;
        const mKey = monthBlock.dataset.monthKey;
        const sections = panelScope(mKey, property).sections();
        if (hasDraft()) {
          showToast('Save or cancel the current inline edit first.');
          return true;
        }
        // A month's currency header adds a settlement (an event's header stands for its own section). Savings and the
        // Settlements block each have their own Add button, and the row menu offers both.
        if (!mKey.startsWith('ev:') && element.closest('.ledger-panel-head')) {
          ledgerDraft = { month: mKey, property, newSection: 'settlement' };
          renderLedger();
          showToast('Name the settlement.');
          return true;
        }
        // Holding the Settlements or Savings heading adds one of that kind. Only the block's own heading: a hold on a
        // section inside it finds that section first, and goes on adding a subsection as it always did.
        const nearestBlock = element.closest('.ledger-type-section');
        const groupBlock = nearestBlock?.classList.contains('is-group') ? nearestBlock : null;
        if (groupBlock && !mKey.startsWith('ev:')) {
          ledgerDraft = { month: mKey, property, newSection: groupBlock.dataset.group };
          renderLedger();
          showToast(`Name the ${(window.LedgerBlueprints.GROUPS[groupBlock.dataset.group] || window.LedgerBlueprints.GROUPS.settlement).one}.`);
          return true;
        }
        const entryCell = element.closest('.ledger-entry-cell:not(.ledger-sub-entry)');
        const toggle = entryCell?.querySelector('[data-toggle-entry]');
        const cat = element.closest('.ledger-cat');
        // An event panel's currency header stands for the event's own section, which has no title row of its own.
        const typeSection = element.closest('.ledger-type-section') || (element.closest('.ledger-panel-head') && panel.querySelector('.ledger-type-section.is-bare'));
        // The block's own type, not its title: an event's blocks are titled with their section's name.
        const type = ['income', 'net'].includes(typeSection?.dataset.type) ? typeSection.dataset.type : 'expense';
        const namedSection = typeSection?.dataset.section;

        if (toggle) {
          const entryId = toggle.dataset.entryId;
          subEntryDraftParentId = entryId;
          expandedEntries.add(entryId);
          renderLedger();
          showToast('Add a note below.');
          return true;
        }
        if (cat && typeSection) {
          const categoryName = catName(cat);
          const candidates = sections.filter(item => item.type === type);
          const section = candidates.find(item => item.name === namedSection) || candidates.find(item => item.subsections.includes(categoryName)) || candidates[0];
          if (!section) {
            showToast('Add a section for this month first: right-click the currency header.');
            return true;
          }
          if (section.closed) {
            showToast(`“${section.name}” is closed. Reopen it to add to it.`);
            return true;
          }
          entryDraft = { month: mKey, property, section: section.name, type, category: categoryName };
          revealKey = catKey(mKey, property, type, categoryName);
          renderLedger();
          showToast(`Add an entry to ${categoryName}.`);
          return true;
        }
        if (typeSection) {
          const section = sections.find(item => item.type === type && item.name === namedSection) || sections.find(item => item.type === type);
          if (!section) {
            showToast('Add a section for this month first: right-click the currency header.');
            return true;
          }
          if (section.closed) {
            showToast(`“${section.name}” is closed. Reopen it to add to it.`);
            return true;
          }
          ledgerDraft = { month: mKey, property, section: section.name, role: ExpenseStore.SECTION_ROLES.fallback[ExpenseStore.sectionKind(section)] };
          renderLedger();
          showToast(`Add a subsection to ${section.name}.`);
          return true;
        }
        return false;
      };

      // The row a hold acts on: a note, an entry, a subsection, Income/Expenses, or a panel's currency header.
      const pressRowFor = target => {
        const el = getElement(target);
        if (!el || el.closest('form') || el.closest(ROW_BUTTONS)) return null;
        const note = el.closest('.ledger-sub-entry[data-note-id]');
        if (note) return note.querySelector('.ledger-entry-line') || note;
        const cell = el.closest('.ledger-entry-cell:not(.ledger-sub-entry)');
        if (cell) return cell.querySelector(':scope > .ledger-entry-line');
        return el.closest('.ledger-cat > summary, .ledger-type-section > summary, .ledger-panel-head, .month-ledger-head, [data-year-item], .ledger-year-group > summary');
      };
      let pressedRow = null;
      const pointOf = e => e.touches?.[0] ?? e.changedTouches?.[0] ?? e;
      const startLongPress = (target, e) => {
        suppressClickUntil = 0; // a new press means the previous press's click has happened or never will
        longPressFired = false;
        const row = pressRowFor(target);
        if (!row) return;
        longPressTarget = getElement(target);
        longPressStart = { x: pointOf(e).pageX, y: pointOf(e).pageY };
        pressedRow = row;
        row.classList.add('is-pressing');
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          pressedRow?.classList.remove('is-pressing');
          const target = menuTargetFor(longPressTarget);
          longPressFired = Boolean(target);
          if (target) {
            // The menu opens instead of the click the release would give; swallow that click, whenever it comes.
            suppressClickUntil = Infinity;
            navigator.vibrate?.(12);
            openRowMenu(target, null, true, { addAt: addAtRow });
          }
        }, LONG_PRESS_DURATION);
      };

      const endLongPress = () => {
        pressedRow?.classList.remove('is-pressing');
        pressedRow = null;
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
        if (suppressClickUntil === Infinity) suppressClickUntil = Date.now() + 600;
        longPressFired = false;
        longPressTarget = null;
        longPressStart = null;
      };

      const checkLongPressMove = (e) => {
        if (!longPressTimer || !longPressStart) return;
        const dx = Math.abs(pointOf(e).pageX - longPressStart.x);
        const dy = Math.abs(pointOf(e).pageY - longPressStart.y);
        if (dx > LONG_PRESS_MOVE_THRESHOLD || dy > LONG_PRESS_MOVE_THRESHOLD) {
          endLongPress();
        }
      };

      ledger.addEventListener('touchstart', (e) => {
        startLongPress(e.target, e);
      }, { passive: false });

      // After a touch the browser replays mousedown/mouseup/click; ignore that replay so it neither starts a
      // second hold nor clears the click suppression. Touch end events go to the element first touched, which a
      // hold has just re-rendered away, so releases are caught as pointer events on the window instead.
      let lastTouchEnd = 0;
      const endPointer = event => {
        if (event.pointerType !== 'mouse') lastTouchEnd = Date.now();
        endLongPress();
      };
      window.addEventListener('pointerup', endPointer);
      window.addEventListener('pointercancel', endLongPress);
      // A finger moving away during the hold cancels it (watched on the window, as the row may re-render).
      window.addEventListener('touchmove', checkLongPressMove, { passive: true });

      // Android raises the context menu mid-hold and cancels the touch; keep the hold alive.
      ledger.addEventListener('contextmenu', (e) => {
        if (longPressTimer || longPressFired || Date.now() < suppressClickUntil) return e.preventDefault();
        // A mouse right-click opens the row menu for whatever it is on (its Tags… item tags an entry or a note).
        const target = Date.now() - lastTouchEnd > 500 && (!e.pointerType || e.pointerType === 'mouse') ? menuTargetFor(e.target) : null;
        if (target) {
          e.preventDefault();
          openRowMenu(target, { x: e.clientX, y: e.clientY }, false, { addAt: addAtRow });
        }
      });

    }
    function escapeHtml(value) {
      return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    }
    // ---- Name suggestions ----
    // Typing a section or subsection name lists names already used anywhere, best match first: exact, then names that
    // start with the text, then a word inside that starts with it, then anywhere inside, then the letters in order.
    // Ties go to names from the same subsection (near), then the most used, then the most recent. Nothing is chosen unless picked (↑/↓ then Enter or Tab, or a click), so a new name can
    // always be typed and saved as is.
    const nameKey = ExpenseStore.nameKey;
    const WORD_BREAK = /[\s\-_/&,.()>·|]/;
    function rankNames(query, items, limit = 8) {
      const q = nameKey(query);
      if (!q) return [];
      const letters = Array.from(q);
      const results = [];
      items.forEach(item => {
        const key = nameKey(item.name);
        let score = -1;
        let at = key.indexOf(q);
        if (key === q) score = 0;
        else if (at === 0) score = 1;
        else if (at > 0) {
          score = 3;
          for (let i = at; i >= 0; i = key.indexOf(q, i + 1)) {
            if (WORD_BREAK.test(key[i - 1])) { score = 2; at = i; break; }
          }
        } else if (letters.length >= 2) {
          // Letters in order with gaps, e.g. "emi hm" → "EMI - Home Loan"; tighter spans rank higher.
          let from = 0;
          let first = -1;
          const ok = letters.every(letter => {
            if (letter === ' ') return true;
            const found = key.indexOf(letter, from);
            if (found < 0) return false;
            if (first < 0) first = found;
            from = found + letter.length;
            return true;
          });
          // Only when the letters sit close together; scattered hits across a long name are noise.
          if (ok && from - first <= letters.length * 3) { score = 4; at = from - first; }
        }
        if (score >= 0) results.push({ item, score, at });
      });
      return results
        .sort((a, b) => a.score - b.score || Number(Boolean(b.item.near)) - Number(Boolean(a.item.near)) || b.item.uses - a.item.uses || String(b.item.last || '').localeCompare(String(a.item.last || '')) || a.at - b.at || a.item.name.length - b.item.name.length || a.item.name.localeCompare(b.item.name))
        .slice(0, limit)
        .map(result => result.item);
    }
    const suggest = (() => {
      const box = document.createElement('div');
      box.className = 'suggest-box';
      box.id = 'name-suggestions';
      box.setAttribute('role', 'listbox');
      box.hidden = true;
      const settings = new WeakMap();
      let active = null; // { input, results, index }
      const marked = (name, query) => {
        const lower = name.normalize('NFC').toLocaleLowerCase();
        const q = query.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
        const at = q ? lower.indexOf(q) : -1;
        if (at < 0) return escapeHtml(name);
        return `${escapeHtml(name.slice(0, at))}<mark>${escapeHtml(name.slice(at, at + q.length))}</mark>${escapeHtml(name.slice(at + q.length))}`;
      };
      const place = () => {
        if (!active) return;
        if (!active.input.isConnected) return close();
        const r = active.input.getBoundingClientRect();
        box.style.minWidth = `${Math.max(r.width, 220)}px`;
        const height = box.offsetHeight;
        const above = innerHeight - r.bottom < height + 12 && r.top > height + 12;
        box.style.top = `${above ? r.top - height - 4 : r.bottom + 4}px`;
        box.style.left = `${Math.max(8, Math.min(r.left, innerWidth - box.offsetWidth - 8))}px`;
      };
      function close() {
        if (!active) return;
        active.input.setAttribute('aria-expanded', 'false');
        active.input.removeAttribute('aria-activedescendant');
        active = null;
        box.hidden = true;
      }
      const render = () => {
        const { input, results, index } = active;
        if (!results.length) {
          box.hidden = true;
          input.setAttribute('aria-expanded', 'false');
          return;
        }
        box.innerHTML = results.map((item, i) => `<div class="suggest-item${i === index ? ' is-active' : ''}" role="option" id="name-suggestion-${i}" aria-selected="${i === index}" data-index="${i}"><span class="suggest-name">${marked(item.name, input.value)}</span>${item.note ? `<small>${escapeHtml(item.note)}</small>` : ''}</div>`).join('')
          + '<p class="suggest-hint">↑ ↓ to choose · Enter to use · Esc to close</p>';
        // A modal dialog sits in the top layer, so the list must live inside it to be seen.
        const host = input.closest('dialog') || document.body;
        if (box.parentElement !== host) host.append(box);
        box.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        if (index >= 0) input.setAttribute('aria-activedescendant', `name-suggestion-${index}`);
        else input.removeAttribute('aria-activedescendant');
        place();
      };
      const refresh = input => {
        const options = settings.get(input);
        if (!options) return;
        active = { input, results: rankNames(input.value, options.items()), index: -1 };
        render();
      };
      const pick = index => {
        const { input, results } = active;
        const item = results[index];
        close();
        settings.get(input)?.onPick(item, input);
      };
      box.addEventListener('pointerdown', event => event.preventDefault());
      box.addEventListener('click', event => {
        const option = event.target.closest('[data-index]');
        if (option && active) pick(Number(option.dataset.index));
      });
      // Capture phase, so a highlighted pick wins over the field's own Enter, Tab and Esc handling.
      document.addEventListener('keydown', event => {
        if (!active || event.target !== active.input || box.hidden) return;
        const count = active.results.length;
        const stop = () => { event.preventDefault(); event.stopImmediatePropagation(); };
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          stop();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          active.index = active.index + step >= count ? -1 : active.index + step < -1 ? count - 1 : active.index + step;
          render();
        } else if ((event.key === 'Enter' || event.key === 'Tab') && active.index >= 0) {
          stop();
          pick(active.index);
        } else if (event.key === 'Escape') {
          stop();
          close();
        }
      }, true);
      window.addEventListener('scroll', place, true);
      window.addEventListener('resize', place);
      return {
        close,
        // items(): [{ name, uses, note? }] to choose from; onPick(item, input) applies the choice.
        attach(input, options) {
          settings.set(input, options);
          if (input.dataset.suggest) return;
          input.dataset.suggest = 'on';
          input.setAttribute('role', 'combobox');
          input.setAttribute('aria-autocomplete', 'list');
          input.setAttribute('aria-controls', 'name-suggestions');
          input.setAttribute('aria-expanded', 'false');
          input.setAttribute('autocomplete', 'off');
          input.addEventListener('input', () => refresh(input));
          input.addEventListener('focus', () => { if (input.value.trim()) refresh(input); });
          input.addEventListener('blur', () => { if (active?.input === input) close(); });
        }
      };
    })();
    const usesNote = uses => `used ${uses}×`;
    // Subsection names of one type, minus those the caller already has.
    function subsectionChoices(type, taken = []) {
      const takenKeys = new Set(taken.map(nameKey));
      return store.nameCatalog().subsections
        .filter(item => item.type === type && !takenKeys.has(nameKey(item.name)))
        .map(item => ({ ...item, note: usesNote(item.uses) }));
    }
    // Entry or note descriptions used before; those filed under the same subsection rank first. The field's own current
    // text is left out. Past months load in the background the first time, so suggestions cover the whole year.
    function descriptionChoices(kind, { type, category } = {}, current = '') {
      warmDescriptions();
      const here = type && category ? `${type}:${nameKey(category)}` : null;
      const skip = nameKey(current);
      return store.descriptionCatalog()[kind]
        .filter(item => nameKey(item.name) !== skip)
        .map(item => ({ ...item, near: Boolean(here && item.categories.has(here)), note: here && item.categories.has(here) ? `here · ${usesNote(item.uses)}` : usesNote(item.uses) }));
    }
    // Each year loads once; a failed load is retried the next time a description field asks.
    const warmYears = new Set();
    function warmDescriptions() {
      const year = new Date().getFullYear();
      [year, year - 1].filter(value => store.year(value) && !warmYears.has(value)).forEach(value => {
        warmYears.add(value);
        store.ensureYear(value).catch(error => {
          warmYears.delete(value);
          console.warn('Could not load past entries for suggestions; will retry.', error);
        });
      });
    }
    // Picking a description fills it in and moves on to the next field.
    const pickDescription = (form, next = 'place') => (item, input) => {
      input.value = item.name;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      suggest.close();
      form.elements[next]?.focus();
    };
    function sectionChoices(taken = []) {
      const takenKeys = new Set(taken.map(nameKey));
      return store.nameCatalog().sections
        .filter(item => !takenKeys.has(nameKey(item.name)))
        .map(item => ({ ...item, note: `${item.type === 'income' ? 'Income' : 'Expense'} · ${usesNote(item.uses)}` }));
    }
    function viewOnly() {
      showToast('View only: you can look around, but not change anything.');
    }
    function showToast(message) {
      const toast = document.querySelector('#toast');
      toast.textContent = message;
      toast.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toast.hidden = true; }, 2500);
    }
    // ---- Month settings: double-click a month name ----
    // Per currency: whether it is used this month, whether the month brings in the previous balance, and the month's own
    // sections. Sections edited here belong to this month only.
    const monthState = { year: null, month: null, setup: null, sections: {}, dirty: new Set() };
    function renderMonthSettings() {
      const { year, month, setup } = monthState;
      document.querySelector('#month-settings-title').textContent = monthLabel(new Date(year, month, 1));
      document.querySelector('#month-currency-rows').innerHTML = store.currencyKeys().map(key => {
        const region = regions[key];
        const { active, carry } = setup[key];
        const totals = store.monthTotals(year, month, key);
        const from = store.carriedFrom(year, month, key);
        const previous = store.monthNode(year, month)?.currencies.includes(key) ? totals.previous : null;
        const amount = previous === null ? 'shown after saving' : `${previous < 0 ? '−' : '+'}${formatMoney(Math.abs(previous), key)} as ${previous < 0 ? 'an expense' : 'income'}`;
        const entries = totals.entries;
        return `<div class="month-currency${active ? '' : ' is-off'}">
          <label class="check-field is-strong"><input type="checkbox" name="month-active-${key}" data-month-active="${key}"${active ? ' checked' : ''}${active && entries ? ' disabled' : ''}><span><span class="cur-dot ${region.color}"></span>${escapeHtml(region.code)} · ${escapeHtml(region.name)}${active && entries ? ` <em>${entries} ${entries === 1 ? 'entry' : 'entries'} — remove them to turn ${escapeHtml(region.code)} off</em>` : ''}</span></label>
          ${active ? `<label class="check-field"><input type="checkbox" name="month-carry-${key}" data-month-carry="${key}"${carry ? ' checked' : ''}><span>Bring in the balance from ${escapeHtml(from)} <em>${escapeHtml(amount)}</em></span></label>` : ''}
        </div>`;
      }).join('');
      renderMonthSections();
      document.querySelector('#month-settings-error').hidden = true;
    }
    function monthSectionsFor(key) {
      const { year, month } = monthState;
      monthState.sections[key] ||= store.sectionsDraft(year, month, key).map(section => ({ ...section, originalName: section.name }));
      return monthState.sections[key];
    }
    function renderMonthSections() {
      const { year, month, setup } = monthState;
      const root = document.querySelector('#month-sections');
      root.replaceChildren();
      const items = key => transactions.filter(item => !item.parentId && !item.eventId && item.property === key && item.date.startsWith(keyOf(year, month)));
      store.currencyKeys().filter(key => setup[key].active).forEach(key => {
        const list = monthSectionsFor(key);
        const block = document.createElement('section');
        block.className = 'config-block';
        block.dataset.currency = key;
        block.innerHTML = `<div class="config-block-head"><h3><span class="cur-dot ${regions[key].color}"></span> ${escapeHtml(regions[key].code)} sections</h3><button type="button" class="quiet-button" data-month-add-section><i class="ti ti-plus" aria-hidden="true"></i> Add section</button></div><div class="config-sections"></div>`;
        const holder = block.querySelector('.config-sections');
        list.forEach((section, index) => {
          const box = document.createElement('fieldset');
          box.className = `config-section ${section.type}`;
          box.dataset.sectionIndex = index;
          const entries = items(key).filter(item => item.type === section.type && (item.section === section.originalName || (!item.section && section.subsections.includes(item.category)))).length;
          const sectionKind = section.type === 'net' ? ExpenseStore.sectionKind(section) : null;
          // Which block a custom section belongs to, whether it has been closed off, and what each of its subsections
          // stands for — all of it editable here as well as from the ledger itself.
          const kindToggle = !sectionKind ? '' : `<div class="type-toggle" role="group" aria-label="Which block this belongs to">${ExpenseStore.SECTION_ROLES.kinds.map(kind => `<button type="button" data-section-kind="${kind}" aria-pressed="${sectionKind === kind}">${window.LedgerBlueprints.GROUPS[kind].title}</button>`).join('')}</div>`;
          const closedToggle = !sectionKind ? '' : `<label class="check-field config-closed"><input type="checkbox" data-section-closed${section.closed ? ' checked' : ''}><span>Closed${section.closedOn ? ` <em>on ${escapeHtml(section.closedOn)}</em>` : ' <em>no more entries; its figures stay</em>'}</span></label>`;
          const roleRows = !sectionKind || !section.subsections.length ? '' : `<div class="config-roles"><span class="kv-key">What each one counts as</span>${section.subsections.map(sub => `<label class="config-role"><span>${escapeHtml(sub)}</span><select data-section-role="${escapeHtml(sub)}" aria-label="What ${escapeHtml(sub)} counts as">${window.LedgerBlueprints.ROLE_CHOICES[sectionKind].map(([value, label]) => `<option value="${value}"${value === ExpenseStore.subsectionRole(section, sub) ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select></label>`).join('')}</div>`;
          box.innerHTML = `<div class="config-section-head">
              <input class="config-section-name" name="section-name" value="${escapeHtml(section.name)}" placeholder="Section name" aria-label="Section name" maxlength="40">
              ${section.type === 'net' ? kindToggle : `<div class="type-toggle" role="group" aria-label="Section type"><button type="button" data-section-type="expense" aria-pressed="${section.type === 'expense'}">Expense</button><button type="button" data-section-type="income" aria-pressed="${section.type === 'income'}">Income</button></div>`}
              <span class="config-usage">${entries ? `${entries} ${entries === 1 ? 'entry' : 'entries'}` : ''}</span>
              <button type="button" class="icon-button config-remove" data-remove-section aria-label="Remove section ${escapeHtml(section.name)}" title="Remove section"><i class="ti ti-trash" aria-hidden="true"></i></button>
            </div>
            ${closedToggle}
            ${section.type === 'net' && sectionKind === 'savings' ? window.LedgerBlueprints.SectionRuleFields(ExpenseStore.sectionCalc(section), { esc: escapeHtml }) : ''}
            ${roleRows}
            <div class="kv-row"><span class="kv-key">Subsections</span></div>`;
          box.querySelector('.kv-row').append(chipInput({
            values: section.subsections,
            label: `Subsections of ${section.name || 'section'}`,
            placeholder: 'Type a name, press Enter or comma',
            countFor: name => items(key).filter(item => item.type === section.type && item.category.toLowerCase() === name.toLowerCase()).length,
            onChange: () => monthState.dirty.add(key),
            suggestions: values => subsectionChoices(section.type, values)
          }));
          suggest.attach(box.querySelector('.config-section-name'), {
            items: () => sectionChoices(list.filter(other => other !== section).map(other => other.name)),
            onPick: item => {
              Object.assign(section, { name: item.name, type: item.type });
              monthState.dirty.add(key);
              renderMonthSections();
            }
          });
          holder.append(box);
        });
        if (!list.length) holder.innerHTML = '<p class="config-muted">No sections this month yet. Add one to start categorising entries.</p>';
        root.append(block);
      });
    }
    function openMonthSettings(year, month) {
      if (isViewer) return viewOnly();
      if (!store.year(year)) return showToast(`${year} is not set up in Firebase.`);
      // Section usage and the first copy of a month's sections need its entries.
      store.ensureMonth(year, month).then(() => {
        Object.assign(monthState, { year, month, setup: JSON.parse(JSON.stringify(store.monthSetup(year, month))), sections: {}, dirty: new Set() });
        renderMonthSettings();
        document.querySelector('#month-settings-dialog').showModal();
      }, error => {
        console.error('Could not load the month from Firebase.', error);
        showToast('Could not load that month from Firebase.');
      });
    }
    // ---- Section setup: how a custom section (L1) and each of its subsections (L2) count ----
    // Opened from the section heading's settings button, and right after a subsection is added to a custom section.
    // The setup dialog works on one of two things: a section, whose parts are its subsections, or a block, whose
    // parts are the sections in it. `block` holds which kind of block when it is one, and is null for a section.
    const setupState = { month: null, property: null, name: null, draft: null, focus: null, section: null, block: null };
    // The sections of the block being set up, each worked out its own way, which is what a block counts from.
    function setupBlockParts() {
      const { month, property, block } = setupState;
      const scope = panelScope(month, property);
      return scope.sections().filter(item => item.type === 'net' && ExpenseStore.sectionKind(item) === block)
        .map(section => {
          const amounts = Object.fromEntries((section.subsections || []).map(sub => [sub, []]));
          transactions.filter(item => !item.parentId && scope.match(item) && item.type === 'net'
            && (item.section === section.name || (!item.section && section.subsections.includes(item.category))))
            .forEach(item => (amounts[item.category] ||= []).push({ amount: store.entryTotal(item.id), split: item.split || null, alloc: item.alloc || null }));
          return { name: section.name, ...ExpenseStore.runCalc(section, amounts) };
        });
    }
    // This section's entry amounts by subsection, for the preview (an entry counts as the sum of its notes).
    function setupAmounts() {
      const { month, property, name } = setupState;
      const scope = panelScope(month, property);
      const section = scope.sections().find(item => item.name === name);
      setupState.section = section || null;
      const amounts = Object.fromEntries((section?.subsections || []).map(sub => [sub, []]));
      // The same shape the panel builds, splits and allocations included: the preview has to be the figures on the
      // page, or the dialog teaches a formula against numbers the ledger does not have.
      transactions.filter(item => !item.parentId && scope.match(item) && item.type === 'net' && (item.section === name || (!item.section && section?.subsections.includes(item.category))))
        .forEach(item => (amounts[item.category] ||= []).push({ amount: store.entryTotal(item.id), split: item.split || null, alloc: item.alloc || null }));
      return amounts;
    }
    const SIDES = [['income', 'Income'], ['expense', 'Expenses']];
    const CALC_COLORS = 8;
    const colorOf = id => (Number(id.slice(1)) - 1) % CALC_COLORS;
    // Whether a custom section's equations name any subsection by id (a new subsection is then left out until put in).
    function usesSubsectionIds(section) {
      const calc = ExpenseStore.sectionCalc(section);
      return [...calc.lines, calc.income.mode !== 'off' ? calc.income.formula : '', calc.expense.mode !== 'off' ? calc.expense.formula : ''].some(text => /\bE\d+\b/i.test(text));
    }
    // An equation field: the input over a copy of its text, coloured by what each name stands for.
    const calcField = (attrs, value, placeholder) => `<span class="calc-field"><span class="calc-hl" aria-hidden="true"></span><input ${attrs} name="calc-field" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" autocapitalize="off" spellcheck="false"></span>`;
    function paintField(input) {
      const { draft } = setupState;
      const ids = new Map(draft.vars.map(item => [item.id, colorOf(item.id)]));
      const defined = new Set(draft.lines.map(line => /^\s*([A-Za-z_]\w*)\s*=/.exec(line)?.[1].toUpperCase()).filter(Boolean));
      const { functions, grand, totals } = ExpenseStore.CALC_NAMES;
      const hl = input.previousElementSibling;
      hl.innerHTML = input.value.replace(/([A-Za-z_]\w*)|[^A-Za-z_]+/g, (text, word) => {
        if (!word) return escapeHtml(text);
        const key = word.toUpperCase();
        const tone = ids.has(key) ? `v${ids.get(key)}` : grand.includes(key) ? `g-${key[1].toLowerCase()}` : totals.includes(key) ? 'is-total' : functions.includes(key) ? 'is-fn' : defined.has(key) ? 'is-var' : 'is-unknown';
        return `<span class="${tone}">${escapeHtml(word)}</span>`;
      });
      hl.scrollLeft = input.scrollLeft;
    }
    // Which kind the dialog is working on: a block's own kind, or the section's.
    const setupKind = () => setupState.block || ExpenseStore.sectionKind(setupState.section);
    // A settlement says in one word what it reports to the month (see ExpenseStore.SETTLE_MODES), because that is the
    // one thing about it nobody can work out from the entries. Picking a word writes its equations below, so the
    // dialog always shows what the word actually means and the two can never drift apart; editing those equations by
    // hand moves it to Custom, which is the honest name for equations nobody chose from a list.
    function renderSettleModes() {
      const row = document.querySelector('#calc-modes');
      if (!row) return;
      const isSettlement = setupKind() === 'settlement';
      row.hidden = !isSettlement;
      if (!isSettlement) return (row.innerHTML = '');
      const now = ExpenseStore.settleMode(setupState.draft);
      row.innerHTML = ExpenseStore.SETTLE_MODES.map(mode => {
        const { label, hint } = ExpenseStore.SETTLE_MODE_LABELS[mode];
        return `<button type="button" class="calc-mode" data-settle-mode="${mode}" aria-pressed="${mode === now}" title="${escapeHtml(hint)}"><b>${escapeHtml(label)}</b><span>${escapeHtml(hint)}</span></button>`;
      }).join('');
    }
    // Everything a word stands for, written out. Keeping the part ids means a settlement that names one of its own
    // subsections in a custom equation can be moved to a word and back without losing which subsection it meant.
    function setSettleMode(mode) {
      const { draft } = setupState;
      if (mode === 'custom') {
        draft.mode = 'custom';
      } else {
        Object.assign(draft, ExpenseStore.settlePreset(mode, draft.vars));
      }
      setupState.target = null;
      renderSectionSetup();
    }
    // A hand-edit is nobody's preset any more. It is said once, when the first edit happens, rather than on every
    // keystroke, so the picker does not flicker while a formula is being typed.
    function markCustom() {
      const { draft } = setupState;
      if (setupKind() !== 'settlement' || ExpenseStore.settleMode(draft) === 'custom') return;
      draft.mode = 'custom';
      renderSettleModes();
    }
    function renderSectionSetup() {
      const { month, property, name, draft } = setupState;
      document.querySelector('#section-setup-title').textContent = name;
      const what = setupState.block ? 'Block setup' : 'Section setup';
      document.querySelector('#section-setup-where').textContent = `${what} · ${regions[property].code} · ${panelScope(month, property).label}`;
      renderSettleModes();
      // The part ids stand for whatever this is counting over: a section's subsections, or a block's sections.
      document.querySelector('[data-calc-parts]').textContent = setupState.block ? 'E1, E2… the sections in it' : 'E1, E2… subsections';
      document.querySelector('#calc-lines').innerHTML = draft.lines.map((line, index) => `<div class="calc-row" data-line="${index}">
          ${calcField(`data-calc-line="${index}" aria-label="Calculation ${index + 1}"`, line, 'Name = E1 / 2')}
          <output class="calc-value"></output>
          <button type="button" class="icon-button calc-remove" data-calc-remove="${index}" aria-label="Remove this line" title="Remove"><i class="ti ti-x" aria-hidden="true"></i></button>
          <p class="calc-error" hidden></p>
        </div>`).join('') || '<p class="config-muted calc-none">No calculations. Add a line to work things out step by step, or write the result straight below.</p>';
      const options = mode => [['count', 'Add to total'], ['show', 'Show only'], ['off', 'Off']].map(([value, label]) => `<option value="${value}"${value === mode ? ' selected' : ''}>${label}</option>`).join('');
      document.querySelector('#calc-out').innerHTML = SIDES.map(([type, label]) => `<div class="calc-row is-out ${type}" data-side="${type}">
          <b>${label}</b>
          <select name="side-mode-${type}" data-side-mode="${type}" aria-label="${label}: add to the month">${options(draft[type].mode)}</select>
          ${calcField(`data-calc-out="${type}" aria-label="${label} for the month"`, draft[type].formula, type === 'income' ? 'e.g. GI (empty: nothing)' : 'e.g. GE (empty: nothing)')}
          <output class="calc-value"></output>
          <p class="calc-error" hidden></p>
        </div>`).join('');
      updateSetupPreview();
    }
    // Live: chips with their values, each line's and each side's result or problem, and the colours in every field.
    function updateSetupPreview() {
      const { property, name, draft, block } = setupState;
      const summary = block
        ? ExpenseStore.runBlockCalc({ name, kind: block }, setupBlockParts(), draft)
        : (() => {
          const amounts = setupAmounts();
          const live = setupState.section;
          return ExpenseStore.runCalc({ name, subsections: Object.keys(amounts), kind: ExpenseStore.sectionKind(live), roles: live?.roles || {}, calc: draft }, amounts);
        })();
      setupState.summary = summary;
      const money = minor => `${minor < 0 ? '−' : ''}${formatMoney(Math.abs(minor), property)}`;
      const chip = (id, label, minor, tone, title = `Put ${id} in the equation`) => `<button type="button" class="calc-chip ${tone}" data-insert="${id}" title="${escapeHtml(title)}"><b>${id}</b>${label ? `<span>${escapeHtml(label)}</span>` : ''}${minor === undefined ? '<em class="is-unset">not set</em>' : `<em class="${minor < 0 ? 'expense' : 'income'}">${money(minor)}</em>`}</button>`;
      // Subsections; the entries' own totals; then GI / GE / GB, shown in the heading only once a line sets them.
      const minorOf = key => Math.round((summary.base[key] || 0) * 100);
      const totalChip = (id, title) => chip(id, '', minorOf(id), 'is-total', title);
      // A settlement is offered the figures a settlement is actually about: what is outstanding, what was really
      // yours, the money that passed between the two sides, and how much of that has been said what it was for.
      const roleChips = setupKind() === 'savings'
        ? totalChip('SV', 'Put into the pot less what was taken out') + totalChip('RT', 'Interest, dividend or gain the pot earned')
        : setupKind() === 'hold' ? totalChip('HD', 'Paid in less what came back') + totalChip('KP', 'What they kept: an expense')
        : setupKind() === 'lent' ? totalChip('LT', 'Given less what was repaid') + totalChip('LI', 'Interest earned') + totalChip('WO', 'Written off: an expense')
        : setupKind() === 'borrowed' ? totalChip('BR', 'Received less what was repaid') + totalChip('BI', 'Interest paid: an expense')
        : totalChip('OWED', 'Still outstanding: above zero is owed to you, below zero is what you owe')
          + totalChip('MS', 'Your own share of what the group spent')
          + totalChip('SI', 'Money that came to you from the other side')
          + totalChip('SO', 'Money you handed over to the other side')
          + totalChip('AL', 'Of that, how much has been said what it was for')
          + totalChip('UA', 'Of that, how much has not been said what it was for');
      document.querySelector('#calc-chips').innerHTML = summary.subs.map(sub => chip(sub.id, sub.name, sub.sum, `v${colorOf(sub.id)}`)).join('')
        + totalChip('CI', 'Cash in: every entry that brought money in, leaving notes out')
        + totalChip('CO', 'Cash out: every entry that took money out, leaving notes out')
        + roleChips
        + totalChip('TI', 'All positive entries, notes included') + totalChip('TE', 'All negative entries, notes included, as a positive sum')
        + chip('GI', '', summary.stats.income, 'g-i', 'Income in the heading: set it with a line GI = …')
        + chip('GE', '', summary.stats.expenses, 'g-e', 'Expenses in the heading: set it with a line GE = …')
        + chip('GB', '', summary.stats.balance, 'g-b', 'Balance in the heading: set it with a line GB = …');
      const show = (row, result, mode) => {
        // A result for the month takes its side's colour; a line's value, its sign's.
        const tone = row.dataset.side || (result.value < 0 ? 'expense' : 'income');
        row.querySelector('.calc-value').innerHTML = result.error || result.blank || result.empty || mode === 'off' ? '' : `= <span class="${tone}">${money(result.value)}</span>`;
        const error = row.querySelector('.calc-error');
        error.textContent = result.error || '';
        error.hidden = !result.error;
        error.classList.toggle('is-soft', result.fatal === false);
        row.querySelector('input').toggleAttribute('aria-invalid', Boolean(result.error && result.fatal !== false));
      };
      document.querySelectorAll('#calc-lines .calc-row').forEach(row => show(row, summary.lines[Number(row.dataset.line)] || {}));
      SIDES.forEach(([type]) => {
        const side = summary.sides[type];
        const row = document.querySelector(`#calc-out [data-side="${type}"]`);
        row.toggleAttribute('data-off', side.mode === 'off');
        show(row, side.mode === 'off' ? {} : { value: side.result, error: side.error, fatal: side.fatal, empty: side.empty }, side.mode);
      });
      document.querySelectorAll('#section-setup-form .calc-field input').forEach(paintField);
    }
    // Opens the same dialog on a whole block, its parts being the sections in it. A block that has never been set up
    // starts from the default, which works out to exactly what the block already posts — so opening this and saving
    // without touching anything changes no figure.
    function openBlockSetup(month, property, kind) {
      if (isViewer) return showToast('This account can view the ledger but not change it.');
      if (String(month).startsWith('ev:')) return showToast('An event has no blocks to set up.');
      const [year, monthIndex] = yearMonthOf(month);
      const names = panelScope(month, property).sections()
        .filter(item => item.type === 'net' && ExpenseStore.sectionKind(item) === kind).map(item => item.name);
      const stored = store.storedBlockCalc(year, monthIndex, property, kind);
      const title = store.blockNames(year, monthIndex, property)[kind];
      Object.assign(setupState, { month, property, name: title, focus: null, target: null, section: null, block: kind,
        draft: JSON.parse(JSON.stringify(ExpenseStore.blockCalc(stored, names, kind))) });
      document.querySelector('#section-setup-error').hidden = true;
      renderSectionSetup();
      document.querySelector('#section-setup-dialog').showModal();
    }
    function openSectionSetup(month, property, name, focus = null) {
      if (isViewer) return showToast('This account can view the ledger but not change it.');
      const section = panelScope(month, property).sections().find(item => item.name === name);
      if (!section) return showToast('That section is no longer set up here.');
      Object.assign(setupState, { month, property, name, focus, target: null, section, block: null, draft: JSON.parse(JSON.stringify(ExpenseStore.sectionCalc(section))) });
      document.querySelector('#section-setup-error').hidden = true;
      renderSectionSetup();
      document.querySelector('#section-setup-dialog').showModal();
      // A new subsection: show its chip and start a line with it.
      const id = focus && setupState.draft.vars.find(item => item.name === focus)?.id;
      if (id) {
        document.querySelector(`#calc-chips [data-insert="${id}"]`)?.classList.add('is-focus');
        document.querySelector('#calc-out [data-calc-out="expense"]')?.focus();
      }
    }
    function setupSectionSetup() {
      const dialog = document.querySelector('#section-setup-dialog');
      const form = document.querySelector('#section-setup-form');
      const addLine = (at, text = '') => {
        setupState.draft.lines.splice(at, 0, text);
        markCustom();
        renderSectionSetup();
        const input = form.querySelector(`[data-calc-line="${at}"]`);
        input?.focus();
        input?.setSelectionRange(text.length, text.length);
      };
      form.addEventListener('change', event => {
        const mode = event.target.closest('[data-side-mode]');
        if (!mode) return;
        setupState.draft[mode.dataset.sideMode].mode = mode.value;
        markCustom();
        updateSetupPreview();
      });
      form.addEventListener('focusin', event => {
        if (event.target.closest('.calc-field input')) setupState.target = event.target;
      });
      form.addEventListener('input', event => {
        const input = event.target;
        if (input.dataset.calcLine !== undefined) setupState.draft.lines[Number(input.dataset.calcLine)] = input.value;
        else if (input.dataset.calcOut) setupState.draft[input.dataset.calcOut].formula = input.value;
        else return;
        markCustom();
        document.querySelector('#section-setup-error').hidden = true;
        updateSetupPreview();
      });
      form.addEventListener('scroll', event => {
        if (event.target.closest?.('.calc-field input')) paintField(event.target);
      }, true);
      form.addEventListener('click', event => {
        const pick = event.target.closest('[data-settle-mode]');
        if (pick) return setSettleMode(pick.dataset.settleMode);
        const chip = event.target.closest('[data-insert]');
        if (chip) {
          // Puts the id at the cursor of the field last worked on (else the Expenses result), with a + after a value.
          const input = setupState.target && form.contains(setupState.target) ? setupState.target : form.querySelector('[data-calc-out="expense"]');
          const start = input.selectionStart ?? input.value.length;
          const before = input.value.slice(0, start);
          const join = before.trim() && !/[-+*/(=,]\s*$/.test(before) ? ' + ' : before && !/\s$/.test(before) ? ' ' : '';
          input.setRangeText(`${join}${chip.dataset.insert}`, start, input.selectionEnd ?? start, 'end');
          input.focus();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }
        if (event.target.closest('[data-calc-add]')) return addLine(setupState.draft.lines.length);
        const remove = event.target.closest('[data-calc-remove]');
        if (remove) {
          setupState.draft.lines.splice(Number(remove.dataset.calcRemove), 1);
          setupState.target = null;
          markCustom();
          renderSectionSetup();
        }
      });
      form.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || !event.target.closest('.calc-field input')) return;
        event.preventDefault();
        // Enter in a line starts the next one; in a result, it saves.
        if (event.target.dataset.calcLine !== undefined) addLine(Number(event.target.dataset.calcLine) + 1);
        else form.requestSubmit();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        updateSetupPreview();
        const { month, property, name, draft, summary } = setupState;
        const error = document.querySelector('#section-setup-error');
        const lineIndex = summary.lines.findIndex(line => line.error && line.fatal !== false);
        const side = SIDES.find(([type]) => summary.sides[type].mode !== 'off' && summary.sides[type].error && summary.sides[type].fatal !== false);
        if (lineIndex >= 0 || side) {
          error.textContent = lineIndex >= 0 ? `Line ${lineIndex + 1}: ${summary.lines[lineIndex].error}` : `${side[1]}: ${summary.sides[side[0]].error}`;
          error.hidden = false;
          return (lineIndex >= 0 ? form.querySelector(`[data-calc-line="${lineIndex}"]`) : form.querySelector(`[data-calc-out="${side[0]}"]`)).focus();
        }
        const result = type => ({ mode: draft[type].mode, formula: draft[type].formula.trim() });
        const calc = { v: 3, vars: draft.vars, lines: draft.lines.map(line => line.trim()).filter(Boolean), income: result('income'), expense: result('expense'),
          ...(setupKind() === 'settlement' && { mode: ExpenseStore.settleMode(draft) }) };
        if (setupState.block) {
          const [year, monthIndex] = yearMonthOf(month);
          trackSave(store.saveBlockCalc(year, monthIndex, property, setupState.block, calc));
          dialog.close();
          renderLedger();
          return showToast(`Saved how the “${name}” block counts.`);
        }
        const scope = panelScope(month, property);
        const section = scope.own().find(item => item.name === name);
        if (!section) return dialog.close();
        ExpenseStore.ensureCalc(section);
        section.calc = calc;
        scope.save();
        dialog.close();
        renderLedger();
        showToast(`Saved how “${name}” counts.`);
      });
    }
    // ---- What a repayment covers -------------------------------------------------------------
    // One payment hardly ever pays off one thing. Hand 130,000 back and it clears the rent, part of the car and the
    // whole of a loan; money arriving is the same question the other way round — what is it for. Without somewhere
    // to say so, a settlement can only tell you a single net figure and you are left remembering the rest.
    //
    // So a "Settled up" entry can be spread over the subsections of its own settlement. The entry's sign still says
    // which way the money went; this only says how much of it belonged to each thing. Nothing has to be allocated,
    // and what is allocated never changes the settlement's own totals — it divides what is outstanding between the
    // things the settlement is about, so each of them can say where it stands on its own.
    const allocState = { id: null, draft: new Map(), rows: [], amount: 0, property: null };
    // The settlement an entry sits in, worked out as the panel works it out, so the figures in the picker are the
    // figures on the page rather than a second opinion about them.
    function settlementFor(item) {
      if (!item || item.type !== 'net') return null;
      const mKey = item.eventId ? `ev:${item.eventId}` : item.date.slice(0, 7);
      const scope = panelScope(mKey, item.property);
      const section = scope.sections().find(entry => entry.type === 'net'
        && (item.section ? entry.name === item.section : entry.subsections.includes(item.category)));
      if (!section || ExpenseStore.sectionKind(section) !== 'settlement') return null;
      const amounts = Object.fromEntries((section.subsections || []).map(sub => [sub, []]));
      transactions.filter(row => !row.parentId && scope.match(row) && row.type === 'net'
        && (row.section === section.name || (!row.section && section.subsections.includes(row.category))))
        .forEach(row => (amounts[row.category] ||= []).push({ amount: store.entryTotal(row.id), split: row.split || null, alloc: row.alloc || null }));
      return { mKey, property: item.property, scope, section, summary: ExpenseStore.runCalc(section, amounts) };
    }
    // Whether this row is one that can say what it covers: a real entry, in a settlement, under a "Settled up"
    // subsection. A cost already says what it was for by sitting under that heading, so it is never asked.
    function allocatable(item) {
      const home = settlementFor(item);
      if (!home || item.parentId) return null;
      return ExpenseStore.subsectionRole(home.section, item.category) === ExpenseStore.ALLOC_ROLE ? home : null;
    }
    function openAllocDialog(id) {
      if (isViewer) return viewOnly();
      const item = transactions.find(row => row.id === id);
      const home = item && allocatable(item);
      if (!home) return showToast('Only a “Settled up” entry in a settlement can say what it covers.');
      const amount = store.entryTotal(item.id);
      if (!amount) return showToast('Give the entry an amount first.');
      const { section, summary, property } = home;
      const owedBy = new Map((summary.settle.purposes || []).map(part => [part.name, part]));
      // Everything in the settlement this money could be for: its own subsection is left out (money cannot pay
      // itself off), and so is a memo subsection, which states a share rather than holding any money.
      const memo = new Set(ExpenseStore.SECTION_ROLES.memo);
      const rows = (section.subsections || [])
        .filter(name => name !== item.category && !memo.has(ExpenseStore.subsectionRole(section, name)))
        .map(name => ({ name, owed: Number(owedBy.get(name)?.owed) || 0, laid: Number(owedBy.get(name)?.laid) || 0 }));
      // An allocation to a subsection that has since gone is still shown, so it can be seen and taken off rather
      // than quietly counting for nothing.
      ExpenseStore.normalizeAlloc(item.alloc).forEach(part => {
        if (!rows.some(row => row.name === part.to)) rows.push({ name: part.to, owed: 0, laid: 0, gone: true });
      });
      Object.assign(allocState, { id, property, amount, rows,
        draft: new Map(ExpenseStore.allocFor(amount, item.alloc).map(part => [part.to, part.a])) });
      document.querySelector('#alloc-dialog-title').textContent = item.description || 'This entry';
      document.querySelector('#alloc-where').textContent = `${section.name} · ${regions[property].code} · ${home.scope.label}`;
      document.querySelector('#alloc-blurb').textContent = amount > 0
        ? `${formatMoney(Math.abs(amount), property)} came in. What was it for?`
        : `${formatMoney(Math.abs(amount), property)} went out. What did it pay off?`;
      document.querySelector('#alloc-error').hidden = true;
      renderAlloc();
      document.querySelector('#alloc-dialog').showModal();
      document.querySelector('#alloc-list input')?.focus();
    }
    const allocUsed = () => [...allocState.draft.values()].reduce((sum, value) => sum + value, 0);
    function renderAlloc() {
      const { rows, property, amount, draft } = allocState;
      const money = minor => `${minor < 0 ? '−' : ''}${formatMoney(Math.abs(minor), property)}`;
      document.querySelector('#alloc-list').innerHTML = rows.length ? rows.map(row => {
        // What is still open on that one thing, said the way round the reader is standing: above zero they owe you.
        const note = row.gone ? 'no longer a subsection here'
          : row.owed > 0 ? `${money(row.owed)} still owed to you`
            : row.owed < 0 ? `${money(-row.owed)} you still owe`
              : row.laid ? 'nothing outstanding' : 'nothing recorded against it yet';
        const value = draft.get(row.name);
        return `<label class="alloc-row${row.gone ? ' is-gone' : ''}"><span class="alloc-name">${escapeHtml(row.name)}<small>${escapeHtml(note)}</small></span><input name="alloc" data-alloc-to="${escapeHtml(row.name)}" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" value="${value ? escapeHtml(String(value / 100)) : ''}" placeholder="0" aria-label="How much of this covers ${escapeHtml(row.name)}"></label>`;
      }).join('') : '<p class="config-muted">This settlement has nothing else in it yet. Add what the money was for as a subsection first.</p>';
      const left = Math.abs(amount) - allocUsed();
      const out = document.querySelector('#alloc-left');
      out.textContent = left > 0 ? `${money(left)} of ${money(Math.abs(amount))} not yet said what for.`
        : left < 0 ? `${money(-left)} more than the entry itself.`
          : `All ${money(Math.abs(amount))} accounted for.`;
      out.classList.toggle('is-over', left < 0);
    }
    function setupAllocDialog() {
      const dialog = document.querySelector('#alloc-dialog');
      const form = document.querySelector('#alloc-form');
      form.addEventListener('input', event => {
        const input = event.target.closest('[data-alloc-to]');
        if (!input) return;
        const read = ExpenseStore.readAmount(input.value);
        const minor = read.empty || read.error ? 0 : Math.abs(Math.round(read.value * 100));
        if (minor) allocState.draft.set(input.dataset.allocTo, minor); else allocState.draft.delete(input.dataset.allocTo);
        input.toggleAttribute('aria-invalid', Boolean(read.error));
        document.querySelector('#alloc-error').hidden = true;
        // Only the running total is redrawn while typing: rewriting the rows would take the caret with them.
        const left = Math.abs(allocState.amount) - allocUsed();
        const money = value => `${value < 0 ? '−' : ''}${formatMoney(Math.abs(value), allocState.property)}`;
        const out = document.querySelector('#alloc-left');
        out.textContent = left > 0 ? `${money(left)} of ${money(Math.abs(allocState.amount))} not yet said what for.`
          : left < 0 ? `${money(-left)} more than the entry itself.`
            : `All ${money(Math.abs(allocState.amount))} accounted for.`;
        out.classList.toggle('is-over', left < 0);
      });
      document.querySelector('#alloc-clear').addEventListener('click', () => {
        allocState.draft.clear();
        renderAlloc();
      });
      // What is left over goes against whatever is still outstanding, most outstanding first and never past it —
      // which is what anyone would do by hand, and is the whole gesture for the common case of paying one thing off.
      document.querySelector('#alloc-rest').addEventListener('click', () => {
        let left = Math.abs(allocState.amount) - allocUsed();
        if (left <= 0) return showToast('Nothing left to spread.');
        // Money coming in pays off what they owe me; money going out pays off what I owe. Each way round only ever
        // goes against the things that are actually open in that direction, so a repayment is never put against a
        // thing it could not possibly have paid for.
        const coming = allocState.amount > 0;
        [...allocState.rows]
          .map(row => ({ row, open: coming ? row.owed : -row.owed }))
          .filter(item => item.open > 0)
          .sort((a, b) => b.open - a.open)
          .forEach(({ row, open }) => {
            const already = allocState.draft.get(row.name) || 0;
            const take = Math.min(left, Math.max(0, open - already));
            if (!take) return;
            left -= take;
            allocState.draft.set(row.name, already + take);
          });
        renderAlloc();
        if (left > 0) showToast('Nothing more is outstanding; the rest is left unsaid.');
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const error = document.querySelector('#alloc-error');
        const over = allocUsed() - Math.abs(allocState.amount);
        if (over > 0) {
          error.textContent = `That is ${formatMoney(over, allocState.property)} more than the entry itself. Take some off first.`;
          error.hidden = false;
          return;
        }
        const item = transactions.find(row => row.id === allocState.id);
        if (!item) {
          dialog.close();
          return showToast('Could not find that entry. Refresh and try again.');
        }
        // Kept in the order the settlement lists them, so two entries covering the same things read the same way.
        const list = allocState.rows.map(row => ({ to: row.name, a: allocState.draft.get(row.name) || 0 })).filter(part => part.a);
        if (list.length) item.alloc = list; else delete item.alloc;
        saveTransactions();
        dialog.close();
        renderLedger();
        showToast(list.length
          ? `“${item.description}” covers ${list.length === 1 ? list[0].to : `${list.length} things`}.`
          : `“${item.description}”: nothing said about what it covers.`);
      });
    }

    // ---- Merging closed sections ----
    // Only closed ones are offered: while something is still outstanding it belongs on its own, where it can be
    // followed. Once two or more are settled and were really the same running thing — the same trip, the same person,
    // the same pot — they can be folded into one so the month stops carrying a row per occasion.
    const mergeState = { month: null, property: null, kind: null, picked: new Set() };
    function mergeCandidates() {
      const { month, property, kind } = mergeState;
      return panelScope(month, property).sections()
        .filter(item => item.type === 'net' && item.closed && ExpenseStore.sectionKind(item) === kind);
    }
    // The list is drawn once, when the dialog opens. Ticking a box only refreshes the "keep it all under" choice:
    // redrawing the list under the pointer would throw away the tick that was just made.
    function renderMergeDialog() {
      const { property, picked } = mergeState;
      const one = (window.LedgerBlueprints.GROUPS[mergeState.kind] || window.LedgerBlueprints.GROUPS.settlement).one;
      document.querySelector('#merge-blurb').textContent = `Pick the closed ${one}s that were really the same thing. Their subsections and every entry move across; nothing is lost and no figure changes.`;
      document.querySelector('#merge-list').innerHTML = mergeCandidates().map(section => {
        const settle = sectionSettle(mergeState.month, property, section);
        const sum = `${exactMoney(settle.cashIn, property)} in · ${exactMoney(settle.cashOut, property)} out`;
        return `<label class="check-field merge-row"><input type="checkbox" data-merge-pick="${escapeHtml(section.name)}"${picked.has(section.name) ? ' checked' : ''}><span>${escapeHtml(section.name)}<em>${escapeHtml(sum)}${section.closedOn ? ` · closed ${escapeHtml(section.closedOn)}` : ''}</em></span></label>`;
      }).join('') || '<p class="config-muted">Nothing closed here yet.</p>';
      renderMergeTarget();
    }
    function renderMergeTarget() {
      const target = document.querySelector('#merge-target');
      const chosen = mergeCandidates().filter(section => mergeState.picked.has(section.name));
      const was = target.value;
      target.innerHTML = chosen.map(section => `<option value="${escapeHtml(section.name)}">${escapeHtml(section.name)}</option>`).join('')
        || '<option value="">Pick two or more first</option>';
      if (chosen.some(section => section.name === was)) target.value = was;
      target.disabled = chosen.length < 2;
    }
    // ---- Shared costs -------------------------------------------------------------------------
    // An expense can be marked as shared: who paid it and the friend's part of it (see shared-ledger.js). The entry stays
    // an ordinary entry in its month; the marker alone says whether anything is still open. A settlement is one payment
    // that clears any number of open items, and it lives in the year it is dated in.
    const SHARED_SEP = '::';
    const sharedKeyOf = (property, name) => `${property}${SHARED_SEP}${name}`;
    const sharedParse = key => { const at = key.indexOf(SHARED_SEP); return { property: key.slice(0, at), name: key.slice(at + SHARED_SEP.length) }; };
    const sharedRows = () => transactions.filter(item => item.sid && item.shared && !item.parentId && !item.eventId);
    const newSharedKey = prefix => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    // A shared item joins the open series of the same person and currency, or starts a new one. A new series takes the
    // next colour of the list for its month: the first series that starts in a month is colour 1, the next colour 2.
    function assignSeries(item, name) {
      const others = sharedRows().filter(row => row.sid !== item.sid && row.property === item.property && row.shared.with === name);
      const joinable = SharedLedger.joinSeries(
        others.map(row => ({ id: row.sid, amount: store.fullAmount(row), paidBy: row.shared.by, hisPct: row.shared.his, date: row.date, series: row.series })),
        store.settleList().filter(settle => settle.property === item.property && settle.with === name)
      );
      if (joinable) { item.series = { id: joinable.id, colour: joinable.colour }; return; }
      // The date each series starts on, so a series is counted in the month it began.
      const starts = new Map();
      sharedRows().forEach(row => {
        if (!row.series?.id || row.sid === item.sid) return;
        const date = String(row.date || '');
        if (!starts.has(row.series.id) || date < starts.get(row.series.id)) starts.set(row.series.id, date);
      });
      const month = String(item.date || '').slice(0, 7);
      const started = [...starts.values()].filter(date => date.slice(0, 7) === month).length;
      item.series = { id: newSharedKey('se'), colour: SharedLedger.colourAt(started) };
    }
    const sharedState = { mark: null, key: null };
    // Exact amount, no rounding: up to 2 decimals, shown only when there are any (5.5 stays 5.5, 105 stays 105).
    const exactMoney = (minor, property) => new Intl.NumberFormat(localeOf(property), { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(Math.abs(Number(minor || 0)) / 100);
    const sharedMoney = (minor, property) => exactMoney(minor, property);
    // A shared entry that settlements paid on is being deleted, un-shared or moved to someone else. What was paid on it is real
    // cash, so it is kept as buffer for that person (+ they paid me ahead, − I paid them ahead) by one adjustment settlement.
    // Open items are then covered from the buffer by the usual rules. Returns the amount released (minor units).
    function releasePayments(item, bag = null) {
      if (!item?.sid || !item.shared) return 0;
      const applied = store.realSettleList().reduce((sum, settle) => sum + (settle.items || []).filter(row => row.to === item.sid).reduce((inner, row) => inner + Math.abs(Number(row.a) || 0), 0), 0);
      if (!applied) return 0;
      const now = new Date();
      const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const sign = item.shared.by === 'friend' ? -1 : 1;
      const adjustId = newSharedKey('st');
      bag?.push(adjustId);
      trackSave(store.saveSettle({
        id: adjustId, date, property: item.property, with: item.shared.with, items: [], cash: 0, forgiven: 0, treatment: 'none',
        credit: sign * applied, note: `“${item.description}” was removed or changed; ${exactMoney(applied, item.property)} paid on it is kept as buffer`
      }));
      return applied;
    }
    const sharedSettlesOf = sid => store.settleList().filter(settle => settle.items.some(item => item.to === sid));
    // Everyone with a shared entry or a settlement, one line per person and currency.
    function sharedPeople() {
      const keys = new Set([
        ...sharedRows().map(item => sharedKeyOf(item.property, item.shared.with)),
        ...store.settleList().map(settle => sharedKeyOf(settle.property, settle.with))
      ]);
      return [...keys].sort().map(key => ({ key, ...sharedParse(key) }));
    }
    // One person's shared entries and settlements in one currency, in the shape shared-ledger.js reads.
    function sharedBundle(property, name) {
      const entries = sharedRows().filter(item => item.property === property && item.shared.with === name).map(item => ({
        id: item.sid, amount: store.fullAmount(item), paidBy: item.shared.by, hisPct: item.shared.his, shared: true,
        date: item.date, description: item.description, series: item.series, item, property: item.property, with: item.shared.with
      }));
      const settles = store.settleList().filter(settle => settle.property === property && settle.with === name);
      return { entries, settles, pending: SharedLedger.pending(entries, settles) };
    }
    // What a shared expense still has open, read for the marker and the row menu.
    function sharedStatusText(item) {
      const state = store.sharedOwed(item);
      if (!state) return '';
      return state.settled ? 'settled: nothing open' : `open: ${sharedMoney(state.owed, item.property)}`;
    }
    // The row menu's share item for an expense. Only an expense can be shared: money in is never a share of anything.
    function sharedAction(id) {
      const item = transactions.find(row => row.id === id);
      if (!item || item.type !== 'expense') return [];
      return [item.shared
        ? { icon: 'users', label: `Shared with ${item.shared.with}…`, hint: sharedStatusText(item), run: () => openSharedMark(item) }
        : { icon: 'users', label: 'Mark as shared…', hint: 'split with someone; settle it later', run: () => openSharedMark(item) }];
    }

    // ---- Special cards: link any entry to a card, and the card lists everything linked to it, across months and years ----
    function cardLinkAction(id) {
      const item = transactions.find(row => row.id === id);
      if (!item || item.eventId || item.parentId || !Object.keys(store.events).length) return [];
      const current = item.card ? store.events[item.card]?.name : '';
      return [{ icon: 'link', label: current ? `Linked to “${current}”…` : 'Link to a special card…', hint: current ? 'change or remove the link' : 'a loan, a chit, an RD…', run: () => openCardLinkDialog(item) }];
    }
    function openCardLinkDialog(item) {
      let dialog = document.querySelector('#card-link-dialog');
      if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'card-link-dialog';
        dialog.className = 'modal month-dialog card-link-dialog';
        document.body.append(dialog);
      }
      const cards = Object.entries(store.events).map(([id, event]) => ({ id, name: event.name, year: event.year }))
        .sort((a, b) => b.year - a.year || a.name.localeCompare(b.name));
      dialog.innerHTML = `<form method="dialog" novalidate>
        <div class="modal-header"><div><p>Link to a special card</p><h2>${escapeHtml(item.description)}</h2></div><button type="button" class="icon-button" data-close-dialog aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button></div>
        <div class="card-link-list">
          <label><input type="radio" name="card" value=""${item.card ? '' : ' checked'}> <span>No card</span></label>
          ${cards.map(card => `<label><input type="radio" name="card" value="${escapeHtml(card.id)}"${item.card === card.id ? ' checked' : ''}> <span>${escapeHtml(card.name)}</span><small>${card.year}</small></label>`).join('')}
        </div>
        <div class="modal-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="primary-button">Save link</button></div>
      </form>`;
      dialog.querySelectorAll('[data-close-dialog]').forEach(button => button.addEventListener('click', () => dialog.close()));
      dialog.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        setCardLink(item.id, dialog.querySelector('[name="card"]:checked')?.value || '');
        dialog.close();
      });
      dialog.showModal();
    }
    function setCardLink(id, cardId) {
      const item = transactions.find(row => row.id === id);
      if (!item) return;
      if (cardId) item.card = cardId; else delete item.card;
      saveTransactions();
      renderLedger();
      showToast(cardId ? `Linked to “${store.events[cardId]?.name}”.` : 'Link removed.');
    }
    // What a card shows under itself: every linked entry, grouped by year and month, with the totals per currency.
    function cardLinksHtml(event) {
      const linked = store.cardLinked(event.id);
      if (!linked.length) return '';
      const sorted = linked.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.id.localeCompare(b.id));
      const totals = new Map();
      sorted.forEach(item => {
        const sum = totals.get(item.property) || { income: 0, expense: 0 };
        sum[item.type === 'income' ? 'income' : 'expense'] += store.entryTotal(item.id);
        totals.set(item.property, sum);
      });
      const totalText = [...totals.entries()].map(([property, sum]) => `${regions[property]?.code || property}${sum.expense ? ` −${formatMoney(sum.expense, property)}` : ''}${sum.income ? ` +${formatMoney(sum.income, property)}` : ''}`).join(' · ');
      const months = new Map();
      sorted.forEach(item => { const key = item.date.slice(0, 7); (months.get(key) || months.set(key, []).get(key)).push(item); });
      const body = [...months.entries()].map(([key, items]) => `<div class="card-link-month"><h4>${escapeHtml(monthLabel(new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1)))}</h4>${items.map(item => {
        const total = store.entryTotal(item.id);
        return `<div class="card-link-row"><button type="button" class="card-link-open" data-shared-jump="${escapeHtml(JSON.stringify(sharedJump(item)))}" title="Go to this entry in its month"><span class="card-link-day">${escapeHtml(item.date.slice(8))}</span><span class="card-link-what"><b>${escapeHtml(item.description)}</b><small>${escapeHtml(item.category)} · ${escapeHtml(regions[item.property]?.code || item.property)}</small></span><span class="card-link-amt ${item.type === 'income' ? 'income' : 'expense'}">${item.type === 'income' ? '+' : '−'}${formatMoney(total, item.property)}</span></button><button type="button" class="card-link-unlink" data-card-unlink="${escapeHtml(item.id)}" title="Remove this link" aria-label="Remove link"><i class="ti ti-x" aria-hidden="true"></i></button></div>`;
      }).join('')}</div>`).join('');
      return hubFold(`card:${event.id}:links`, 'card-links', `${chevron}<span><i class="ti ti-link" aria-hidden="true"></i> Linked transactions</span><small>${sorted.length} · ${escapeHtml(totalText)}</small>`, `<div class="card-links-body">${body}</div>`);
    }

    // ---- Groups: name a set of entries, subsections and sections from any month or year, and see them together ----------
    // Right-click anything → "Add to group…" opens a small bar that stays on the page: click rows to put them in (or take them
    // out), switch months freely, then type a new name or pick an existing group and press Add. A small coloured mark on each
    // row says which groups it is in; clicking the mark opens the group. The top-bar button lists every group.
    const GROUP_COLOURS = ['#e0a526', '#3aa6a0', '#6c8cff', '#d8627a', '#8ccf5c', '#b07be0', '#ff8a4c'];
    const groupColour = id => store.groups[id]?.color || GROUP_COLOURS[0];
    function groupMarksHtml(ids) {
      const known = [...new Set(ids)].filter(id => store.groups[id]);
      if (!known.length) return '';
      const mark = id => `<span class="group-mark" role="button" tabindex="0" data-group-open="${escapeHtml(id)}" style="--g:${escapeHtml(groupColour(id))}" title="Group “${escapeHtml(store.groups[id].name)}”: click to see everything in it" aria-label="Group ${escapeHtml(store.groups[id].name)}"><i class="ti ti-stack-2" aria-hidden="true"></i></span>`;
      return known.slice(0, 2).map(mark).join('') + (known.length > 2 ? `<span class="group-more" title="${escapeHtml(known.slice(2).map(id => store.groups[id].name).join(', '))}">+${known.length - 2}</span>` : '');
    }
    const grouping = { active: false, staged: new Map(), tray: null, preset: '' };
    const stageKey = item => (item.kind === 'entry' ? `e|${item.id}` : item.kind === 'note' ? `n|${item.id}` : item.kind === 'subsection' ? `s|${item.mKey}|${item.property}|${item.type}|${item.section || ''}|${item.category}` : `t|${item.mKey}|${item.property}|${item.type}|${item.section}`);
    function stageable(target) {
      if (!target || isViewer || target.mKey?.startsWith('ev:')) return null;
      if (target.kind === 'entry') return { kind: 'entry', id: target.id, mKey: target.mKey, property: target.property, label: target.label };
      if (target.kind === 'note') return { kind: 'note', id: target.id, mKey: target.mKey, property: target.property, label: target.label };
      if (target.kind === 'subsection') return { kind: 'subsection', mKey: target.mKey, property: target.property, type: target.type, section: target.section, category: target.category, label: target.label };
      if (target.kind === 'section' && target.section) return { kind: 'section', mKey: target.mKey, property: target.property, type: target.type, section: target.section, label: target.label };
      return null;
    }
    function paintStaged() {
      document.querySelectorAll('#ledger .is-staged').forEach(el => el.classList.remove('is-staged'));
      if (!grouping.active) return;
      grouping.staged.forEach(item => {
        const block = document.querySelector(`.month-block[data-month-key="${CSS.escape(item.mKey)}"]`);
        if (!block) return;
        let el = null;
        if (item.kind === 'entry') el = block.querySelector(`[data-toggle-entry][data-entry-id="${CSS.escape(item.id)}"]`)?.closest('.ledger-entry-cell');
        else if (item.kind === 'note') el = block.querySelector(`[data-note-id="${CSS.escape(item.id)}"]`);
        else {
          const panel = block.querySelector(`.ledger-panel[data-property="${CSS.escape(item.property)}"]`);
          if (item.kind === 'subsection') el = [...(panel?.querySelectorAll('.ledger-cat') || [])].find(cat => catName(cat) === item.category && (cat.dataset.section || '') === (item.section || ''));
          else el = [...(panel?.querySelectorAll('.ledger-type-section') || [])].find(sec => sec.dataset.section === item.section);
        }
        el?.classList.add('is-staged');
      });
    }
    function drawTray() {
      const tray = grouping.tray;
      if (!tray) return;
      const count = grouping.staged.size;
      tray.querySelector('.gt-count').textContent = count === 1 ? '1 selected' : `${count} selected`;
      tray.querySelector('[data-gt-add]').disabled = !count;
    }
    function startGrouping(target, preset = '') {
      if (isViewer) return viewOnly();
      if (!grouping.tray) {
        const tray = document.createElement('div');
        tray.id = 'group-tray';
        tray.className = 'group-tray';
        tray.setAttribute('role', 'region');
        tray.setAttribute('aria-label', 'Add to a group');
        tray.innerHTML = `<i class="ti ti-stack-2" aria-hidden="true"></i><div class="gt-main"><div class="gt-row"><input type="text" class="gt-name" list="group-tray-names" maxlength="40" placeholder="New group name, or choose one" aria-label="Group name" autocomplete="off"><datalist id="group-tray-names"></datalist><span class="gt-count" aria-live="polite"></span></div><small>Click entries, subsections or sections to put them in or take them out. Move between months as you like.</small></div><button type="button" class="primary-button" data-gt-add>Add</button><button type="button" class="quiet-button" data-gt-cancel>Cancel</button>`;
        document.body.append(tray);
        grouping.tray = tray;
      }
      grouping.active = true;
      grouping.staged = new Map();
      grouping.tray.hidden = false;
      grouping.tray.querySelector('#group-tray-names').innerHTML = store.groupList().map(group => `<option value="${escapeHtml(group.name)}"></option>`).join('');
      grouping.tray.querySelector('.gt-name').value = preset;
      const first = stageable(target);
      if (first) grouping.staged.set(stageKey(first), first);
      drawTray();
      paintStaged();
      closeRowMenu?.();
      showToast(first ? 'Click more rows to add them, then name the group and press Add.' : 'Click rows to add them, then name the group and press Add.');
    }
    function stopGrouping() {
      grouping.active = false;
      grouping.staged = new Map();
      if (grouping.tray) grouping.tray.hidden = true;
      paintStaged();
    }
    function toggleStaged(item) {
      const key = stageKey(item);
      if (grouping.staged.has(key)) grouping.staged.delete(key); else grouping.staged.set(key, item);
      drawTray();
      paintStaged();
    }
    // Puts everything chosen into the group (an existing one with that name, else a new one).
    function addStagedToGroup() {
      const typed = grouping.tray.querySelector('.gt-name').value.trim().replace(/\s+/g, ' ');
      if (!grouping.staged.size) return showToast('Click something to add first.');
      if (!typed) return grouping.tray.querySelector('.gt-name').focus();
      const found = store.groupList().find(group => group.name.toLowerCase() === typed.toLowerCase());
      let id = found?.id;
      if (!id) {
        id = newSharedKey('gr');
        trackSave(store.saveGroup(id, { name: typed, color: GROUP_COLOURS[store.groupList().length % GROUP_COLOURS.length] }));
      }
      const touched = new Map();
      let count = 0;
      grouping.staged.forEach(item => {
        if (item.kind === 'entry' || item.kind === 'note') {
          const row = transactions.find(entry => entry.id === item.id);
          if (!row) return;
          row.groups = [...new Set([...(row.groups || []), id])];
          count += 1;
          return;
        }
        const scope = panelScope(item.mKey, item.property);
        const own = scope.own();
        const section = own.find(entry => entry.type === item.type && (item.kind === 'section' ? entry.name === item.section : item.section ? entry.name === item.section : entry.subsections.includes(item.category)));
        if (!section) return;
        if (item.kind === 'section') section.groups = [...new Set([...(section.groups || []), id])];
        else { const key = ExpenseStore.safeKey(item.category); (section.subGroups ||= {})[key] = [...new Set([...(section.subGroups[key] || []), id])]; }
        touched.set(`${item.mKey}|${item.property}`, scope);
        count += 1;
      });
      touched.forEach(scope => scope.save());
      saveTransactions();
      const name = typed;
      stopGrouping();
      renderLedger();
      showToast(`Added ${count} ${count === 1 ? 'thing' : 'things'} to “${name}”.`);
    }
    function groupItems(target) {
      if (isViewer || target.mKey?.startsWith('ev:')) return [];
      const item = stageable(target);
      // An unnamed Income or Expenses block has no section to put in a group, but the bar can still start from it.
      if (!item) return target.kind === 'section' && !grouping.active ? [{ icon: 'stack-2', label: 'Add to group…', hint: 'then click the rows to gather', run: () => startGrouping(null) }] : [];
      if (grouping.active) {
        const on = grouping.staged.has(stageKey(item));
        return [{ icon: on ? 'minus' : 'plus', label: on ? 'Take out of the group selection' : 'Add to the group selection', hint: `${grouping.staged.size} selected`, run: () => toggleStaged(item) }];
      }
      return [{ icon: 'stack-2', label: 'Add to group…', hint: 'gather things from any month into a named group', run: () => startGrouping(target) }];
    }

    // What is in a group: the entries (and the entries of its sections and subsections), by month, with totals.
    const groupPageState = { id: null };
    const groupsPage = () => document.querySelector('#groups-page');
    const groupsPageOpen = () => Boolean(groupsPage() && !groupsPage().hidden);
    function groupEntriesOf(at) {
      return transactions.filter(item => !item.parentId && !item.eventId && item.property === at.property && item.date.startsWith(keyOf(at.year, at.monthIndex)) && item.type === at.type
        && item.section === at.section && (at.category === undefined || item.category === at.category));
    }
    async function openGroupsPage(id = null, { push = true } = {}) {
      try { await store.ensureAllYears(); } catch (error) { return showToast('Could not load every year yet. Try again.'); }
      if (moneyPageOpen()) closeMoneyPage({ fromHistory: true });
      if (peoplePageOpen()) closePeoplePage({ fromHistory: true });
      groupsPage().hidden = false;
      document.querySelector('#ledger').hidden = true;
      groupPageState.id = id && store.groups[id] ? id : null;
      renderGroupsPage();
      markTopBar();
      window.scrollTo(0, 0);
      if (push && !/^#groups/.test(location.hash)) history.pushState(null, '', '#groups');
    }
    function closeGroupsPage({ fromHistory = false, clearRoute = false } = {}) {
      if (!groupsPageOpen()) return;
      groupsPage().hidden = true;
      document.querySelector('#ledger').hidden = false;
      markTopBar();
      if (clearRoute && /^#groups/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
      else if (!fromHistory && /^#groups/.test(location.hash)) history.back();
    }
    function renderGroupsPage() {
      if (!groupsPageOpen()) return;
      if (groupPageState.id && !store.groups[groupPageState.id]) groupPageState.id = null;
      document.querySelector('#groups-content').innerHTML = groupPageState.id
        ? groupViewHtml(groupPageState.id)
        : groupIndexHtml();
    }
    window.addEventListener('popstate', () => {
      const wanted = /^#groups(?:\/|$)/.test(location.hash);
      if (wanted && !groupsPageOpen()) openGroupsPage(null, { push: false });
      else if (!wanted && groupsPageOpen()) closeGroupsPage({ fromHistory: true });
    });
    function groupIndexHtml() {
      const rows = store.groupList().map(group => {
        const members = store.groupMembers(group.id);
        const count = members.entries.length + members.notes.length + members.sections.length + members.subsections.length;
        return `<button type="button" class="group-row" data-group-view="${escapeHtml(group.id)}" style="--g:${escapeHtml(group.color || GROUP_COLOURS[0])}"><span class="group-mark"><i class="ti ti-stack-2" aria-hidden="true"></i></span><b>${escapeHtml(group.name)}</b><small>${count} ${count === 1 ? 'thing' : 'things'}</small></button>`;
      }).join('') || '<p class="ledger-none">No groups yet. Right-click an entry, subsection or section and choose “Add to group…”, or make an empty one here.</p>';
      return `<div class="group-list">${rows}</div>${isViewer ? '' : '<form class="group-new" data-group-new-form><input name="newgroup" maxlength="40" placeholder="New group name" autocomplete="off" aria-label="New group name"><button type="submit" class="quiet-button" data-group-create>Create group</button></form>'}`;
    }
    function groupViewHtml(id) {
      const group = store.groups[id];
      if (!group) return groupIndexHtml();
      const members = store.groupMembers(id);
      // Every entry counted once, whichever way it got into the group.
      const seen = new Map();
      members.entries.forEach(item => seen.set(item.id, item));
      [...members.sections, ...members.subsections].forEach(at => groupEntriesOf(at).forEach(item => seen.set(item.id, item)));
      // A note counts on its own only when its entry is not already counted.
      const notesAlone = members.notes.filter(note => !seen.has(note.parentId));
      const typeOf = note => transactions.find(row => row.id === note.parentId)?.type || 'expense';
      const totals = new Map();
      notesAlone.forEach(note => {
        const sum = totals.get(note.property) || { in: 0, out: 0 };
        if (typeOf(note) === 'income' || (typeOf(note) === 'net' && Number(note.amount) > 0)) sum.in += Math.abs(Number(note.amount)); else sum.out += Math.abs(Number(note.amount));
        totals.set(note.property, sum);
      });
      seen.forEach(item => {
        const sum = totals.get(item.property) || { in: 0, out: 0 };
        const amount = store.entryTotal(item.id);
        if (item.type === 'income' || (item.type === 'net' && amount > 0)) sum.in += Math.abs(amount); else sum.out += Math.abs(amount);
        totals.set(item.property, sum);
      });
      const totalText = [...totals.entries()].map(([property, sum]) => `${regions[property]?.code || property}${sum.out ? ` −${formatMoney(sum.out, property)}` : ''}${sum.in ? ` +${formatMoney(sum.in, property)}` : ''}`).join(' · ');
      const rows = [];
      members.entries.forEach(item => rows.push({ when: item.date, html: groupRow({ jump: sharedJump(item), day: item.date.slice(8), what: item.description, hint: `${item.category} · ${regions[item.property]?.code || item.property}`, amount: store.entryTotal(item.id), property: item.property, type: item.type, remove: { kind: 'entry', id: item.id } }) }));
      members.notes.forEach(note => {
        const parent = transactions.find(row => row.id === note.parentId);
        if (!parent) return;
        rows.push({ when: note.date, html: groupRow({ jump: { ...sharedJump(parent), noteId: note.id }, day: note.date.slice(8), what: note.description, hint: `note on “${parent.description}” · ${parent.category} · ${regions[parent.property]?.code || parent.property}`, amount: Number(note.amount), property: parent.property, type: parent.type, signed: parent.type !== 'income' && parent.type !== 'net' ? false : true, remove: { kind: 'note', id: note.id } }) });
      });
      const place = at => ({ year: at.year, mKey: keyOf(at.year, at.monthIndex), property: at.property, type: at.type, entryId: null, noteId: null, category: at.category || '' });
      const sum = at => groupEntriesOf(at).reduce((total, item) => total + (item.type === 'income' ? 1 : item.type === 'net' ? Math.sign(store.entryTotal(item.id)) || 1 : -1) * Math.abs(store.entryTotal(item.id)), 0);
      members.sections.forEach(at => rows.push({ when: `${keyOf(at.year, at.monthIndex)}-00`, html: groupRow({ jump: place(at), day: '▤', what: at.section, hint: `section · ${groupEntriesOf(at).length} entries · ${regions[at.property]?.code || at.property}`, amount: sum(at), property: at.property, type: 'net', signed: true, remove: { kind: 'section', ...at } }) }));
      members.subsections.forEach(at => rows.push({ when: `${keyOf(at.year, at.monthIndex)}-00`, html: groupRow({ jump: place(at), day: '▤', what: `${at.section} › ${at.category}`, hint: `subsection · ${groupEntriesOf(at).length} entries · ${regions[at.property]?.code || at.property}`, amount: sum(at), property: at.property, type: 'net', signed: true, remove: { kind: 'subsection', ...at } }) }));
      rows.sort((a, b) => String(b.when).localeCompare(String(a.when)));
      const months = new Map();
      rows.forEach(row => { const key = String(row.when).slice(0, 7); (months.get(key) || months.set(key, []).get(key)).push(row.html); });
      const body = [...months.entries()].map(([key, list]) => `<div class="card-link-month"><h4>${escapeHtml(monthLabel(new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1)))}</h4>${list.join('')}</div>`).join('') || '<p class="ledger-none">Nothing in this group yet. Press “Add more” and click rows in the ledger.</p>';
      const swatches = GROUP_COLOURS.map(colour => `<button type="button" class="group-swatch${colour === groupColour(id) ? ' is-on' : ''}" data-group-colour="${colour}" style="--g:${colour}" aria-label="Colour ${colour}"></button>`).join('');
      return `<section class="group-view"><header class="group-view-head"><button type="button" class="quiet-button group-back" data-group-index><i class="ti ti-arrow-left" aria-hidden="true"></i> All groups</button><div class="group-view-title"><h2><span class="group-mark" style="--g:${escapeHtml(groupColour(id))}"><i class="ti ti-stack-2" aria-hidden="true"></i></span>${escapeHtml(group.name)}</h2><p>${seen.size} ${seen.size === 1 ? 'entry' : 'entries'}${totalText ? ` · ${escapeHtml(totalText)}` : ''}</p></div></header>${isViewer ? '' : `<div class="group-tools">${swatches}<span></span><button type="button" class="quiet-button" data-group-more>Add more</button><button type="button" class="icon-button" data-group-rename aria-label="Rename group" title="Rename"><i class="ti ti-pencil" aria-hidden="true"></i></button><button type="button" class="icon-button" data-group-delete aria-label="Delete group" title="Delete group (nothing in it is deleted)"><i class="ti ti-trash" aria-hidden="true"></i></button></div>`}<div class="group-body">${body}</div></section>`;
    }
    function groupRow({ jump, day, what, hint, amount, property, type, signed = false, remove }) {
      const negative = signed ? amount < 0 : type !== 'income' && !(type === 'net' && amount > 0);
      return `<div class="card-link-row"><button type="button" class="card-link-open" data-group-jump="${escapeHtml(JSON.stringify(jump))}" title="Go to it in its month"><span class="card-link-day">${escapeHtml(day)}</span><span class="card-link-what"><b>${escapeHtml(what)}</b><small>${escapeHtml(hint)}</small></span><span class="card-link-amt ${negative ? 'expense' : 'income'}">${negative ? '−' : '+'}${formatMoney(Math.abs(amount), property)}</span></button><button type="button" class="card-link-unlink" data-group-remove="${escapeHtml(JSON.stringify(remove))}" title="Take it out of this group" aria-label="Take out of group"><i class="ti ti-x" aria-hidden="true"></i></button></div>`;
    }
    // One listener for all of it, in the capture phase so it comes before the ledger's own click handling: a mark opens its
    // group; while the bar is open a click on a row puts it in or takes it out instead of opening it.
    document.addEventListener('click', event => {
      const mark = event.target.closest('[data-group-open]');
      if (mark) { event.preventDefault(); event.stopPropagation(); return openGroupsPage(mark.dataset.groupOpen); }
      if (event.target.closest('#groups-button')) return groupsPageOpen() ? closeGroupsPage() : openGroupsPage();
      const groupsPanel = event.target.closest('#groups-page');
      if (groupsPanel) {
        const open = event.target.closest('[data-group-view]');
        if (open) { groupPageState.id = open.dataset.groupView; return renderGroupsPage(); }
        if (event.target.closest('[data-group-index]')) { groupPageState.id = null; return renderGroupsPage(); }
        const jump = event.target.closest('[data-group-jump]');
        if (jump) { closeGroupsPage({ fromHistory: true, clearRoute: true }); return openSearchResult(JSON.parse(jump.dataset.groupJump)); }
        const gid = groupPageState.id;
        if (event.target.closest('[data-group-more]')) { closeGroupsPage({ fromHistory: true, clearRoute: true }); return startGrouping(null, store.groupName(gid)); }
        if (event.target.closest('[data-group-rename]')) {
          const name = window.prompt('Group name', store.groupName(gid));
          if (name && name.trim()) { trackSave(store.saveGroup(gid, { name: name.trim().replace(/\s+/g, ' ').slice(0, 40) })); renderLedger(); renderGroupsPage(); }
          return;
        }
        if (event.target.closest('[data-group-delete]')) {
          if (!window.confirm(`Delete the group “${store.groupName(gid)}”? Nothing in it is deleted; only the grouping goes.`)) return;
          trackSave(store.deleteGroup(gid));
          renderLedger();
          groupPageState.id = null;
          return renderGroupsPage();
        }
        const colour = event.target.closest('[data-group-colour]');
        if (colour) { trackSave(store.saveGroup(gid, { color: colour.dataset.groupColour })); renderLedger(); return renderGroupsPage(); }
        const take = event.target.closest('[data-group-remove]');
        if (take) {
          const ref = JSON.parse(take.dataset.groupRemove);
          if (ref.kind === 'entry' || ref.kind === 'note') {
            const row = transactions.find(entry => entry.id === ref.id);
            if (row) { row.groups = (row.groups || []).filter(group => group !== gid); if (!row.groups.length) delete row.groups; saveTransactions(); }
          } else {
            const scope = panelScope(keyOf(ref.year, ref.monthIndex), ref.property);
            const section = scope.own().find(entry => entry.type === ref.type && entry.name === ref.section);
            if (section && ref.kind === 'section') { section.groups = (section.groups || []).filter(group => group !== gid); if (!section.groups.length) delete section.groups; }
            if (section && ref.kind === 'subsection') {
              const key = ExpenseStore.safeKey(ref.category);
              section.subGroups[key] = (section.subGroups[key] || []).filter(group => group !== gid);
              if (!section.subGroups[key].length) delete section.subGroups[key];
              if (!Object.keys(section.subGroups).length) delete section.subGroups;
            }
            scope.save();
          }
          renderLedger();
          return renderGroupsPage();
        }
      }
      if (event.target.closest('#people-button')) return openPeopleDialog();
      if (event.target.closest('#money-button')) return moneyPageOpen() ? closeMoneyPage() : openMoneyPage(mpState.kind);
      if (event.target.closest('#month-button')) { if (moneyPageOpen()) closeMoneyPage(); if (peoplePageOpen()) closePeoplePage(); if (groupsPageOpen()) closeGroupsPage({ fromHistory: true, clearRoute: true }); return; }
      if (event.target.closest('[data-gt-cancel]')) return stopGrouping();
      if (event.target.closest('[data-gt-add]')) return addStagedToGroup();
      if (!grouping.active || !event.target.closest('#ledger') || event.target.closest('form, input, a')) return;
      const item = stageable(menuTargetFor(event.target));
      if (!item) return;
      event.preventDefault();
      event.stopPropagation();
      toggleStaged(item);
    }, true);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && grouping.active) { event.preventDefault(); stopGrouping(); }
      if ((event.key === 'Enter' || event.key === ' ') && event.target.matches?.('[data-group-open]')) { event.preventDefault(); openGroupsPage(event.target.dataset.groupOpen); }
      if (event.key === 'Enter' && event.target.matches?.('#group-tray .gt-name')) { event.preventDefault(); addStagedToGroup(); }
    });
    document.addEventListener('submit', event => {
      const form = event.target.closest('[data-group-new-form]');
      if (!form) return;
      event.preventDefault();
      const input = form.elements.newgroup;
      const name = input.value.trim().replace(/\s+/g, ' ');
      if (!name) return input.focus();
      if (store.groupList().some(group => group.name.toLowerCase() === name.toLowerCase())) return showToast('That group already exists.');
      const created = newSharedKey('gr');
      trackSave(store.saveGroup(created, { name: name.slice(0, 40), color: GROUP_COLOURS[store.groupList().length % GROUP_COLOURS.length] }));
      groupPageState.id = created;
      renderGroupsPage();
      renderLedger();
    }, true);

    // ---- The day pop-up: a day's settlements (top, 80%) and its hashtags (bottom, 20%) ----------------------
    // The day number is an orb in the ledger; clicking it opens this, for that one entry.
    const dayState = { id: null };
    function openDayPopup(id) {
      if (!transactions.find(row => row.id === id)) return showToast('Could not find that day. Refresh and try again.');
      dayState.id = id;
      renderDayPopup();
      document.querySelector('#day-dialog').showModal();
    }
    // A section of the day pop-up, drawn like a section of the month card: a header with its total, then its rows.
    function daySection(title, total, tone, body) {
      return `<section class="day-sec"><header class="day-sec-head"><strong>${title}</strong>${total ? `<span class="${tone}">${total}</span>` : ''}</header>${body}</section>`;
    }
    // One shared entry of the series: the day, what, who paid, my share (the figure) and the full sum, and its state.
    function dayItemRow(row, money) {
      const owed = store.sharedOwed(row);
      const open = owed && !owed.settled;
      const who = row.shared.by === 'friend' ? `${row.shared.with} paid` : 'I paid';
      const share = SharedLedger.split({ amount: store.fullAmount(row), paidBy: row.shared.by, hisPct: row.shared.his }).myShare;
      const state = open
        ? `<span class="day-state ${row.shared.by === 'friend' ? 'expense' : 'income'}">open ${money(owed.owed)}</span>`
        : '<span class="day-state is-settled">settled</span>';
      return `<div class="day-row"><span class="day-when">${escapeHtml(row.date.slice(8))}</span><span class="day-what"><span class="ledger-entry-desc">${escapeHtml(row.description)}</span><small>${escapeHtml(who)} · ${row.shared.his}% his</small></span><span class="day-amt has-formula" data-formula="${escapeHtml(`Actual amount ${money(Math.abs(Number(row.amount)))}`)}">${money(share)}</span>${state}</div>`;
    }
    function renderDayPopup() {
      const item = transactions.find(row => row.id === dayState.id);
      if (!item) return document.querySelector('#day-dialog').close();
      const money = minor => exactMoney(minor, item.property);
      document.querySelector('#day-when').textContent = `${item.date} · ${regions[item.property]?.code || item.property}`;
      document.querySelector('#day-title').textContent = item.description;
      const summary = document.querySelector('#day-summary');
      const list = document.querySelector('#day-series');
      list.innerHTML = '';
      if (item.sid && item.shared) {
        const items = sharedRows().filter(row => (item.series?.id ? row.series?.id === item.series.id : row === item))
          .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        const name = escapeHtml(item.shared.with);
        const owed = store.sharedOwed(item);
        const openHere = Boolean(owed && !owed.settled);
        const theyOwe = item.shared.by !== 'friend';
        const settleBody = openHere
          ? `<p class="day-sec-note">${theyOwe ? `${name} owes you` : `You owe ${name}`} on this entry.</p>${isViewer ? '' : `<div class="day-sec-foot"><button type="button" class="primary-button day-settle" data-day-settle-item="${escapeHtml(item.id)}">${theyOwe ? 'Settle this (he paid me)' : 'Settle my share'}</button></div>`}`
          : '<p class="day-sec-note">Settled: nothing is open on this entry.</p>';
        const tone = !openHere ? 'is-settled' : theyOwe ? 'income' : 'expense';
        summary.innerHTML = daySection('Settlement', openHere ? money(owed.owed) : 'Settled', tone, settleBody)
          + daySection(`Shared with ${name}`, `${items.length} ${items.length === 1 ? 'entry' : 'entries'}`, '', items.map(row => dayItemRow(row, money)).join(''));
      } else {
        const income = item.type === 'income';
        const body = `<div class="day-row"><span class="day-when">${escapeHtml(item.date.slice(8))}</span><span class="day-what"><span class="ledger-entry-desc">${escapeHtml(item.description)}</span>${item.place ? `<small>${escapeHtml(item.place)}</small>` : ''}</span><span class="day-amt">${money(item.amount)}</span></div>`
          + (item.type === 'expense' && !isViewer ? `<div class="day-sec-foot"><button type="button" class="quiet-button day-share" data-day-share="${escapeHtml(item.id)}" aria-label="Mark as shared" title="Mark as shared"><i class="ti ti-check" aria-hidden="true"></i></button></div>` : '');
        summary.innerHTML = daySection(income ? 'Income' : 'Expenses', money(item.amount), income ? 'income' : 'expense', body);
      }
      renderDayTags(item);
    }
    function renderDayTags(item) {
      const tags = LedgerSearch.rowTags({ tags: item.tags });
      const add = isViewer ? '' : '<form class="day-add" id="day-tag-form"><input name="tag" placeholder="add #hashtag" maxlength="30" autocomplete="off" aria-label="Add a hashtag"><button type="submit" class="quiet-button">Add</button></form>';
      const chips = tags.map(tag => `<span class="hashtag-chip">#${escapeHtml(tag)}${isViewer ? '' : ` <button type="button" class="day-tag-x" data-day-tag-remove="${escapeHtml(tag)}" aria-label="Remove #${escapeHtml(tag)}"><i class="ti ti-x" aria-hidden="true"></i></button>`}</span>`).join('');
      document.querySelector('#day-tags').innerHTML = `<div class="day-tags">${chips || '<span class="day-none">No hashtags yet.</span>'}</div>${add}`;
    }
    function setDayTags(item, tags) {
      if (tags.size) item.tags = [...tags]; else delete item.tags;
      saveTransactions();
      renderLedger();
      renderDayPopup();
    }
    function setupDayDialog() {
      const dialog = document.querySelector('#day-dialog');
      if (!dialog) return;
      dialog.addEventListener('submit', event => {
        if (event.target.id === 'day-tag-form') {
          event.preventDefault();
          const item = transactions.find(row => row.id === dayState.id);
          const input = event.target.elements.tag;
          const clean = String(input.value).trim().replace(/^#+/, '').toLocaleLowerCase();
          if (!item) return;
          if (!LedgerSearch.hashtags(`#${clean}`).includes(clean)) return showToast('A tag is letters, digits, _ and -, like gold or trip-2026.');
          setDayTags(item, new Set([...LedgerSearch.rowTags({ tags: item.tags }), clean]));
        }
      });
      dialog.addEventListener('click', event => {
        const settle = event.target.closest('[data-day-settle-item]');
        if (settle) return openSettleItem(settle.dataset.daySettleItem);
        const share = event.target.closest('[data-day-share]');
        if (share) {
          const item = transactions.find(row => row.id === share.dataset.dayShare);
          if (!item) return;
          dialog.close();
          return openSharedMark(item);
        }
        const remove = event.target.closest('[data-day-tag-remove]');
        if (!remove) return;
        const item = transactions.find(row => row.id === dayState.id);
        if (!item) return;
        const tags = new Set(LedgerSearch.rowTags({ tags: item.tags }));
        tags.delete(remove.dataset.dayTagRemove);
        setDayTags(item, tags);
      });
    }
    // The circle on a shared entry opens the shared expenses page at that entry: in its running box, or, when it is settled, in the
    // settled capsule's box (opened for you). No pop-up.
    async function openSharedEntry(sid) {
      try { await store.loadSharedReport(); } catch (error) { return showToast('Could not load the shared report yet. Try again.'); }
      const find = () => {
        let hit = null;
        store.sharedReports.forEach(node => { const entry = (node.entries || []).find(row => row.id === sid); if (entry) hit = { node, entry }; });
        return hit;
      };
      let found = find();
      if (!found) {
        // The report may not have caught up with an entry just shared: rebuild it once.
        try { await store.refreshSharedReport(); } catch (error) { /* Looked for again below. */ }
        found = find();
      }
      if (!found) return showToast('That shared entry is not in the report yet. Try again in a moment.');
      const key = sharedKeyOf(found.node.property, found.node.with);
      if (!found.entry.closedBy && !(found.entry.owed > 0) && !(found.entry.paid > 0)) return showToast('Nothing is open or paid on this entry yet.');
      ppState.focusSid = sid;
      ppState.notesOpen.delete(sid);
      if (found.entry.closedBy) ppState.cap = `${key}|${found.entry.closedBy}`;
      return openSharedPanel(key);
    }
    // ---- Shared series history popup -----------------------------------------------------------
    // Shows all transactions in a shared series (same person, same currency, linked by series.id)
    // with their settlement status. Clicking the settle status indicator opens this.
    const seriesHistoryState = { sid: null, seriesId: null };
    function openSeriesHistoryPopup(sid, entryId) {
      const item = transactions.find(row => row.id === entryId);
      if (!item || !item.sid) return showToast('Could not find that shared entry.');
      seriesHistoryState.sid = item.sid;
      seriesHistoryState.seriesId = item.series?.id || `loose-${item.sid}`;
      renderSeriesHistoryPopup();
      document.querySelector('#series-history-dialog').showModal();
    }
    // Takes a settlement back: what it paid becomes open again, and a repayment it used is free to be used another way.
    // (A transaction recorded with it, if any, is left where it is.)
    function undoSettlement(id) {
      if (isViewer) return viewOnly();
      if (!window.confirm('Undo this settlement? The items it paid become open again, and the repayment it used can be used another way. A transaction recorded with it stays in the ledger.')) return;
      trackSave(store.removeSettle(id));
      renderLedger();
      if (peoplePageOpen()) store.refreshSharedReport().then(() => renderSharedPanel(), () => showToast('Could not update the shared report yet.'));
      if (document.querySelector('#series-history-dialog')?.open) renderSeriesHistoryPopup();
      showToast('Settlement undone.');
    }
    document.addEventListener('click', event => {
      const undo = event.target.closest('[data-undo-settle]');
      if (undo) { event.preventDefault(); event.stopPropagation(); undoSettlement(undo.dataset.undoSettle); }
      const record = event.target.closest('[data-record-settle]');
      if (record) { event.preventDefault(); event.stopPropagation(); recordSettlementAsRepayment(record.dataset.recordSettle); }
    }, true);
    const goSeriesRow = row => {
      document.querySelector('#series-history-dialog').close();
      openSearchResult(JSON.parse(row.dataset.seriesJump));
    };
    document.addEventListener('click', event => {
      const jump = event.target.closest('[data-series-jump]');
      if (jump && !event.target.closest('button')) return goSeriesRow(jump);
      const one = event.target.closest('[data-series-settle]');
      const all = event.target.closest('[data-series-settle-all]');
      if (!one && !all) return;
      const dialog = document.querySelector('#series-history-dialog');
      if (one) { dialog.close(); return openSettleItem(one.dataset.seriesSettle); }
      const item = transactions.find(row => row.sid === seriesHistoryState.sid);
      dialog.close();
      if (item) openSharedPanel(sharedKeyOf(item.property, item.shared.with));
    });
    document.addEventListener('keydown', event => {
      const row = event.target.closest?.('[data-series-jump]');
      if (row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); goSeriesRow(row); }
    });
    function renderSeriesHistoryPopup() {
      const item = transactions.find(row => row.sid === seriesHistoryState.sid);
      if (!item) return document.querySelector('#series-history-dialog').close();
      const property = item.property;
      const money = minor => exactMoney(minor, property);
      const name = item.shared.with;
      const seriesId = seriesHistoryState.seriesId;
      // Get all entries in this series
      const seriesEntries = sharedRows()
        .filter(row => (row.series?.id || `loose-${row.sid}`) === seriesId)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      // Get all settlements for this person/currency
      const settles = store.settleList().filter(s => s.property === property && s.with === name);
      // Compute series status using SharedLedger
      const rowsForSeries = seriesEntries.map(row => ({
        id: row.sid, amount: store.fullAmount(row), paidBy: row.shared.by, hisPct: row.shared.his, property: row.property, with: row.shared.with,
        date: row.date, description: row.description, series: row.series
      }));
      const seriesStatus = SharedLedger.runSeries(rowsForSeries, settles);
      // Build history: source entries + settlement applications
      const history = [];
      seriesEntries.forEach(entry => {
        const status = seriesStatus.get(entry.sid) || { state: 'open', balance: 0 };
        const owed = store.sharedOwed(entry);
        const parts = SharedLedger.split({ amount: store.fullAmount(entry), paidBy: entry.shared.by, hisPct: entry.shared.his });
        const share = parts.myShare;
        const whole = store.fullAmount(entry);
        // The amount that is owed between us on this entry (his part if I paid, my part if he paid): what a settlement clears.
        const due = entry.shared.by === 'friend' ? parts.iOwe : parts.friendOwes;
        const theyOwe = entry.shared.by !== 'friend';
        history.push({
          date: entry.date,
          title: entry.description,
          detail: `${entry.shared.by === 'friend' ? 'paid by them' : 'paid by you'} · ${entry.shared.his}% his · total ${exactMoney(whole, property)}`,
          amount: due,
          noShare: due === 0,
          myShare: share,
          state: status.state,
          settled: owed?.settled || false,
          auto: Boolean(owed?.covered),
          kind: 'source',
          id: entry.sid,
          entryId: entry.id,
          jump: sharedJump(entry)
        });
      });
      // Add settlement applications
      settles.forEach(settle => {
        (settle.items || []).forEach(applied => {
          const seriesEntry = seriesEntries.find(e => e.sid === applied.to);
          if (seriesEntry) {
            history.push({
              date: settle.date,
              title: `Settlement with ${settle.with}`,
              detail: `${exactMoney(Number(applied.a) || 0, property)} applied${settle.note ? ` · ${settle.note}` : ''}`,
              amount: Math.abs(Number(applied.a) || 0),
              state: 'settlement',
              kind: 'settlement',
              id: settle.id,
              undoId: settle.virtual || isViewer ? null : settle.id,
              // The transaction that paid: a repayment entry (worked out from it) or the one recorded with the settlement.
              jump: (() => {
                const paidBy = transactions.find(row => (settle.virtual ? `rp-${row.id}` === settle.id : row.cleared?.id === settle.id));
                return paidBy ? sharedJump(paidBy) : null;
              })()
            });
          }
        });
      });
      // Sort by date
      history.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'source' ? 0 : 1) - (b.kind === 'source' ? 0 : 1));
      // Compute overall series balance (same for all entries in the series)
      const firstStatus = seriesEntries.length ? seriesStatus.get(seriesEntries[0].sid) : null;
      const balance = firstStatus ? firstStatus.balance : 0;
      const overallSettled = seriesEntries.every(e => {
        const status = seriesStatus.get(e.sid);
        return status && status.state === 'done';
      });
      // Render
      document.querySelector('#series-pop-when').textContent = `${regions[property]?.code || property} · ${name}`;
      document.querySelector('#series-pop-title').textContent = item.description;
      document.querySelector('#series-pop-net').innerHTML = overallSettled
        ? '<span class="series-pop-state is-settled">Settled</span>'
        : balance < 0
          ? `<span class="series-pop-state is-open">You owe ${money(-balance)}</span>`
          : `<span class="series-pop-state is-open">${name} owes you ${money(balance)}</span>`;
      const list = document.querySelector('#series-pop-list');
      list.innerHTML = history.map(h => {
        const stateClass = h.kind === 'settlement' ? 'is-settlement' : h.noShare ? 'is-none' : (h.settled ? 'is-settled' : (h.state === 'done' ? 'is-settled' : (h.state === 'merged' ? 'is-ongoing' : 'is-open')));
        const stateLabel = h.kind === 'settlement' ? 'Settlement' : h.noShare ? 'No share' : h.auto ? 'AutoSettled' : (h.settled || h.state === 'done' ? 'Settled' : (h.state === 'merged' ? 'Partially settled' : 'Open'));
        return `<div class="series-pop-row${h.kind === 'settlement' ? ' series-pop-settlement' : ''}${h.jump ? ' is-jump' : ''}"${h.jump ? ` data-series-jump="${escapeHtml(JSON.stringify(h.jump))}" role="link" tabindex="0" title="Go to this transaction"` : ''}>
          <span class="series-pop-when">${escapeHtml(h.date.slice(8))} ${SHORT_MONTHS[Number(h.date.slice(5,7))-1]} ${h.date.slice(0,4)}</span>
          <span class="series-pop-what"><strong>${escapeHtml(h.title)}</strong><small>${escapeHtml(h.detail)}</small></span>
          <span class="series-pop-amount">${money(h.amount)}</span>
          <span class="series-pop-state ${stateClass}">${h.undoId ? `<button type="button" class="series-pop-settle" data-undo-settle="${escapeHtml(h.undoId)}" title="Take this settlement back">Undo</button>` : h.kind === 'source' && stateClass === 'is-open' || stateClass === 'is-ongoing' ? `<button type="button" class="series-pop-settle" data-series-settle="${escapeHtml(h.entryId)}">Settle</button>` : escapeHtml(stateLabel)}</span>
        </div>`;
      }).join('') || '<div class="series-pop-none">No history in this series.</div>';
      const allBtn = overallSettled ? '' : `<button type="button" class="series-pop-settle-all" data-series-settle-all>Settle up with ${escapeHtml(name)}…</button>`;
      document.querySelector('#series-pop-net').insertAdjacentHTML('beforeend', allBtn);
      document.querySelector('#series-pop-footer').textContent = `${seriesEntries.length} expense${seriesEntries.length === 1 ? '' : 's'} in this series · ${name}`;
    }
    // ---- Settle up, and the settlements list on the special page ---------------------------------------------------
    // Every series of shared items, one line each: active while money is still open, closed once it is back to zero.
    // ---- Shared expenses: each shared entry on its own. Active while money is open on it, closed once it is settled. ----
    // A row on the Special page (and in the settle dialog) jumps to the entry in its month.
    function sharedJump(item) {
      const year = Number(item.date.slice(0, 4));
      const month = Number(item.date.slice(5, 7)) - 1;
      return { year, mKey: keyOf(year, month), property: item.property, type: item.type, entryId: item.id, noteId: null, category: item.category };
    }
    // One shared entry: its dot (settled is one colour, open keeps its series colour), the date, what, who, my share and state.
    function sharedRowLine(item, owed) {
      const settled = Boolean(owed?.settled);
      const colour = settled ? 'var(--st-done)' : SharedLedger.fixedColour(item.series?.colour, item.series?.id || item.sid);
      const parts = SharedLedger.split({ amount: store.fullAmount(item), paidBy: item.shared.by, hisPct: item.shared.his });
      const theyOwe = item.shared.by !== 'friend';
      const due = theyOwe ? parts.friendOwes : parts.iOwe;
      const paid = store.sharedPaid(item.sid).reduce((sum, row) => sum + row.amount, 0);
      const detail = `${theyOwe ? 'I paid' : 'They paid'} ${exactMoney(parts.cost, item.property)} · ${item.shared.his}% his`;
      const state = settled ? `${exactMoney(due, item.property)}` : `${exactMoney(owed.owed, item.property)}${paid ? ` of ${exactMoney(due, item.property)}` : ''}`;
      return `<button type="button" class="shared-row${settled ? ' is-settled' : ''}" data-shared-jump="${escapeHtml(JSON.stringify(sharedJump(item)))}" title="Go to this entry in the ledger"><span class="shared-dot" style="--c:${colour}" aria-hidden="true"></span><span class="shared-when">${escapeHtml(item.date.slice(5))}<small>${escapeHtml(item.date.slice(0, 4))}</small></span><span class="shared-what"><b>${escapeHtml(item.description)}</b><small>${escapeHtml(detail)}</small></span><span class="shared-state ${settled ? 'is-settled' : theyOwe ? 'income' : 'expense'}"><i aria-hidden="true">${theyOwe ? '→' : '←'}</i>${state}</span></button>`;
    }
    // The settle dialog for one entry: what is open on it, paid in full or in a different amount. The entry is marked
    // settled when all of it is paid, or partly settled when some is left.
    const settleItem = { id: null };
    function openSettleItem(id) {
      if (isViewer) return viewOnly();
      const item = transactions.find(row => row.id === id);
      const owed = item?.shared ? store.sharedOwed(item) : null;
      if (!owed || owed.settled) return showToast('Nothing is open on this entry.');
      settleItem.id = id;
      const form = document.querySelector('#settle-item-form');
      const money = exactMoney(owed.owed, item.property);
      const theyOwe = item.shared.by !== 'friend';
      document.querySelector('#settle-item-where').textContent = `${regions[item.property]?.code || item.property} · ${item.date} · ${item.description}`;
      document.querySelector('#settle-item-title').textContent = theyOwe ? 'Settle this' : 'Settle my share';
      document.querySelector('#settle-item-what').textContent = theyOwe ? `${item.shared.with} owes you ${money} on this entry.` : `You owe ${item.shared.with} ${money} for your share of this entry.`;
      document.querySelector('#settle-item-full').textContent = `Full amount: ${money}`;
      form.querySelector('[name="mode"][value="full"]').checked = true;
      form.elements.amount.value = (owed.owed / 100).toFixed(2);
      form.elements.amount.disabled = true;
      document.querySelector('#settle-item-error').hidden = true;
      const day = document.querySelector('#day-dialog');
      if (day.open) day.close();
      document.querySelector('#settle-item-dialog').showModal();
    }
    function saveItemSettlement(form) {
      const error = document.querySelector('#settle-item-error');
      const fail = message => { error.textContent = message; error.hidden = false; };
      const item = transactions.find(row => row.id === settleItem.id);
      const owed = item?.shared ? store.sharedOwed(item) : null;
      if (!owed || owed.settled) return fail('Nothing is open on this entry any more.');
      const typed = Math.round(Number(String(form.elements.amount.value).replace(/[,\s]/g, '')) * 100);
      const amount = form.elements.mode.value === 'full' ? owed.owed : typed;
      if (!Number.isFinite(amount) || amount <= 0) return fail('Enter an amount above zero.');
      if (amount > owed.owed) return fail(`Only ${exactMoney(owed.owed, item.property)} is open on this entry.`);
      const bundle = sharedBundle(item.property, item.shared.with);
      // Money from him to me is positive, so my share of his payment is negative: the same sign the settle dialog uses.
      const cash = item.shared.by === 'friend' ? -amount : amount;
      const result = SharedLedger.settle({ entries: bundle.entries, settlements: bundle.settles, items: [{ to: item.sid, a: amount }], cash, treatment: 'none' });
      if (!result.ok) return fail(result.error);
      const now = new Date();
      const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      trackSave(store.saveSettle({ id: newSharedKey('st'), date, property: item.property, with: item.shared.with, items: result.settlement.items, cash: result.settlement.cash, forgiven: 0, treatment: 'none', note: '' }));
      document.querySelector('#settle-item-dialog').close();
      renderLedger();
      showToast(amount === owed.owed ? `Settled in full with ${item.shared.with}.` : `Part settled with ${item.shared.with}; the rest stays open.`);
    }
    function setupSettleItemDialog() {
      const form = document.querySelector('#settle-item-form');
      if (!form) return;
      form.addEventListener('change', event => {
        if (event.target.name !== 'mode') return;
        const other = event.target.value === 'other';
        form.elements.amount.disabled = !other;
        if (other) form.elements.amount.focus();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        saveItemSettlement(form);
      });
    }
    // Marking one expense: who paid it, and the friend's part as a whole percentage.
    function openSharedMark(item) {
      if (isViewer) return viewOnly();
      sharedState.mark = item.id;
      const form = document.querySelector('#shared-mark-form');
      const shared = item.shared || {};
      const names = [...new Set([...sharedRows().map(row => row.shared.with), ...store.settleList().map(settle => settle.with)])].sort();
      document.querySelector('#shared-names').innerHTML = names.map(name => `<option value="${escapeHtml(name)}"></option>`).join('');
      form.elements.with.value = shared.with || (names.length === 1 ? names[0] : '');
      form.querySelector(`[name="by"][value="${shared.by === 'friend' ? 'friend' : 'me'}"]`).checked = true;
      form.elements.his.value = shared.his ?? 50;
      document.querySelector('#shared-mark-where').textContent = `${regions[item.property]?.code || item.property} · ${item.description}`;
      document.querySelector('#shared-mark-title').textContent = item.shared ? 'Shared expense' : 'Mark as shared';
      document.querySelector('#shared-mark-stop').hidden = !item.shared;
      document.querySelector('#shared-mark-error').hidden = true;
      updateSharedMarkHint();
      document.querySelector('#shared-mark-dialog').showModal();
    }
    // Says in plain words what the split means for each of us, as the numbers are typed.
    function updateSharedMarkHint() {
      const form = document.querySelector('#shared-mark-form');
      const item = transactions.find(row => row.id === sharedState.mark);
      const hint = document.querySelector('#shared-mark-hint');
      if (!item) return;
      const his = Number(form.elements.his.value);
      if (!Number.isInteger(his) || his < 0 || his > 100) return (hint.textContent = 'Enter a whole number from 0 to 100.');
      const by = form.elements.by.value === 'friend' ? 'friend' : 'me';
      const name = form.elements.with.value.trim() || 'they';
      const parts = SharedLedger.split({ amount: store.fullAmount(item), paidBy: by, hisPct: his });
      const money = minor => exactMoney(minor, item.property);
      hint.textContent = by === 'me'
        ? `You paid ${money(parts.cost)}. ${name} owes you ${money(parts.friendShare)}. Your part, ${money(parts.myShare)}, is your expense.`
        : `${name} paid ${money(parts.cost)}. You owe ${name} ${money(parts.myShare)}, your part. Your expense is ${money(parts.myShare)}; his is ${money(parts.friendShare)}.`;
    }
    function saveSharedMark(form) {
      const item = transactions.find(row => row.id === sharedState.mark);
      const error = document.querySelector('#shared-mark-error');
      const fail = message => { error.textContent = message; error.hidden = false; };
      if (!item) return fail('Could not find that entry. Refresh and try again.');
      const name = form.elements.with.value.trim();
      const his = Number(form.elements.his.value);
      const by = form.elements.by.value === 'friend' ? 'friend' : 'me';
      if (!name) return fail('Name the person you share it with.');
      if (!Number.isInteger(his) || his < 0 || his > 100) return fail('The friend’s part is a whole number from 0 to 100.');
      // A different payer or person moves the entry to another account of money: what was paid on it becomes buffer (for the
      // old person) and the entry starts afresh. A changed share only reopens or frees the difference, which is worked out.
      const moved = item.sid && item.shared && (item.shared.by !== by || item.shared.with !== name);
      if (moved && releasePayments(item)) { item.sid = newSharedKey('sh'); delete item.series; }
      item.sid ||= newSharedKey('sh');
      if (!item.series || item.shared?.with !== name) assignSeries(item, name);
      // The amount stays as it is (the full cost); my share is worked out from it when the ledger draws it.
      item.shared = { by, his, with: name };
      saveTransactions();
      document.querySelector('#shared-mark-dialog').close();
      renderLedger();
      showToast(`Shared with ${name}.`);
    }
    function stopSharing() {
      const item = transactions.find(row => row.id === sharedState.mark);
      if (!item?.sid) return;
      const released = releasePayments(item);
      delete item.sid;
      delete item.shared;
      saveTransactions();
      document.querySelector('#shared-mark-dialog').close();
      renderLedger();
      showToast(released ? 'No longer shared; what was paid on it is kept as buffer.' : 'No longer shared.');
    }

    // ---- Money pages: Lending, Borrowing, On hold, Savings -------------------------------------------------------------------
    // One full page per kind, laid out like the month's own panel: a single table per named section, with its subsections and entries joined
    // across months. Each row still belongs to its original month, and the table totals money out, money in, and the open balance together.
    // Adding, editing, deleting, renaming, and linked repayments happen here; month menus only navigate to this page.
    // Cleared boxes remain alongside open ones and carry a Cleared tag.
    const MONEY_PAGES = {
      lent: { title: 'Lending', icon: 'arrow-up-right', none: 'Nothing lent yet. Right-click here to add a section.', name: 'Person or scheme', out: 'Lent out', in: 'Returned', baseDir: 'out' },
      borrowed: { title: 'Borrowing', icon: 'arrow-down-left', none: 'Nothing borrowed yet. Right-click here to add a section.', name: 'Lender or loan', out: 'Repaid', in: 'Borrowed', baseDir: 'in' },
      hold: { title: 'On hold', icon: 'lock', none: 'Nothing on hold yet. Right-click here to add a section.', name: 'What it is held for', out: 'On hold', in: 'Returned', baseDir: 'out' },
      savings: { title: 'Savings', icon: 'pig-money', none: 'No savings yet. Right-click here to add a section.', name: 'Pot or scheme', out: 'Saved', in: 'Withdrawn', baseDir: 'out' }
    };
    // The two directions an entry can have in each kind: the original, then what takes from it.
    const MP_WORDS = {
      borrowed: { first: 'Borrowed', less: 'Repaid' }, lent: { first: 'Lent out', less: 'Returned' },
      hold: { first: 'On hold', less: 'Returned' }, savings: { first: 'Saved', less: 'Withdrawn' }
    };
    const mpState = { kind: 'all', open: false, form: null, formSub: '', formSide: '', formKind: '', subFor: '', subSide: '', subKind: '', editing: '', editingKind: '', noteForm: '', noteEditing: '', notesOpen: {}, adding: false, addingKind: '', renaming: '', renamingKind: '', menu: null, cardOpen: {}, flowOpen: {}, subOpen: {}, monthOpen: {} };
    let moneyTopicClipboard = null;
    const moneyPageEl = () => document.querySelector('#money-page');
    const moneyPageOpen = () => Boolean(mpState.open && moneyPageEl() && !moneyPageEl().hidden);
    // Which way the money moves for an entry of a role: 'out' leaves me, 'in' comes to me, '' neither (an explanation, such as a write-off).
    function moneyDir(delta, kind, isCash) {
      if (!isCash || !delta) return '';
      return (kind === 'borrowed' ? delta < 0 : delta > 0) ? 'out' : 'in';
    }
    // What one entry does to the balance of its section (the rules of ExpenseStore.linkedMoneyBalance, by the entry's role).
    function moneyDelta(amount, role, kind) {
      if (role === CLOSE_TEXT[kind].role) return amount;
      if ((kind === 'hold' && role === 'kept') || (kind === 'lent' && role === 'writeoff')) return -amount;
      if (kind === 'savings' && role === 'return' && amount < 0) return amount;
      return 0;
    }
    // Each topic is joined across months and kept separate by currency and accounting mode.
    function moneyBoxes(kind = 'all') {
      const boxes = new Map();
      const byLocation = new Map();
      store.yearIds().forEach(year => {
        for (let monthIndex = 0; monthIndex < 12; monthIndex++) Object.keys(regions).forEach(property => {
          store.sections(year, monthIndex, property).forEach(section => {
            const sectionKind = section.type === 'net' ? ExpenseStore.sectionKind(section) : '';
            if (!MONEY_PAGES[sectionKind] || (kind !== 'all' && sectionKind !== kind)) return;
            const key = `${property}|${section.name}`;
            const boxKey = `${sectionKind}|${key}`;
            const box = boxes.get(boxKey) || boxes.set(boxKey, {
              key, kind: sectionKind, property, name: section.name, mode: section.topicMode || (sectionKind === 'borrowed' ? 'borrowed' : 'outgoing'),
              months: new Map(), subs: new Map(), sideSubs: { debit: new Map(), credit: new Map() }, rows: [], latest: ''
            }).get(boxKey);
            const mKey = keyOf(year, monthIndex);
            box.months.set(mKey, section);
            byLocation.set(`${property}|${mKey}|${sectionKind}|${section.name}`, box);
            box.latest = box.latest < mKey ? mKey : box.latest;
            (section.subsections || []).forEach(sub => { if (!box.subs.has(sub)) box.subs.set(sub, { name: sub, role: ExpenseStore.subsectionRole(section, sub) }); });
            (section.topicSubsections || []).forEach(({ side, name: sub }) => {
              if (box.sideSubs[side] && sub) box.sideSubs[side].set(sub, { name: sub, role: ExpenseStore.subsectionRole(section, sub) });
            });
          });
        });
      });
      transactions.filter(item => !item.parentId && !item.eventId && item.type === 'net').forEach(item => {
        const mKey = item.date.slice(0, 7);
        const section = store.sections(...yearMonthOf(mKey), item.property)
          .find(section => section.type === 'net' && section.name === item.section);
        if (!section) return;
        const sectionKind = ExpenseStore.sectionKind(section);
        if (!MONEY_PAGES[sectionKind] || (kind !== 'all' && sectionKind !== kind)) return;
        const box = byLocation.get(`${item.property}|${mKey}|${sectionKind}|${item.section}`);
        if (!box) return;
        const role = item.moneyRole || ExpenseStore.subsectionRole(section, item.category);
        const boxKind = ExpenseStore.sectionKind(section);
        const delta = moneyDelta(Number(store.entryTotal(item.id)) || 0, role, boxKind);
        const dir = moneyDir(delta, boxKind, role === CLOSE_TEXT[boxKind].role && !item.moneyAdjustment);
        const side = item.moneySide || (dir === 'out' ? 'debit' : dir === 'in' ? 'credit' : boxKind === 'borrowed' ? 'debit' : 'credit');
        if (!box.subs.has(item.category)) box.subs.set(item.category, { name: item.category, role });
        if (box.sideSubs[side] && item.category !== window.LedgerBlueprints.DIRECT_SUBSECTION) {
          box.sideSubs[side].set(item.category, { name: item.category, role });
        }
        box.rows.push({ item, role, delta, dir, side, amount: Math.abs(Number(store.entryTotal(item.id)) || 0) });
        box.latest = box.latest < item.date ? item.date : box.latest;
      });
      return [...boxes.values()].map(box => {
        const debit = box.rows.filter(row => row.side === 'debit').reduce((sum, row) => sum + row.amount, 0);
        const credit = box.rows.filter(row => row.side === 'credit').reduce((sum, row) => sum + row.amount, 0);
        const balance = box.rows.reduce((sum, row) => sum + row.delta, 0);
        const closed = box.months.size > 0 && [...box.months.values()].every(section => section.closed);
        return { ...box, debit, credit, balance, closed, settled: box.rows.length > 0 && balance === 0 };
      }).sort((a, b) => String(b.latest).localeCompare(String(a.latest)) || a.name.localeCompare(b.name));
    }
    const moneyBoxByKey = (kind, key) => moneyBoxes(kind).find(box => box.key === key && (kind === 'all' || box.kind === kind)) || null;
    const moneyKindForTopic = (kind, key) => MONEY_PAGES[kind] ? kind : moneyBoxes().find(box => box.key === key)?.kind || '';
    function moneyCopyContent({ key, kind, side, sub = '', id = '', cut = false }) {
      if (isViewer) { viewOnly(); return; }
      const box = moneyBoxByKey(kind, key);
      if (!box) return showToast('That topic could not be found.');
      if (cut && box.closed) return showToast('Reopen the topic before cutting its contents.');
      const selected = id ? box.rows.filter(row => row.item.id === id) : box.rows.filter(row => row.side === side && row.item.category === sub);
      const source = id ? selected[0] : null;
      if (id && !source) return showToast('That topic entry could not be found.');
      if (!id && !box.sideSubs[side]?.has(sub)) return showToast('That topic subsection could not be found.');
      if (cut && selected.some(row => row.item.moneyId)) return showToast('Linked money entries cannot be moved; copy them if you need an independent entry.');
      moneyTopicClipboard = {
        type: id ? 'entry' : 'subsection', cut, key, kind, mode: box.mode, property: box.property,
        side, sub: id ? source.item.category : sub,
        items: selected.map(row => ({
          item: JSON.parse(JSON.stringify(row.item)), side: row.side,
          notes: transactions.filter(note => note.parentId === row.item.id).map(note => JSON.parse(JSON.stringify(note)))
        })),
        month: box.months.size ? [...box.months.keys()].sort().at(-1) : ''
      };
      showToast(`${id ? 'Entry' : 'Subsection'} ${cut ? 'cut' : 'copied'}. Right-click a topic lane and choose Paste.`);
    }
    async function moneyPasteContent({ key, kind, side, sub = '' }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      if (!moneyTopicClipboard) return { error: 'Nothing is ready to paste.' };
      const source = moneyTopicClipboard;
      const target = moneyBoxByKey(kind, key);
      if (!target) return { error: 'That destination topic could not be found.' };
      if (target.closed) return { error: `“${target.name}” is closed. Reopen it before pasting.` };
      if (target.property !== source.property) return { error: 'Copy and paste require the same currency.' };
      if (target.mode !== source.mode) return { error: 'Copy and paste between outgoing and borrowed topics is not supported because Debit and Credit mean different things.' };
      if (source.cut && source.key === key && source.side === side && (!sub || sub === source.sub)) return { error: 'Choose a different topic lane to move this content.' };
      if (source.cut) {
        const sourceBox = moneyBoxByKey(source.kind, source.key);
        if (!sourceBox || sourceBox.closed) return { error: 'Reopen the source topic before moving its contents.' };
        if (source.items.some(item => !transactions.some(row => row.id === item.item.id))) return { error: 'The cut content changed before it could be moved. Copy it again.' };
      }
      const category = sub || (source.type === 'subsection' ? source.sub : window.LedgerBlueprints.DIRECT_SUBSECTION);
      if (!category) return { error: 'Choose a destination subsection.' };
      const months = [...new Set(source.items.map(item => item.item.date.slice(0, 7)))];
      if (!months.length) months.push(target.months.size ? [...target.months.keys()].sort().at(-1) : source.month);
      if (months.some(month => !month)) return { error: 'The copied content has no date to paste.' };
      const prepared = new Map();
      for (const month of months) {
        const ready = await moneyMonthFor(`${month}-01`);
        if (ready.error) return ready;
        const sections = store.ownSections(ready.year, ready.monthIndex, target.property);
        const found = sections.find(section => section.type === 'net' && section.name === target.name);
        if (found && ExpenseStore.sectionKind(found) !== kind) return { error: `That month already has a different section called “${target.name}”.` };
        if (!found && sections.some(section => section.name.toLowerCase() === target.name.toLowerCase())) return { error: `That month already has a section called “${target.name}”.` };
        if (found?.closed) return { error: `“${target.name}” is closed in ${month}. Reopen it before pasting.` };
        if (found?.topicMode && found.topicMode !== target.mode) return { error: `“${target.name}” already uses a different debit/credit mode.` };
        if (found?.subsections.includes(category) && ExpenseStore.subsectionRole(found, category) !== CLOSE_TEXT[kind].role) {
          return { error: `“${category}” counts differently in ${target.name}. Pick another subsection.` };
        }
        prepared.set(month, { ...ready, sections });
      }
      const changedSections = new Map();
      for (const [month, location] of prepared) {
        const home = moneySectionIn(location.sections, kind, target.name, target.mode);
        if (home.error) return home;
        if (!home.section.subsections.includes(category)) home.section.subsections.push(category);
        (home.section.roles ||= {})[category] = CLOSE_TEXT[kind].role;
        if (category !== window.LedgerBlueprints.DIRECT_SUBSECTION
          && !(home.section.topicSubsections || []).some(entry => entry.side === side && entry.name === category)) {
          (home.section.topicSubsections ||= []).push({ side, name: category });
        }
        changedSections.set(month, location);
      }
      for (const selected of source.items) {
        const original = source.cut ? transactions.find(row => row.id === selected.item.id) : selected.item;
        const item = source.cut ? original : { ...selected.item, id: newRowId() };
        const sign = selected.side === side ? 1 : -1;
        item.amount = Number(item.amount) * sign;
        Object.assign(item, { property: target.property, section: target.name, category, type: 'net', moneyRole: CLOSE_TEXT[kind].role, moneySide: side });
        delete item.moneyId;
        delete item.moneyRef;
        if (!source.cut) {
          const notes = selected.notes.map(note => ({ ...note, id: newRowId(), parentId: item.id, property: target.property, section: target.name, category, type: 'net', amount: Number(note.amount) * sign }));
          transactions.push(item, ...notes);
        } else {
          transactions.filter(note => note.parentId === item.id).forEach(note => {
            note.amount = Number(note.amount) * sign;
            Object.assign(note, { property: target.property, section: target.name, category, type: 'net' });
          });
        }
      }
      if (source.cut) {
        const sourceMonths = new Set(source.items.map(item => item.item.date.slice(0, 7)));
        if (!sourceMonths.size && source.month) sourceMonths.add(source.month);
        for (const month of sourceMonths) {
          const [year, monthIndex] = yearMonthOf(month);
          const sections = store.ownSections(year, monthIndex, source.property);
          const home = sections.find(section => section.type === 'net' && section.name === source.key.slice(source.key.indexOf('|') + 1));
          if (!home) continue;
          const sourceBox = moneyBoxes(source.kind).find(box => box.key === source.key);
          const remainingOnSide = sourceBox?.rows.some(row => row.item.date.startsWith(month) && row.item.category === source.sub && row.side === source.side);
          if (!remainingOnSide) {
            home.topicSubsections = (home.topicSubsections || []).filter(entry => !(entry.side === source.side && entry.name === source.sub));
            const remainingAnywhere = transactions.some(row => !row.parentId && row.property === source.property && row.type === 'net'
              && row.date.startsWith(month) && row.section === home.name && row.category === source.sub);
            if (!remainingAnywhere && !home.topicSubsections.some(entry => entry.name === source.sub)) {
              home.subsections = home.subsections.filter(name => name !== source.sub);
              delete home.roles?.[source.sub];
            }
          }
          changedSections.set(month, { year, monthIndex, sections });
        }
      }
      changedSections.forEach(({ year, monthIndex, sections }, month) => {
        if (source.cut && source.key !== key) {
          const [sourceYear, sourceMonth] = yearMonthOf(month);
          const sourceSections = store.ownSections(sourceYear, sourceMonth, source.property);
          if (sourceSections !== sections) trackSave(store.saveMonthSections(sourceYear, sourceMonth, source.property, sourceSections));
        }
        trackSave(store.saveMonthSections(year, monthIndex, target.property, sections));
      });
      saveTransactions();
      if (source.cut) moneyTopicClipboard = null;
      renderMoneyPage();
      renderLedger();
      return { message: `${source.cut ? 'Moved' : 'Pasted'} ${source.type} into “${target.name}”.` };
    }
    const mpToday = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; };
    const realDateText = date => { const parts = String(date || '').split('-').map(Number); return /^\d{4}-\d{2}-\d{2}$/.test(date || '') && new Date(parts[0], parts[1] - 1, parts[2]).getMonth() === parts[1] - 1 && new Date(parts[0], parts[1] - 1, parts[2]).getDate() === parts[2]; };
    // What the sign of an amount means, per kind: the ledger's own convention (plus adds to the section, minus takes from it).
    const MP_HINT = {
      lent: 'Amount', borrowed: 'Amount', hold: 'Amount', savings: 'Amount'
    };
    // Amounts are positive in the form; the chosen side and topic mode determine the stored sign.
    function moneyEntryFormHtml(box, kind, sub = '', side = 'debit') {
      return `<form class="pp-add mp-form mp-line" data-mp-add="${escapeHtml(box.key)}" data-mp-sub="${escapeHtml(sub)}" data-mp-kind="${kind}" data-mp-side="${side}" novalidate>
        <div class="pp-add-row">
          <input name="date" type="date" aria-label="Date" title="Click to pick the date">
          <input name="description" maxlength="80" autocomplete="off" placeholder="Description${sub ? ` (in ${escapeHtml(sub)})` : ''}" aria-label="Description">
          <input name="place" maxlength="60" autocomplete="off" placeholder="Comment" aria-label="Comment">
          <input name="amount" type="text" inputmode="decimal" autocomplete="off" placeholder="Amount" aria-label="${side === 'debit' ? 'Debit' : 'Credit'} amount" title="Enter a positive amount">
          <button type="submit" class="primary-button pp-add-go" aria-label="Add"><i class="ti ti-check" aria-hidden="true"></i></button>
          <button type="button" class="icon-button" data-mp-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
        </div>
        <p class="settings-error" role="alert" hidden></p>
      </form>`;
    }
    function moneySubFormHtml(box, kind, side = 'debit') {
      return `<form class="pp-add mp-form mp-line" data-mp-newsub="${escapeHtml(box.key)}" data-mp-kind="${kind}" data-mp-side="${side}" novalidate>
        <div class="pp-add-row">
          <input name="name" maxlength="40" autocomplete="off" placeholder="New subsection in ${escapeHtml(box.name)}" aria-label="New subsection">
          <button type="submit" class="primary-button pp-add-go" aria-label="Add"><i class="ti ti-check" aria-hidden="true"></i></button>
          <button type="button" class="icon-button" data-mp-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
        </div>
        <p class="settings-error" role="alert" hidden></p>
      </form>`;
    }
    function moneyNoteFormHtml(item, kind, note = null) {
      return `<form class="pp-note-form mp-note-form" data-mp-note="${escapeHtml(item.id)}" data-mp-kind="${kind}"${note ? ` data-mp-note-id="${escapeHtml(note.id)}"` : ''} novalidate>
        <input name="date" type="date" value="${escapeHtml(note?.date || item.date)}" aria-label="Note date">
        <input name="description" maxlength="80" autocomplete="off" placeholder="Note" value="${escapeHtml(note?.description || '')}" aria-label="Note">
        <input name="place" maxlength="60" autocomplete="off" placeholder="Comment" value="${escapeHtml(note?.place || '')}" aria-label="Comment">
        <input name="amount" type="text" inputmode="text" autocomplete="off" placeholder="${escapeHtml(MP_HINT[kind])}" value="${note ? escapeHtml((Number(note.amount) / 100).toFixed(2)) : ''}" aria-label="Amount">
        <button type="submit" class="primary-button pp-add-go" aria-label="${note ? 'Save note' : 'Add note'}"><i class="ti ti-${note ? 'check' : 'plus'}" aria-hidden="true"></i></button>
        ${note ? `<button type="button" class="icon-button pp-danger" data-mp-note-delete="${escapeHtml(note.id)}" aria-label="Delete note" title="Delete note"><i class="ti ti-trash" aria-hidden="true"></i></button>` : ''}
        <button type="button" class="icon-button" data-mp-note-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
        <p class="settings-error" role="alert" hidden></p>
      </form>`;
    }
    function moneyRowHtml(row, box, kind) {
      const { item, dir, amount } = row;
      const words = MP_WORDS[kind];
      const sign = Number(store.entryTotal(item.id)) < 0 ? -1 : 1;
      const tag = item.moneyBuffer ? 'Buffer' : item.moneySide ? item.moneySide === 'debit' ? 'Debit' : 'Credit'
        : row.role === CLOSE_TEXT[kind].role ? (sign > 0 ? words.first : words.less)
          : kind === 'lent' ? 'Written off' : kind === 'hold' ? 'Kept' : 'Adjustment';
      const tone = dir === 'out' ? 'mp-out' : dir === 'in' ? 'mp-in' : '';
      const notes = transactions.filter(note => note.parentId === item.id).sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id)));
      const notesOpen = mpState.notesOpen[item.id] ?? mpState.noteForm === item.id;
      const noteRows = notes.map(note => mpState.noteEditing === note.id
        ? moneyNoteFormHtml(item, kind, note)
        : `<div class="pp-note-row${isViewer ? '' : ' is-editable'}" data-mp-note-row="${escapeHtml(note.id)}" data-mp-parent="${escapeHtml(item.id)}" title="${isViewer ? '' : 'Double-click to edit'}"><time datetime="${escapeHtml(note.date)}">${escapeHtml(ppDay(note.date))}</time><span>${escapeHtml(note.description)}${note.place ? ` <em>${escapeHtml(note.place)}</em>` : ''}</span><b>${escapeHtml(exactMoney(Math.abs(Number(note.amount) || 0), box.property))}</b></div>`).join('');
      const noteDetail = `<div class="pp-row-detail mp-row-detail" data-mp-note-detail="${escapeHtml(item.id)}">${noteRows}${mpState.noteForm === item.id ? moneyNoteFormHtml(item, kind) : ''}</div>`;
      const notesPanel = notes.length || mpState.noteForm === item.id
        ? `<div class="mp-notes-details" data-mp-notes="${escapeHtml(item.id)}"${notesOpen ? '' : ' hidden'}>${noteDetail}</div>`
        : '';
      if (mpState.editing === item.id) {
        return `<form class="pp-row-form mp-row-form ${tone}" data-mp-edit="${escapeHtml(item.id)}" data-mp-kind="${kind}" data-mp-side="${row.side}" novalidate>
          <input name="date" type="date" value="${escapeHtml(item.date)}" aria-label="Date">
          <input name="description" maxlength="80" autocomplete="off" value="${escapeHtml(item.description)}" aria-label="Description">
          <input name="place" maxlength="60" autocomplete="off" value="${escapeHtml(item.place || '')}" placeholder="Comment" aria-label="Comment">
          <input name="amount" type="text" inputmode="decimal" autocomplete="off" value="${(amount / 100).toFixed(2)}" aria-label="Amount" title="Enter a positive amount">
          <button type="submit" class="primary-button pp-add-go" aria-label="Save"><i class="ti ti-check" aria-hidden="true"></i></button>
          <button type="button" class="icon-button" data-mp-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
          <button type="button" class="icon-button pp-danger" data-mp-delete="${escapeHtml(item.id)}" aria-label="Delete" title="Delete this entry"><i class="ti ti-trash" aria-hidden="true"></i></button>
          <p class="settings-error" role="alert" hidden></p></form>`;
      }
      return `<div class="mp-entry">
        <div class="pp-row mp-row ${tone}${isViewer ? '' : ' is-editable'}" data-mp-row="${escapeHtml(item.id)}" data-mp-sub="${escapeHtml(item.category)}" data-mp-kind="${kind}" data-mp-side="${row.side}" title="${isViewer ? '' : 'Double-click to change'}">
          <time class="pp-date" datetime="${escapeHtml(item.date)}">${escapeHtml(ppDay(item.date))}</time>
          <span class="pp-what"><b>${escapeHtml(item.description)}</b>${notes.length ? `<button type="button" class="mp-note-toggle" data-mp-notes-toggle="${escapeHtml(item.id)}" aria-expanded="${notesOpen}" aria-label="Toggle notes for ${escapeHtml(item.description)}" title="Show or hide notes"><i class="ti ti-chevron-right" aria-hidden="true"></i></button>` : ''}${item.place ? `<em class="pp-comment">${escapeHtml(item.place)}</em>` : ''}<i class="pp-split">${escapeHtml(tag)}</i></span>
          <span class="pp-due"><b>${escapeHtml(exactMoney(amount, box.property))}</b></span>
        </div>${notesPanel}
      </div>`;
    }
    function moneyBoxHtml(box, kind = box.kind) {
      const money = minor => escapeHtml(exactMoney(minor, box.property));
      const balance = `${box.balance < 0 ? '−' : ''}${money(Math.abs(box.balance))}`;
      const newest = (a, b) => String(b.item.date).localeCompare(String(a.item.date)) || String(b.item.id).localeCompare(String(a.item.id));
      const renaming = mpState.renaming === box.key && mpState.renamingKind === kind;
      const cardKey = `${kind}|${box.key}`;
      const activeCardEntry = box.rows.some(row => row.item.id === mpState.editing || row.item.id === mpState.noteForm);
      const cardOpen = mpState.cardOpen[cardKey] === true
        || (mpState.form === box.key && mpState.formKind === kind)
        || (mpState.subFor === box.key && mpState.subKind === kind)
        || renaming
        || activeCardEntry;
      const renameForm = renaming ? `<form class="pp-rename" data-mp-rename="${escapeHtml(box.key)}" data-mp-kind="${kind}" novalidate><input name="name" maxlength="40" autocomplete="off" value="${escapeHtml(box.name)}" aria-label="New name"><button type="submit" class="primary-button pp-add-go" aria-label="Save the name"><i class="ti ti-check" aria-hidden="true"></i></button><button type="button" class="icon-button" data-mp-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button></form>` : '';
      const sides = ['debit', 'credit'].map(side => {
        const sideName = side === 'debit' ? 'Debit' : 'Credit';
        const sideKey = `${kind}|${box.key}|${side}`;
        const direct = window.LedgerBlueprints.DIRECT_SUBSECTION;
        const groups = new Map([...box.sideSubs[side]].filter(([name]) => name !== direct));
        box.rows.filter(row => row.side === side).forEach(row => {
          if (row.item.category !== direct && !groups.has(row.item.category)) groups.set(row.item.category, { name: row.item.category, role: row.role });
        });
        const body = [...groups.values()].map(sub => {
          const rows = box.rows.filter(row => row.side === side && row.item.category === sub.name).sort(newest);
          const subKey = `${kind}|${box.key}|${side}|${sub.name}`;
          const formInSub = mpState.form === box.key && mpState.formKind === kind && mpState.formSide === side && mpState.formSub === sub.name;
          return `<details class="mp-flow-sub" data-mp-subsection="${escapeHtml(subKey)}" data-mp-sub="${escapeHtml(sub.name)}"${mpState.subOpen[subKey] === true || formInSub ? ' open' : ''}>
            <summary class="mp-flow-subhead"><i class="ti ti-chevron-right ledger-type-caret" aria-hidden="true"></i><strong>${escapeHtml(sub.name)}</strong><b>${money(rows.reduce((sum, row) => sum + row.amount, 0))}</b></summary>
            <div class="mp-flow-sub-rows">${formInSub ? moneyEntryFormHtml(box, kind, sub.name, side) : ''}${rows.map(row => moneyRowHtml(row, box, kind)).join('') || '<p class="mp-flow-empty">No entries</p>'}</div>
          </details>`;
        }).join('');
        const formOpen = mpState.form === box.key && mpState.formKind === kind && mpState.formSide === side;
        const subFormOpen = mpState.subFor === box.key && mpState.subKind === kind && mpState.subSide === side;
        const sideOpen = mpState.flowOpen[sideKey] === true || formOpen || subFormOpen;
        const directRows = box.rows.filter(row => row.side === side && row.item.category === direct).sort(newest);
        const directForm = formOpen && !mpState.formSub ? moneyEntryFormHtml(box, kind, '', side) : '';
        return `<details class="mp-topic-side" data-topic-side="${side}" data-mp-side-key="${escapeHtml(sideKey)}"${sideOpen ? ' open' : ''}>
          <summary class="mp-topic-side-head"><i class="ti ti-chevron-right ledger-type-caret" aria-hidden="true"></i><strong>${sideName}</strong><span class="mp-side-total ${side === 'debit' ? 'mp-sum-debit' : 'mp-sum-credit'}">${money(box[side])}</span></summary>
          <div class="mp-topic-content">
          ${directForm}
          ${subFormOpen ? moneySubFormHtml(box, kind, side) : ''}
          ${directRows.map(row => moneyRowHtml(row, box, kind)).join('')}
          ${body}
          ${!directRows.length && !body && !formOpen && !subFormOpen ? '<p class="mp-flow-empty">No entries</p>' : ''}
          </div>
        </details>`;
      }).join('');
      return `<section class="ledger-panel ${regions[box.property]?.color || ''} pp-box mp-box mp-kind-${kind}${box.closed ? ' is-topic-closed' : ''}" data-mp-key="${escapeHtml(box.key)}" data-mp-kind="${kind}" data-mp-property="${escapeHtml(box.property)}">
        <details class="mp-card-collapse" data-mp-card data-mp-card-key="${escapeHtml(cardKey)}"${cardOpen ? ' open' : ''}>
        <summary class="ledger-panel-head mp-topic-card-head">
          <i class="ti ti-chevron-right ledger-type-caret mp-card-caret" aria-hidden="true"></i>
          <div class="mp-topic-headline">
            <h3>${escapeHtml(box.name)} <small>${escapeHtml(regions[box.property]?.code || box.property)}</small>${isViewer ? '' : `<button type="button" class="quiet-button mp-card-state" data-mp-card-state="${escapeHtml(box.key)}" data-mp-kind="${kind}" data-mp-closed="${box.closed ? 'true' : 'false'}" aria-label="${box.closed ? 'Reopen' : 'Close'} ${escapeHtml(box.name)}" title="${box.closed ? 'Reopen this topic' : 'Close this topic'}"><i class="ti ti-${box.closed ? 'lock-open' : 'lock'}" aria-hidden="true"></i></button>`}</h3>
            <div class="mp-topic-totals" aria-label="Topic totals">
              <span title="Debit" aria-label="Debit"><b class="mp-sum-debit">${money(box.debit)}</b></span>
              <span title="Credit" aria-label="Credit"><b class="mp-sum-credit">${money(box.credit)}</b></span>
              <span title="Balance" aria-label="Balance"><b class="mp-sum-balance">${balance}</b></span>
            </div>
          </div>
        </summary>
        <div class="mp-topic-sections">${renameForm}${sides}</div>
        </details>
      </section>`;
    }
    function moneyNewPaneHtml() {
      const options = Object.entries(regions).sort((a, b) => (a[1].order ?? 0) - (b[1].order ?? 0)).map(([key, region]) => `<option value="${escapeHtml(key)}">${escapeHtml(region.code || key)}</option>`).join('');
      return `<section class="ledger-panel pp-box pp-newbox"><header class="ledger-panel-head"><h3>New topic</h3></header>
        <form class="pp-add mp-new" data-mp-new novalidate>
          <div class="pp-add-row">
            <select name="kind" aria-label="Topic type" required><option value="" disabled selected>Choose topic type</option><option value="lent">Lend</option><option value="borrowed">Borrow</option><option value="hold">Hold</option><option value="savings">Save</option></select>
            <select name="currency" aria-label="Currency" required><option value="" disabled selected>Choose currency</option>${options}</select>
            <input name="name" maxlength="40" autocomplete="off" placeholder="Topic name" aria-label="Topic name">
            <button type="submit" class="primary-button pp-add-go" aria-label="Add"><i class="ti ti-check" aria-hidden="true"></i></button>
            <button type="button" class="icon-button" data-mp-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
          </div>
          <p class="settings-error" role="alert" hidden></p>
        </form></section>`;
    }
    function renderMoneyPage() {
      const boxesEl = document.querySelector('#mp-boxes');
      if (!boxesEl) return [];
      const boxes = moneyBoxes().filter(box => currencyView === 'both' || box.property.toUpperCase() === currencyView);
      document.querySelector('#mp-new').innerHTML = !isViewer && mpState.adding ? moneyNewPaneHtml() : '';
      const addCard = document.querySelector('[data-mp-add-card]');
      if (addCard) {
        addCard.hidden = isViewer;
        addCard.setAttribute('aria-expanded', String(Boolean(mpState.adding)));
      }
      const columns = ['inr', 'jpy'].map(property => ({
        property,
        boxes: boxes.filter(box => box.property === property)
      })).filter(column => column.boxes.length);
      boxesEl.innerHTML = columns.map(column => `<div class="mp-currency-column" data-mp-currency="${column.property}" role="group" aria-label="${escapeHtml(regions[column.property]?.code || column.property)} topics">${column.boxes.map(box => moneyBoxHtml(box)).join('')}</div>`).join('');
      const empty = document.querySelector('#mp-empty');
      empty.hidden = boxes.length > 0;
      empty.textContent = currencyView === 'both'
        ? 'No topics yet. Add a topic to start tracking money.'
        : `No ${currencyView} topics yet. Add a topic to start tracking money.`;
      markPicks();
      return boxes;
    }
    // The section of a kind in one month, made if it is not there: the same name and kind the page's box has, so the month card shows it too.
    // Returns { section } or { error }.
    function moneySectionIn(sections, kind, name, topicMode = '') {
      const found = sections.find(item => item.type === 'net' && item.name === name);
      const mode = topicMode || found?.topicMode || (kind === 'borrowed' ? 'borrowed' : 'outgoing');
      if (found) {
        if (ExpenseStore.sectionKind(found) !== kind) return { error: `That month already has a different section called “${name}”.` };
        if (found.closed) return { error: `“${name}” is closed in that month. Reopen it to add to it.` };
        if (topicMode && found.topicMode && found.topicMode !== topicMode) return { error: `“${name}” already uses a different debit/credit mode.` };
        found.topicMode ||= mode;
        return { section: found };
      }
      if (sections.some(item => item.name.toLowerCase() === name.toLowerCase())) return { error: `That month already has a section called “${name}”.` };
      const made = { name, type: 'net', kind, topicMode: mode, block: true, subsections: [], topicSubsections: [], roles: {}, calc: ExpenseStore.defaultCalc(kind) };
      sections.push(made);
      return { section: made };
    }
    async function moneyMonthFor(date) {
      if (!date) return { error: 'Pick the date.' };
      if (!realDateText(date)) return { error: 'Pick a valid date.' };
      const [year, monthIndex] = yearMonthOf(date.slice(0, 7));
      if (!store.year(year)) return { error: `${year} is not set up yet. Set it up in Year settings first.` };
      try { await store.ensureMonth(year, monthIndex); } catch (error) { return { error: 'Could not load that month. Try again.' }; }
      return { year, monthIndex };
    }
    // Makes a new section (a person, a scheme) in the month the date falls in, under the kind's own block there.
    async function moneyCreateSection({ property, name, date = mpToday(), kind = 'lent', mode = kind === 'borrowed' ? 'borrowed' : 'outgoing' }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      if (!MONEY_PAGES[kind]) return { error: 'Choose a money type.' };
      if (!['outgoing', 'borrowed'].includes(mode) || (mode === 'borrowed') !== (kind === 'borrowed')) return { error: 'Choose a valid topic accounting mode.' };
      if (!Object.hasOwn(regions, property)) return { error: 'Choose a currency.' };
      const clean = ExpenseStore.safeKey(String(name || '').trim().replace(/\s+/g, ' '));
      if (!clean) return { error: 'Type a name first.' };
      const month = await moneyMonthFor(date);
      if (month.error) return month;
      const sections = store.ownSections(month.year, month.monthIndex, property);
      if (moneyBoxByKey(kind, `${property}|${clean}`)?.closed) return { error: `“${clean}” is closed. Reopen it before adding entries.` };
      const already = sections.some(item => item.type === 'net' && item.name === clean && ExpenseStore.sectionKind(item) === kind);
      const made = moneySectionIn(sections, kind, clean, mode);
      if (made.error) return made;
      made.section.topicSubsections ||= [];
      trackSave(store.saveMonthSections(month.year, month.monthIndex, property, sections));
      return { message: already ? `“${clean}” is already a topic.` : `Added the topic “${clean}”.`, key: `${property}|${clean}`, kind };
    }
    // Adds an entry to a box: in the month its date falls in, in the section of the same name there (made if need be), in a subsection of its
    // own if one is named. `amount` is signed, in minor units: plus adds to the section (lent, borrowed, held, saved), minus takes from it.
    async function moneyAddEntry({ key, date, description, place = '', amount, choice = '', typed = '', side = '', kind = mpState.kind }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      kind = moneyKindForTopic(kind, key);
      if (!MONEY_PAGES[kind]) return { error: 'Choose a money type.' };
      const cash = CLOSE_TEXT[kind].role;
      const at = key.indexOf('|');
      const property = key.slice(0, at);
      const name = key.slice(at + 1);
      if (moneyBoxByKey(kind, key)?.closed) return { error: `“${name}” is closed. Reopen it before adding entries.` };
      if (!date) return { error: 'Pick the date.' };
      if (!description) return { error: 'Enter a description.' };
      if (!Number.isFinite(amount) || amount === 0) return { error: 'Enter an amount.' };
      if (side && !['debit', 'credit'].includes(side)) return { error: 'Choose Debit or Credit.' };
      const month = await moneyMonthFor(date);
      if (month.error) return month;
      const direct = window.LedgerBlueprints.DIRECT_SUBSECTION;
      const category = choice === NEW_SECTION ? ExpenseStore.safeKey(String(typed || '').trim()) : (choice || direct);
      if (!category) return { error: 'Name the new subsection.' };
      const sections = store.ownSections(month.year, month.monthIndex, property);
      const box = moneyBoxByKey(kind, key);
      const mode = box?.mode || (kind === 'borrowed' ? 'borrowed' : 'outgoing');
      const signedAmount = side
        ? Math.abs(amount) * ((mode === 'borrowed' ? side === 'credit' : side === 'debit') ? 1 : -1)
        : amount;
      const home = moneySectionIn(sections, kind, name, mode);
      if (home.error) return home;
      const { section } = home;
      if (section.subsections.includes(category) && ExpenseStore.subsectionRole(section, category) !== cash) return { error: `“${category}” counts differently in ${name}. Pick another subsection.` };
      if (!section.subsections.includes(category)) section.subsections.push(category);
      (section.roles ||= {})[category] = cash;
      if (side && category !== window.LedgerBlueprints.DIRECT_SUBSECTION
        && !(section.topicSubsections || []).some(sub => sub.side === side && sub.name === category)) {
        (section.topicSubsections ||= []).push({ side, name: category });
      }
      const entry = { id: newRowId(), property, date, section: name, category, description, place: String(place || '').trim(), amount: signedAmount, type: 'net', moneyRole: cash, ...(side ? { moneySide: side } : {}) };
      transactions.push(entry);
      if (kind === 'hold' && signedAmount < 0) syncHoldIncome(entry);
      trackSave(store.saveMonthSections(month.year, month.monthIndex, property, sections));
      saveTransactions();
      return { message: `Added “${description}” to ${name}.` };
    }
    // Adds a subsection to a box, in the section of the month it last has entries in (other months get it when an entry is added there).
    async function moneyAddSubsection({ key, name, kind = mpState.kind, side = 'debit' }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      kind = moneyKindForTopic(kind, key);
      if (!MONEY_PAGES[kind]) return { error: 'Choose a money type.' };
      if (!['debit', 'credit'].includes(side)) return { error: 'Choose Debit or Credit.' };
      const clean = ExpenseStore.safeKey(String(name || '').trim().replace(/\s+/g, ' '));
      if (!clean || clean === window.LedgerBlueprints.DIRECT_SUBSECTION) return { error: 'Type a name first.' };
      const box = moneyBoxByKey(kind, key);
      if (!box) return { error: 'That section could not be found.' };
      if (box.closed) return { error: `“${box.name}” is closed. Reopen it before adding a subsection.` };
      if (box.sideSubs[side].has(clean)) return { error: `“${clean}” is already in ${box.name} ${side}.` };
      const latest = [...box.months.keys()].sort().pop();
      const [year, monthIndex] = yearMonthOf(latest);
      const sections = store.ownSections(year, monthIndex, box.property);
      const home = moneySectionIn(sections, kind, box.name);
      if (home.error) return home;
      if (!home.section.subsections.includes(clean)) home.section.subsections.push(clean);
      (home.section.roles ||= {})[clean] = CLOSE_TEXT[kind].role;
      (home.section.topicSubsections ||= []).push({ side, name: clean });
      trackSave(store.saveMonthSections(year, monthIndex, box.property, sections));
      return { message: `Added the subsection “${clean}” to ${box.name}.` };
    }
    async function moneyEdit({ id, date = '', day, description, place = '', amount, side = '', kind = mpState.kind }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      const item = transactions.find(row => row.id === id && !row.parentId);
      if (!item) return { error: 'That entry could not be found.' };
      kind = moneyKindForTopic(kind, `${item.property}|${item.section}`);
      if (!description) return { error: 'Enter a description.' };
      if (!Number.isFinite(amount) || amount === 0) return { error: 'Enter the amount (with a − when it takes from the balance).' };
      const nextDate = date ? (realDateText(date) ? date : '') : dateFromForm({ day: { value: String(day) } }, item.date.slice(0, 7));
      if (!nextDate) return { error: date ? 'Choose a valid date.' : 'Enter a day within the month (0 for no date).' };
      const box = moneyBoxByKey(kind, `${item.property}|${item.section}`);
      const mode = box?.mode || (kind === 'borrowed' ? 'borrowed' : 'outgoing');
      const actualSide = side || item.moneySide || '';
      if (actualSide && !['debit', 'credit'].includes(actualSide)) return { error: 'Choose Debit or Credit.' };
      if (actualSide && amount < 0) return { error: 'Enter a positive amount.' };
      const signedAmount = actualSide
        ? Math.abs(amount) * ((mode === 'borrowed' ? actualSide === 'credit' : actualSide === 'debit') ? 1 : -1)
        : item.moneyRole ? (item.moneyRole === CLOSE_TEXT[kind].role ? amount : Math.abs(amount)) : amount;
      if (transactions.some(row => row.parentId === item.id) && signedAmount !== Number(store.entryTotal(item.id))) return { error: 'This entry amount is made from its notes. Edit the notes instead.' };
      const oldMonth = item.date.slice(0, 7);
      const newMonth = nextDate.slice(0, 7);
      if (newMonth !== oldMonth) {
        const [year, monthIndex] = yearMonthOf(newMonth);
        if (!store.year(year)) return { error: `${year} is not set up yet. Set it up in Year settings first.` };
        try { await store.ensureMonth(year, monthIndex); } catch (problem) { return { error: 'Could not load that month. Try again.' }; }
        const sections = store.ownSections(year, monthIndex, item.property);
        const home = moneySectionIn(sections, kind, item.section, mode);
        if (home.error) return home;
        if (!home.section.subsections.includes(item.category)) home.section.subsections.push(item.category);
        (home.section.roles ||= {})[item.category] = item.moneyRole || CLOSE_TEXT[kind].role;
        if (actualSide && item.category !== window.LedgerBlueprints.DIRECT_SUBSECTION
          && !(home.section.topicSubsections || []).some(sub => sub.side === actualSide && sub.name === item.category)) {
          (home.section.topicSubsections ||= []).push({ side: actualSide, name: item.category });
        }
        trackSave(store.saveMonthSections(year, monthIndex, item.property, sections));
      }
      Object.assign(item, { date: nextDate, description, place: String(place || '').trim(), amount: signedAmount });
      if (actualSide) item.moneySide = actualSide;
      delete item.formula;
      if (kind === 'hold') syncHoldIncome(item);
      saveTransactions();
      return { message: `Updated “${description}”.` };
    }
    function moneySaveNote({ parentId, noteId = '', date, description, place = '', amount, kind = mpState.kind }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      const source = transactions.find(item => item.id === parentId && !item.parentId);
      if (source) kind = moneyKindForTopic(kind, `${source.property}|${source.section}`);
      if (!MONEY_PAGES[kind]) return { error: 'Choose a money type.' };
      const parent = transactions.find(item => item.id === parentId && !item.parentId);
      if (!parent || parent.type !== 'net') return { error: 'That Money entry could not be found.' };
      const box = moneyBoxByKey(kind, `${parent.property}|${parent.section}`);
      if (!box || !box.rows.some(row => row.item.id === parent.id)) return { error: 'That Money entry could not be found.' };
      if (box.closed) return { error: `“${box.name}” is closed. Reopen it before changing notes.` };
      if (!realDateText(date)) return { error: 'Choose a valid note date.' };
      const clean = String(description || '').trim();
      if (!clean) return { error: 'Enter the note description.' };
      if (!Number.isFinite(amount)) return { error: 'Enter a valid note amount.' };
      const note = noteId ? transactions.find(item => item.id === noteId && item.parentId === parent.id) : null;
      if (noteId && !note) return { error: 'That note could not be found.' };
      if (note) {
        Object.assign(note, { date, description: clean, amount, place: String(place || '').trim() });
        delete note.formula;
      } else {
        transactions.push({
          id: newRowId(), parentId: parent.id, property: parent.property, type: parent.type, category: parent.category,
          section: parent.section, description: clean, date, amount, place: String(place || '').trim()
        });
      }
      saveTransactions();
      mpState.noteForm = '';
      mpState.noteEditing = '';
      mpState.notesOpen[parent.id] = true;
      renderMoneyPage();
      renderLedger();
      showToast(note ? 'Note updated.' : 'Note added. The entry amount now reflects its notes.');
      return { message: note ? 'Note updated.' : 'Note added.' };
    }
    // Renames a box in every month it has a section in (and the entries in them), unless the new name is already taken in one of those months.
    async function moneyRename({ key, to, kind = mpState.kind }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      kind = moneyKindForTopic(kind, key);
      if (!MONEY_PAGES[kind]) return { error: 'Choose a money type.' };
      const at = key.indexOf('|');
      const property = key.slice(0, at);
      const from = key.slice(at + 1);
      const clean = ExpenseStore.safeKey(String(to || '').trim().replace(/\s+/g, ' '));
      if (!clean) return { error: 'Type a name first.' };
      if (clean === from) return { message: 'No change.' };
      const found = [];
      store.yearIds().forEach(year => { for (let monthIndex = 0; monthIndex < 12; monthIndex++) {
        const sections = store.ownSections(year, monthIndex, property);
        const hit = sections.find(item => item.type === 'net' && item.name === from && ExpenseStore.sectionKind(item) === kind);
        if (!hit) continue;
        if (sections.some(item => item.name.toLowerCase() === clean.toLowerCase())) { found.push({ clash: monthLabel(new Date(year, monthIndex, 1)) }); continue; }
        found.push({ year: Number(year), monthIndex, sections, hit });
      } });
      const clash = found.find(item => item.clash);
      if (clash) return { error: `A section called “${clean}” already exists in ${clash.clash}.` };
      found.forEach(({ year, monthIndex, sections, hit }) => {
        hit.name = clean;
        transactions.forEach(item => { if (!item.parentId && !item.eventId && item.property === property && item.section === from && item.date.startsWith(keyOf(year, monthIndex))) item.section = clean; });
        trackSave(store.saveMonthSections(year, monthIndex, property, sections));
      });
      saveTransactions();
      return { message: `Renamed “${from}” to “${clean}”.`, key: `${property}|${clean}` };
    }
    function moneySetCardClosed({ key, kind = mpState.kind, closed }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      kind = moneyKindForTopic(kind, key);
      if (!MONEY_PAGES[kind] || typeof closed !== 'boolean') return { error: 'Choose a money type and a valid card state.' };
      const box = moneyBoxByKey(kind, key);
      if (!box) return { error: 'That Money card could not be found.' };
      if (box.closed === closed) return { message: `“${box.name}” is already ${closed ? 'closed' : 'open'}.` };
      if (closed && box.balance !== 0) return { requiresChoice: true };
      box.months.forEach((section, mKey) => {
        if (closed) {
          section.closed = true;
          section.closedOn ||= mpToday();
          delete section.autoClosed;
          delete section.moneyReopened;
        } else {
          delete section.closed;
          delete section.closedOn;
          delete section.autoClosed;
          if (['hold', 'lent', 'borrowed'].includes(kind)) section.moneyReopened = true;
        }
        const [year, monthIndex] = yearMonthOf(mKey);
        trackSave(store.saveMonthSections(year, monthIndex, box.property, store.ownSections(year, monthIndex, box.property)));
      });
      renderMoneyPage();
      renderLedger();
      showToast(closed ? `Closed “${box.name}”.` : `Reopened “${box.name}”.`);
      return { message: `${closed ? 'Closed' : 'Reopened'} “${box.name}”.` };
    }
    let topicCloseState = null;
    function topicCloseChoices(box) {
      if (box.balance > 0) return box.mode === 'borrowed'
        ? [
          ['repaid', 'Record as repaid (Debit; no income or expense)'],
          ['forgive', 'Forgive the remainder (record as income)'],
          ['keep', 'Close tracking only; keep the balance']
        ]
        : [
          ['returned', 'Record as returned (Credit; no income or expense)'],
          ['writeoff', 'Write off as a loss (record as expense)'],
          ['keep', 'Close tracking only; keep the balance']
        ];
      return box.mode === 'borrowed'
        ? [
          ['expense', 'Record the overpayment or interest as expense'],
          ['income', 'Record a bonus or refund as income'],
          ['keep', 'Close tracking only; keep the balance']
        ]
        : [
          ['income', 'Record excess received as income (interest or bonus)'],
          ['expense', 'Record it as expense'],
          ['keep', 'Close tracking only; keep the balance']
        ];
    }
    function openMoneyTopicClose({ key, kind }) {
      if (isViewer) return viewOnly();
      kind = moneyKindForTopic(kind, key);
      const box = moneyBoxByKey(kind, key);
      if (!box) return showToast('That Money topic could not be found.');
      if (box.closed) return moneySetCardClosed({ key, kind, closed: false });
      topicCloseState = { key, kind };
      const dialog = document.querySelector('#topic-close-dialog');
      const form = document.querySelector('#topic-close-form');
      const choices = topicCloseChoices(box);
      form.elements.date.value = mpToday();
      form.elements.treatment.innerHTML = choices.map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`).join('');
      form.elements.treatment.value = choices[0][0];
      document.querySelector('#topic-close-where').textContent = `${regions[box.property]?.code || box.property} · ${box.name}`;
      document.querySelector('#topic-close-title').textContent = `Close “${box.name}”?`;
      document.querySelector('#topic-close-summary').textContent = `${box.mode === 'borrowed' ? 'Credit minus Debit' : 'Debit minus Credit'} leaves ${formatMoney(Math.abs(box.balance), box.property)} ${box.balance < 0 ? 'in the opposite direction' : 'outstanding'}. Choose how to classify it; closing is allowed without bringing the balance to zero.`;
      document.querySelector('#topic-close-error').hidden = true;
      dialog.showModal();
    }
    async function saveMoneyTopicClose(form) {
      if (isViewer) return viewOnly();
      const error = document.querySelector('#topic-close-error');
      const fail = message => { error.textContent = message; error.hidden = false; };
      const box = topicCloseState && moneyBoxByKey(topicCloseState.kind, topicCloseState.key);
      if (!box) return fail('That Money topic could not be found. Reopen the page and try again.');
      const date = form.elements.date.value;
      if (!realDateText(date)) return fail('Choose a valid date for the closing adjustment.');
      const lastEntry = box.rows.reduce((latest, row) => latest < row.item.date ? row.item.date : latest, '');
      if (lastEntry && date < lastEntry) return fail('The closing adjustment cannot be dated before the topic’s latest entry.');
      const treatment = form.elements.treatment.value;
      if (!topicCloseChoices(box).some(([value]) => value === treatment)) return fail('Choose a closing action.');
      const [year, monthIndex] = yearMonthOf(date.slice(0, 7));
      if (!store.year(year)) return fail(`${year} is not set up yet. Set it up in Year settings first.`);
      try { await store.ensureMonth(year, monthIndex); } catch (problem) { return fail('Could not load the adjustment month. Try again.'); }
      const property = box.property;
      const amount = Math.abs(box.balance);
      const adjustmentNeeded = ['returned', 'repaid', 'writeoff', 'forgive'].includes(treatment) && box.balance > 0;
      const expense = treatment === 'writeoff' || treatment === 'expense';
      const income = treatment === 'forgive' || treatment === 'income';
      const sections = store.ownSections(year, monthIndex, property);
      const accountingType = income ? 'income' : expense ? 'expense' : '';
      let postingSection = accountingType ? sections.find(section => section.type === accountingType) : null;
      if (postingSection?.closed) return fail(`The ${accountingType} section is closed in ${keyOf(year, monthIndex)}. Reopen it before recording the difference.`);
      if (adjustmentNeeded) {
        const existingTopic = sections.find(section => section.type === 'net' && section.name === box.name);
        if (existingTopic && ExpenseStore.sectionKind(existingTopic) !== box.kind) return fail(`That month already has a different section called “${box.name}”.`);
        if (existingTopic?.closed) return fail(`“${box.name}” is closed in that month. Reopen it before recording the closing adjustment.`);
      }
      if (adjustmentNeeded) {
        const home = moneySectionIn(sections, box.kind, box.name, box.mode);
        if (home.error) return fail(home.error);
        let category = ExpenseStore.safeKey('Topic closing adjustment');
        let suffix = 2;
        while (home.section.subsections.includes(category) && ExpenseStore.subsectionRole(home.section, category) !== (treatment === 'writeoff'
          ? box.kind === 'hold' ? 'kept' : box.kind === 'savings' ? 'return' : 'writeoff'
          : CLOSE_TEXT[box.kind].role)) {
          category = ExpenseStore.safeKey(`Topic closing adjustment ${suffix++}`);
        }
        if (!home.section.subsections.includes(category)) home.section.subsections.push(category);
        const role = treatment === 'writeoff'
          ? box.kind === 'hold' ? 'kept' : box.kind === 'savings' ? 'return' : 'writeoff'
          : CLOSE_TEXT[box.kind].role;
        const signed = treatment === 'writeoff'
          ? box.kind === 'savings' ? -box.balance : box.balance
          : -box.balance;
        (home.section.roles ||= {})[category] = role;
        transactions.push({
          id: newRowId(), property, date, section: box.name, category,
          description: treatment === 'writeoff' ? 'Written off on topic close' : treatment === 'forgive' ? 'Forgiven on topic close' : 'Settled on topic close',
          place: '', amount: signed, type: 'net', moneyRole: role, moneyAdjustment: true,
          moneySide: box.mode === 'borrowed' ? 'debit' : 'credit'
        });
      }
      if (expense || income) {
        const type = accountingType;
        if (!postingSection) sections.push(postingSection = { name: type === 'income' ? 'Income' : 'Expenses', type, subsections: [] });
        const category = ExpenseStore.safeKey('Topic closing difference');
        if (!postingSection.subsections.includes(category)) postingSection.subsections.push(category);
        transactions.push({
          id: newRowId(), property, date, section: postingSection.name, category,
          description: `${treatment === 'forgive' ? 'Forgiven debt' : treatment === 'writeoff' ? 'Topic loss' : 'Topic difference'}: ${box.name}`,
          place: '', amount, type
        });
      }
      const targetSection = sections.find(section => section.type === 'net' && section.name === box.name && ExpenseStore.sectionKind(section) === box.kind);
      if (targetSection) box.months.set(keyOf(year, monthIndex), targetSection);
      const monthsToSave = new Map(box.months);
      monthsToSave.set(keyOf(year, monthIndex), targetSection || null);
      monthsToSave.forEach((section, mKey) => {
        if (section) {
        section.closed = true;
        section.closedOn ||= date;
        delete section.autoClosed;
        delete section.moneyReopened;
        }
        const [sectionYear, sectionMonth] = yearMonthOf(mKey);
        trackSave(store.saveMonthSections(sectionYear, sectionMonth, property, store.ownSections(sectionYear, sectionMonth, property)));
      });
      saveTransactions();
      document.querySelector('#topic-close-dialog').close();
      topicCloseState = null;
      renderMoneyPage();
      renderLedger();
      showToast(`Closed “${box.name}”.${income ? ' The difference was recorded as income.' : expense ? ' The difference was recorded as an expense.' : ''}`);
      return { message: `Closed “${box.name}”.` };
    }
    function moneyDeleteCard({ key, kind = mpState.kind }) {
      if (isViewer) { viewOnly(); return { error: 'view only' }; }
      kind = moneyKindForTopic(kind, key);
      if (!MONEY_PAGES[kind]) return { error: 'Choose a money type.' };
      const at = key.indexOf('|');
      const property = key.slice(0, at);
      const name = key.slice(at + 1);
      const parts = [];
      store.yearIds().forEach(year => {
        for (let monthIndex = 0; monthIndex < 12; monthIndex++) {
          const sections = store.ownSections(year, monthIndex, property);
          const section = sections.find(item => item.type === 'net' && item.name === name && ExpenseStore.sectionKind(item) === kind);
          if (section) parts.push({ year: Number(year), monthIndex, section, sections });
        }
      });
      if (!parts.length) return { error: 'That Money card could not be found.' };
      const locations = new Set(parts.map(part => `${keyOf(part.year, part.monthIndex)}|${name}`));
      const cardRows = transactions.filter(item => !item.parentId && item.property === property && item.type === 'net'
        && locations.has(`${item.date.slice(0, 7)}|${item.section}`));
      const moneyIds = new Set(cardRows.map(item => item.moneyId).filter(Boolean));
      const cardRowIds = new Set(cardRows.map(item => item.id));
      const doomed = transactions.filter(item => cardRowIds.has(item.id)
        || (item.property === property && item.moneyId && moneyIds.has(item.moneyId))
        || (item.parentId && cardRowIds.has(item.parentId)));
      const linkedCount = doomed.filter(item => item.moneyRef).length;
      const linkedTotal = doomed.filter(item => item.moneyRef).reduce((sum, item) => sum + Math.abs(Number(store.entryTotal(item.id)) || 0), 0);
      const message = `Delete the ${MONEY_PAGES[kind].title.toLowerCase()} card “${name}” and its ${cardRows.length} entries across all months?${linkedCount ? ` This also removes ${linkedCount} linked return or repayment entries (${formatMoney(linkedTotal, property)}).` : ''} The card and entries will be kept in the Dustbin.`;
      if (!window.confirm(message)) return { cancelled: true };
      const months = [...new Set(parts.map(part => keyOf(part.year, part.monthIndex)))];
      trackSave(store.addTrash({
        kind: 'money-card', label: name, detail: `${MONEY_PAGES[kind].title} · ${property.toUpperCase()} · ${months.length} months`,
        property, moneyKind: kind,
        moneyCardSections: parts.map(({ year, monthIndex, section }) => ({
          mKey: keyOf(year, monthIndex), sectionData: JSON.parse(JSON.stringify(section))
        })),
        items: doomed.map(item => JSON.parse(JSON.stringify(item)))
      }));
      parts.forEach(({ year, monthIndex, section, sections }) => {
        const index = sections.indexOf(section);
        if (index >= 0) sections.splice(index, 1);
        trackSave(store.saveMonthSections(year, monthIndex, property, sections));
      });
      for (let index = transactions.length - 1; index >= 0; index--) {
        if (doomed.includes(transactions[index])) transactions.splice(index, 1);
      }
      saveTransactions();
      updateTrashBadge();
      renderMoneyPage();
      renderLedger();
      showToast(`Deleted the ${MONEY_PAGES[kind].title.toLowerCase()} card “${name}”. It is in the Dustbin if you need it back.`);
      return { message: `Deleted “${name}”.` };
    }
    // Which page and box an entry of the month belongs to, so a click on its tag opens the right page at it.
    function moneyPageTarget(entryId) {
      const entry = transactions.find(row => row.id === entryId && !row.parentId);
      if (!entry) return null;
      const [year, monthIndex] = yearMonthOf(entry.date.slice(0, 7));
      const section = store.sections(year, monthIndex, entry.property).find(item => item.type === 'net' && item.name === entry.section);
      const kind = section && ExpenseStore.sectionKind(section);
      if (!MONEY_PAGES[kind]) return null;
      return { kind, key: `${entry.property}|${entry.section}` };
    }
    async function openMoneyPage(kind, { focus = '', add = null } = {}) {
      if (kind !== 'all' && !MONEY_PAGES[kind]) return;
      try { await store.ensureAllYears(); } catch (error) { return showToast('Could not load every year yet. Try again.'); }
      if (typeof closePeoplePage === 'function' && peoplePageOpen()) closePeoplePage({ fromHistory: true });
      if (groupsPageOpen()) closeGroupsPage({ fromHistory: true });
      if (mpState.kind !== 'all') Object.assign(mpState, { form: null, formSub: '', formSide: '', formKind: '', subFor: '', subSide: '', subKind: '', editing: '', editingKind: '', noteForm: '', noteEditing: '', adding: false, addingKind: '', renaming: '', renamingKind: '' });
      Object.assign(mpState, { kind: 'all', open: true });
      if (add && focus) Object.assign(mpState, {
        form: focus,
        formKind: kind,
        formSub: add.category === window.LedgerBlueprints.DIRECT_SUBSECTION ? '' : add.category,
        formSide: 'debit',
        subFor: '',
        editing: ''
      });
      if (focus) {
        const focusedBox = moneyBoxes().find(box => box.key === focus && (kind === 'all' || box.kind === kind));
        if (focusedBox) mpState.cardOpen[`${focusedBox.kind}|${focus}`] = true;
      }
      document.querySelector('.year-bar').hidden = true;
      document.querySelector('#month-ledger').hidden = true;
      moneyPageEl().hidden = false;
      markTopBar();
      renderMoneyPage();
      const box = focus ? [...moneyPageEl().querySelectorAll('.mp-box')].find(node => node.dataset.mpKey === focus) : null;
      if (box) { box.scrollIntoView({ block: 'center' }); box.classList.add('is-pinged'); setTimeout(() => box.classList.remove('is-pinged'), 1600); } else window.scrollTo(0, 0);
      if (add) moneyPageEl().querySelector('.mp-form [name="date"]')?.focus();
      if (!/^#money/.test(location.hash)) history.pushState(null, '', '#money');
    }
    function closeMoneyPage({ fromHistory = false } = {}) {
      if (!moneyPageOpen()) return;
      mpState.open = false;
      moneyPageEl().hidden = true;
      Object.assign(mpState, { form: null, formSub: '', formSide: '', formKind: '', subFor: '', subSide: '', subKind: '', editing: '', editingKind: '', noteForm: '', noteEditing: '', adding: false, addingKind: '', renaming: '', renamingKind: '' });
      document.querySelector('.year-bar').hidden = false;
      document.querySelector('#month-ledger').hidden = false;
      markTopBar();
      if (!fromHistory && /^#money/.test(location.hash)) history.back();
    }
    async function openMoneyPageForEntry(entryId) {
      const target = moneyPageTarget(entryId);
      if (!target) return showToast('That entry is not part of lending, borrowing, a hold or savings.');
      return openMoneyPage(target.kind, { focus: target.key });
    }
    function setupMoneyPage() {
      const page = moneyPageEl();
      if (!page) return;
      // Signed, in minor units: what was typed with its − or +.
      const parseAmount = text => { const parsed = ExpenseStore.readAmount(text); return parsed.error || parsed.empty ? NaN : Math.round(parsed.value * 100); };
      const shout = (form, message) => { const error = form.querySelector('.settings-error'); if (error) { error.textContent = message; error.hidden = false; } };
      const done = async message => { Object.assign(mpState, { form: null, formSub: '', formSide: '', formKind: '', subFor: '', subSide: '', subKind: '', editing: '', editingKind: '', noteForm: '', noteEditing: '', adding: false, addingKind: '', renaming: '', renamingKind: '' }); renderMoneyPage(); renderLedger(); showToast(message); };
      page.addEventListener('click', async event => {
        if (Date.now() < suppressTouchClickUntil && !event.target.closest('#mp-menu')) {
          event.preventDefault();
          event.stopPropagation();
          suppressTouchClickUntil = 0;
          return;
        }
        const monthToggle = event.target.closest('[data-money-month-toggle]');
        if (monthToggle) {
          event.preventDefault();
          event.stopPropagation();
          const month = monthToggle.dataset.moneyMonthToggle;
          mpState.monthOpen[month] = mpState.monthOpen[month] === false;
          renderMoneyPage();
          return;
        }
        // A date field opens its calendar wherever it is clicked, not only on its little icon.
        const dateField = event.target.closest('input[type="date"]');
        if (dateField) { try { dateField.showPicker?.(); } catch (error) { /* The browser picks its own way. */ } return; }
        if (event.target.closest('[data-mp-add-card]')) {
          if (isViewer) return viewOnly();
          Object.assign(mpState, { adding: !mpState.adding, addingKind: '' });
          renderMoneyPage();
          return page.querySelector('.mp-new [name="kind"]')?.focus();
        }
        const deleteCard = event.target.closest('[data-mp-delete-card]');
        if (deleteCard) {
          moneyDeleteCard({ key: deleteCard.dataset.mpDeleteCard, kind: deleteCard.dataset.mpKind || mpState.kind });
          return;
        }
        const cardState = event.target.closest('[data-mp-card-state]');
        if (cardState) {
          event.preventDefault();
          event.stopPropagation();
          const change = {
            key: cardState.dataset.mpCardState,
            kind: cardState.dataset.mpKind || mpState.kind,
            closed: cardState.dataset.mpClosed !== 'true'
          };
          const result = moneySetCardClosed(change);
          if (result.requiresChoice) return openMoneyTopicClose(change);
          return;
        }
        const toggleNotes = (id, element) => {
          const entry = element.closest?.('.mp-entry');
          const panel = entry?.querySelector('[data-mp-notes]');
          if (!panel) return;
          const open = !panel.hidden;
          mpState.notesOpen[id] = !open;
          panel.hidden = open;
          entry.querySelector('[data-mp-notes-toggle]')?.setAttribute('aria-expanded', String(!open));
          closeMenu();
        };
        const notesButton = event.target.closest('[data-mp-notes-toggle]');
        if (notesButton) {
          toggleNotes(notesButton.dataset.mpNotesToggle, notesButton);
          return;
        }
        const entryRow = event.target.closest('[data-mp-row]');
        if (entryRow?.parentElement?.querySelector('[data-mp-notes-toggle]') && !event.target.closest('button, input, form')) {
          toggleNotes(entryRow.dataset.mpRow, entryRow);
          return;
        }
        const noteDelete = event.target.closest('[data-mp-note-delete]');
        if (noteDelete) {
          const note = transactions.find(item => item.id === noteDelete.dataset.mpNoteDelete);
          if (!note) return;
          deleteRow({ deleteRow: 'note', entryId: note.id });
          if (!transactions.some(item => item.id === note.id)) {
            mpState.noteForm = '';
            mpState.noteEditing = '';
            renderMoneyPage();
            renderLedger();
          }
          return;
        }
        const act = event.target.closest('[data-mp-act]');
        closeMenu();
        if (act) {
          const { mpAct, key, sub, id, kind: actionKind } = { mpAct: act.dataset.mpAct, key: act.dataset.key, sub: act.dataset.sub, id: act.dataset.id, kind: act.dataset.kind || mpState.kind };
          if (mpAct === 'topic-state') {
            const change = { key, kind: actionKind, closed: act.dataset.closed !== 'true' };
            const result = moneySetCardClosed(change);
            if (result.requiresChoice) return openMoneyTopicClose(change);
            return;
          }
          if (mpAct === 'topic-rename') {
            mpState.renaming = key;
            mpState.renamingKind = actionKind;
            renderMoneyPage();
            const field = page.querySelector('.pp-rename [name="name"]');
            field?.focus();
            return field?.select?.();
          }
          if (mpAct === 'topic-delete') return moneyDeleteCard({ key, kind: actionKind });
          if (mpAct === 'copy' || mpAct === 'cut') return moneyCopyContent({ key, kind: actionKind, side: act.dataset.side, sub, id, cut: mpAct === 'cut' });
          if (mpAct === 'paste') {
            const outcome = await moneyPasteContent({ key, kind: actionKind, side: act.dataset.side, sub });
            if (outcome?.error) showToast(outcome.error);
            else if (outcome?.message) showToast(outcome.message);
            return;
          }
          if (mpAct === 'cancel-cut') { moneyTopicClipboard = null; showToast('Cut cancelled. Nothing moved.'); return; }
          if (mpAct === 'note-add') {
            mpState.noteForm = id;
            mpState.noteEditing = '';
            mpState.notesOpen[id] = true;
            renderMoneyPage();
            return page.querySelector('.mp-note-form [name="description"]')?.focus();
          }
          if (mpAct === 'note-edit') {
            const note = transactions.find(row => row.id === id && row.parentId);
            if (!note) return showToast('That note could not be found.');
            mpState.noteForm = note.parentId;
            mpState.noteEditing = note.id;
            mpState.notesOpen[note.parentId] = true;
            renderMoneyPage();
            return page.querySelector('.mp-note-form [name="description"]')?.focus();
          }
          if (mpAct === 'note-delete') {
            const note = transactions.find(row => row.id === id && row.parentId);
            if (!note) return;
            deleteRow({ deleteRow: 'note', entryId: note.id });
            if (!transactions.some(row => row.id === note.id)) { mpState.noteForm = ''; mpState.noteEditing = ''; renderMoneyPage(); renderLedger(); }
            return;
          }
          if (mpAct === 'entry') { Object.assign(mpState, { form: key, formSub: sub, formSide: act.dataset.side || 'debit', formKind: actionKind, subFor: '', editing: '' }); renderMoneyPage(); return page.querySelector('.mp-form [name="date"]')?.focus(); }
          if (mpAct === 'sub') { Object.assign(mpState, { subFor: key, subSide: act.dataset.side || 'debit', subKind: actionKind, form: null, formSub: '', editing: '' }); renderMoneyPage(); return page.querySelector('[data-mp-newsub] [name="name"]')?.focus(); }
          if (mpAct === 'section') { Object.assign(mpState, { adding: true, addingKind: actionKind, form: null, formSub: '', subFor: '' }); renderMoneyPage(); return page.querySelector('.mp-new [name="name"]')?.focus(); }
          if (mpAct === 'less' || mpAct === 'more') {
            const at = key.indexOf('|');
            const property = key.slice(0, at);
            const section = key.slice(at + 1);
            const category = id ? transactions.find(row => row.id === id)?.category : sub;
            const selection = { section, ...(category ? { category } : {}), ...(id ? { entryId: id } : {}) };
            const where = { section, ...(category ? { category } : {}), perSource: true };
            const month = keyOf(currentMonth.getFullYear(), currentMonth.getMonth());
            return openMoneyPicker(month, property, { kind: actionKind, how: mpAct, where, selection, global: true });
          }
          if (mpAct === 'edit') { Object.assign(mpState, { editing: id, editingKind: actionKind, form: null, subFor: '' }); renderMoneyPage(); return page.querySelector('.mp-row-form [name="description"]')?.focus(); }
          if (mpAct === 'delete') {
            const item = transactions.find(row => row.id === id);
            if (!item) return;
            deleteRow({ deleteRow: 'entry', entryId: item.id, month: item.date.slice(0, 7), property: item.property, type: item.type, section: item.section, category: item.category });
            if (!transactions.some(row => row.id === item.id)) { renderMoneyPage(); renderLedger(); }
          }
          return;
        }
        const open = event.target.closest('[data-mp-form]');
        if (open) { mpState.form = mpState.form === open.dataset.mpForm && mpState.formSide === open.dataset.mpSide ? null : open.dataset.mpForm; mpState.formKind = open.dataset.mpKind; mpState.formSide = open.dataset.mpSide || 'debit'; mpState.formSub = ''; mpState.subFor = ''; renderMoneyPage(); return page.querySelector('.mp-form [name="date"]')?.focus(); }
        const addSub = event.target.closest('[data-mp-add-sub]');
        if (addSub) { Object.assign(mpState, { subFor: addSub.dataset.mpAddSub, subKind: addSub.dataset.mpKind, subSide: addSub.dataset.mpSide, form: null, formSub: '' }); renderMoneyPage(); return page.querySelector('[data-mp-newsub] [name="name"]')?.focus(); }
        const rename = event.target.closest('[data-mp-rename-open]');
        if (rename) { mpState.renaming = rename.dataset.mpRenameOpen; mpState.renamingKind = rename.closest?.('.mp-box')?.dataset.mpKind || mpState.kind; renderMoneyPage(); const field = page.querySelector('.pp-rename [name="name"]'); field?.focus(); return field?.select?.(); }
        if (event.target.closest('[data-mp-note-cancel]')) { mpState.noteForm = ''; mpState.noteEditing = ''; return renderMoneyPage(); }
        if (event.target.closest('[data-mp-cancel]')) { Object.assign(mpState, { form: null, formSub: '', formSide: '', formKind: '', subFor: '', subSide: '', subKind: '', editing: '', editingKind: '', noteForm: '', noteEditing: '', adding: false, addingKind: '', renaming: '', renamingKind: '' }); return renderMoneyPage(); }
        const cancelWhere = event.target.closest('[data-where-cancel]');
        if (cancelWhere) { const form = cancelWhere.closest('form'); form.elements.newName.value = ''; form.elements.where.selectedIndex = 0; ppWhereChanged(form); return form.elements.where.focus(); }
        const del = event.target.closest('[data-mp-delete]');
        if (del) {
          const item = transactions.find(row => row.id === del.dataset.mpDelete);
          if (!item) return;
          deleteRow({ deleteRow: 'entry', entryId: item.id, month: item.date.slice(0, 7), property: item.property, type: item.type, section: item.section, category: item.category });
          if (!transactions.some(row => row.id === item.id)) { mpState.editing = ''; renderMoneyPage(); renderLedger(); }
        }
      });
      // Right-click adds in the selected hierarchy and changes or deletes entries.
      const menu = () => document.querySelector('#mp-menu');
      const closeMenu = () => { const el = menu(); if (el) { el.hidden = true; el.innerHTML = ''; } };
      let longPressTimer = null;
      let longPressTarget = null;
      let longPressStart = null;
      let longPressActive = false;
      let contextMenuDuringPress = false;
      let suppressTouchClickUntil = 0;
      const LONG_PRESS_DURATION = 800;
      const LONG_PRESS_MOVE_THRESHOLD = 10;
      const cancelLongPress = () => {
        if (longPressTimer) clearTimeout(longPressTimer);
        longPressTimer = null;
        longPressTarget = null;
        longPressStart = null;
        page.classList.remove('mp-touch-pressing');
      };
      const openContextMenu = (event, touch = false) => {
        if (isViewer || event.target.closest('input, select, textarea, form')) return;
        if (event.target.closest('.month-block')) return;
        const boxEl = event.target.closest('.mp-box');
        const emptyArea = event.target.closest('#mp-boxes, #mp-empty');
        if (!boxEl && !emptyArea) return;
        event.preventDefault();
        const subEl = event.target.closest('[data-mp-sub]');
        const rowEl = event.target.closest('.mp-row');
        const noteEl = event.target.closest('[data-mp-note-row]');
        const key = boxEl?.dataset.mpKey || '';
        const sub = subEl && subEl.dataset.mpSub !== window.LedgerBlueprints.DIRECT_SUBSECTION ? subEl.dataset.mpSub : '';
        const kind = boxEl?.dataset.mpKind || 'lent';
        const noteParentId = noteEl?.dataset.mpParent || rowEl?.dataset.mpRow || '';
        const box = boxEl && moneyBoxByKey(kind, key);
        const side = event.target.closest('[data-topic-side]')?.dataset.topicSide || rowEl?.dataset.mpSide || 'debit';
        const item = (act, icon, label, extra = '') => `<button type="button" role="menuitem" data-mp-act="${act}" data-key="${escapeHtml(key)}" data-sub="${escapeHtml(sub)}" data-kind="${kind}" data-side="${side}"${extra}><i class="ti ti-${icon}" aria-hidden="true"></i><span>${escapeHtml(label)}</span></button>`;
        const topicActions = box ? [
          item('topic-state', box.closed ? 'lock-open' : 'lock', box.closed ? 'Reopen topic' : 'Close topic', ` data-closed="${box.closed ? 'true' : 'false'}"`),
          ...(!box.closed ? [item('topic-rename', 'pencil', 'Edit topic name'), item('topic-delete', 'trash', 'Delete topic')] : [])
        ] : [];
        const el = menu();
        el.innerHTML = noteEl
          ? box?.closed ? '' : [
            item('note-add', 'plus', 'Add note', ` data-id="${escapeHtml(noteParentId)}"`),
            item('note-edit', 'pencil', 'Change this note', ` data-id="${escapeHtml(noteEl.dataset.mpNoteRow)}"`),
            item('note-delete', 'trash', 'Delete this note', ` data-id="${escapeHtml(noteEl.dataset.mpNoteRow)}"`)
          ].join('')
          : boxEl ? [
            ...(!box?.closed ? [
              item('entry', 'plus', `Add ${side} entry${sub ? ` to ${sub}` : ''}`),
              item('sub', 'folder-plus', `Add ${side} subsection`)
            ] : []),
            ...(moneyTopicClipboard && !box?.closed ? [item('paste', 'clipboard', `${moneyTopicClipboard.cut ? 'Move' : 'Paste'} ${moneyTopicClipboard.type} here`)] : []),
            ...(rowEl && !box?.closed ? [item('note-add', 'notes', 'Add note', ` data-id="${escapeHtml(rowEl.dataset.mpRow)}"`)] : []),
            ...(rowEl ? [
              item('copy', 'copy', 'Copy entry', ` data-id="${escapeHtml(rowEl.dataset.mpRow)}"`),
              ...(!box?.closed ? [
                item('cut', 'scissors', 'Cut entry', ` data-id="${escapeHtml(rowEl.dataset.mpRow)}"`),
                item('edit', 'pencil', 'Change this entry', ` data-id="${escapeHtml(rowEl.dataset.mpRow)}"`),
                item('delete', 'trash', 'Delete this entry', ` data-id="${escapeHtml(rowEl.dataset.mpRow)}"`)
              ] : [])
            ] : sub ? [
              item('copy', 'copy', `Copy subsection “${sub}”`),
              ...(!box?.closed ? [item('cut', 'scissors', `Cut subsection “${sub}”`)] : [])
            ] : []),
            ...topicActions,
            ...(moneyTopicClipboard?.cut ? [item('cancel-cut', 'x', 'Cancel cut')] : [])
          ].join('') : item('section', 'layout-list', 'Add section');
        el.classList.toggle('is-touch-menu', touch);
        el.style.left = `${Math.max(8, Math.min(event.clientX || 0, (window.innerWidth || 1200) - 230))}px`;
        el.style.top = `${Math.max(8, Math.min(event.clientY || 0, (window.innerHeight || 800) - 240))}px`;
        el.hidden = false;
      };
      page.addEventListener('contextmenu', event => {
        if (longPressTimer || longPressActive) {
          contextMenuDuringPress = Boolean(longPressTimer);
          event.preventDefault();
          return;
        }
        openContextMenu(event);
      });
      page.addEventListener('touchstart', event => {
        cancelLongPress();
        longPressActive = false;
        contextMenuDuringPress = false;
        suppressTouchClickUntil = 0;
        if (isViewer || event.touches?.length > 1) return;
        const target = event.target;
        if (target.closest('input, select, textarea, form') || target.closest('.month-block')) return;
        if (!target.closest('.mp-box') && !target.closest('#mp-boxes, #mp-empty')) return;
        const point = event.touches?.[0] || event.changedTouches?.[0];
        if (!point) return;
        page.classList.add('mp-touch-pressing');
        longPressTarget = target;
        longPressStart = { x: point.pageX, y: point.pageY };
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          longPressActive = true;
          suppressTouchClickUntil = Date.now() + 1200;
          const pressTarget = longPressTarget;
          longPressTarget = null;
          openContextMenu({
            target: pressTarget,
            clientX: point.clientX,
            clientY: point.clientY,
            preventDefault() {}
          }, true);
        }, LONG_PRESS_DURATION);
      }, { passive: true });
      const endLongPress = () => {
        cancelLongPress();
        longPressActive = false;
        contextMenuDuringPress = false;
      };
      const handleTouchCancel = () => {
        if (contextMenuDuringPress) return;
        endLongPress();
      };
      page.addEventListener('touchend', endLongPress);
      page.addEventListener('touchcancel', handleTouchCancel);
      window.addEventListener('pointerup', event => {
        if (event.pointerType !== 'mouse') endLongPress();
      });
      window.addEventListener('pointercancel', handleTouchCancel);
      window.addEventListener('touchmove', event => {
        if (!longPressTimer || !longPressStart) return;
        const point = event.touches?.[0] || event.changedTouches?.[0];
        if (!point || Math.abs(point.pageX - longPressStart.x) > LONG_PRESS_MOVE_THRESHOLD ||
            Math.abs(point.pageY - longPressStart.y) > LONG_PRESS_MOVE_THRESHOLD) cancelLongPress();
      }, { passive: true });
      // Enter goes to the next field of a one-line form, and saves from the last.
      page.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.target.tagName === 'BUTTON') return;
        const form = event.target.closest('form.mp-line, form.mp-row-form, form.pp-rename');
        if (!form) return;
        const fields = [...form.querySelectorAll('input:not([type="hidden"]), select')].filter(field => !field.hidden);
        const at = fields.indexOf(event.target);
        if (at < 0 || at === fields.length - 1) return;      // the last field: the form's own submit saves
        event.preventDefault();
        fields[at + 1].focus();
      });
      page.addEventListener('dblclick', event => {
        const note = event.target.closest('[data-mp-note-row]');
        if (note && !isViewer && !event.target.closest('button, input, form')) {
          mpState.noteForm = note.dataset.mpParent;
          mpState.noteEditing = note.dataset.mpNoteRow;
          mpState.notesOpen[note.dataset.mpParent] = true;
          renderMoneyPage();
          page.querySelector('.mp-note-form [name="description"]')?.focus();
          return;
        }
        const row = event.target.closest('.mp-row.is-editable');
        if (!row || event.target.closest('button, input')) return;
        mpState.editing = row.dataset.mpRow;
        renderMoneyPage();
        page.querySelector('.mp-row-form [name="description"]')?.focus();
      });
      page.addEventListener('change', event => { if (event.target.matches('[name="where"]')) ppWhereChanged(event.target.closest('form')); });
      page.addEventListener('toggle', event => {
        const subsection = event.target.closest('[data-mp-subsection]');
        if (subsection) {
          mpState.subOpen[subsection.dataset.mpSubsection] = subsection.open;
          return;
        }
        const side = event.target.closest('[data-topic-side]');
        if (side) {
          mpState.flowOpen[side.dataset.mpSideKey] = side.open;
          return;
        }
        const card = event.target.closest('[data-mp-card]');
        if (card) mpState.cardOpen[card.dataset.mpCardKey] = card.open;
      }, true);
      page.addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.target;
        const fields = form.elements;
        if (form.matches('[data-mp-note]')) {
          const outcome = moneySaveNote({
            parentId: form.dataset.mpNote, noteId: form.dataset.mpNoteId || '', kind: form.dataset.mpKind || mpState.kind,
            date: fields.date.value, description: fields.description.value, place: fields.place.value, amount: parseAmount(fields.amount.value)
          });
          return outcome.error ? shout(form, outcome.error) : undefined;
        }
        if (form.matches('[data-mp-add]')) {
          const outcome = await moneyAddEntry({ key: form.dataset.mpAdd, date: fields.date.value, description: fields.description.value.trim(), place: fields.place?.value || '', amount: parseAmount(fields.amount.value), choice: form.dataset.mpSub || '', side: form.dataset.mpSide, kind: form.dataset.mpKind || mpState.kind });
          return outcome.error ? shout(form, outcome.error) : done(outcome.message);
        }
        if (form.matches('[data-mp-newsub]')) {
          const outcome = await moneyAddSubsection({ key: form.dataset.mpNewsub, name: fields.name.value, side: form.dataset.mpSide, kind: form.dataset.mpKind || mpState.kind });
          return outcome.error ? shout(form, outcome.error) : done(outcome.message);
        }
        if (form.matches('[data-mp-new]')) {
          const kind = fields.kind.value;
          const mode = kind === 'borrowed' ? 'borrowed' : 'outgoing';
          const outcome = await moneyCreateSection({ property: fields.currency.value, name: fields.name.value, date: mpToday(), kind, mode });
          if (outcome.error) return shout(form, outcome.error);
          await done(outcome.message);
          mpState.form = outcome.key;      // the box is there: its entry form opens, ready for the first entry
          mpState.formKind = kind;
          return renderMoneyPage();
        }
        if (form.matches('[data-mp-edit]')) {
          const outcome = await moneyEdit({ id: form.dataset.mpEdit, date: fields.date.value, description: fields.description.value.trim(), place: fields.place?.value || '', amount: parseAmount(fields.amount.value), side: form.dataset.mpSide, kind: form.dataset.mpKind || mpState.kind });
          return outcome.error ? shout(form, outcome.error) : done(outcome.message);
        }
        if (form.matches('[data-mp-rename]')) {
          const outcome = await moneyRename({ key: form.dataset.mpRename, to: fields.name.value, kind: form.dataset.mpKind || mpState.kind });
          return outcome.error ? shout(form, outcome.error) : done(outcome.message);
        }
        if (form.matches('#topic-close-form')) return saveMoneyTopicClose(form);
      });
      window.addEventListener('popstate', () => { if (!/^#money/.test(location.hash) && moneyPageOpen()) closeMoneyPage({ fromHistory: true }); });
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !moneyPageOpen() || document.querySelector('dialog[open]')) return;
        if (menu() && !menu().hidden) { closeMenu(); return; }
        if (mpState.renaming) { mpState.renaming = ''; mpState.renamingKind = ''; }
        else if (mpState.subFor) { mpState.subFor = ''; mpState.subKind = ''; }
        else if (mpState.noteForm) { mpState.noteForm = ''; mpState.noteEditing = ''; }
        else if (mpState.editing) { mpState.editing = ''; mpState.editingKind = ''; }
        else if (mpState.form) { mpState.form = null; mpState.formSub = ''; mpState.formKind = ''; }
        else if (mpState.adding) { mpState.adding = false; mpState.addingKind = ''; }
        else return;
        event.preventDefault();
        renderMoneyPage();
      });
    }
    // ---- People: one full page, one box per person and currency (like the month boxes) ----------------------------
    // It replaces the ledger on screen (the top bar stays). Each box has, on top, the summary (what I paid, what they paid, the
    // balance) and the payment form; under it every shared entry with that person, mine and theirs together in colour, either
    // by date or with mine first. A payment is worked out by SharedLedger.planPayment (oldest first, see shared-ledger.js);
    // the box shows the dues after it before it is saved, and again, updated, once it is.
    // Which page shows is marked on the top bar: the month icon when the ledger shows, else the icon of the page.
    function markTopBar() {
      const people = Boolean(document.querySelector('#people-page') && !document.querySelector('#people-page').hidden);
      const money = Boolean(document.querySelector('#money-page') && !document.querySelector('#money-page').hidden);
      const groups = groupsPageOpen();
      document.querySelector('#month-button')?.setAttribute('aria-pressed', String(!people && !money && !groups));
      document.querySelector('#people-button')?.setAttribute('aria-pressed', String(people));
      document.querySelector('#money-button')?.setAttribute('aria-pressed', String(money));
      document.querySelector('#groups-button')?.setAttribute('aria-pressed', String(groups));
    }
    const peoplePage = () => document.querySelector('#people-page');
    const peoplePageOpen = () => Boolean(peoplePage() && !peoplePage().hidden);
    const ppState = (() => {
      let order = 'date';
      try { const kept = localStorage.getItem('kajanauday-pp-order'); order = ['split', 'amount-desc', 'amount-asc'].includes(kept) ? kept : 'date'; } catch (error) { /* Newest default. */ }
      return { order, hideSettled: false, open: new Set(), key: null, cap: '', settleOpen: false, ticked: new Set(), adding: '', box: new Map(), activeCount: 0, editing: '', notesOpen: new Set(), noteEdit: '', focusSid: '', renaming: '' };
    })();
    async function openSharedPanel(key = null, { push = true } = {}) {
      try {
        if (!peoplePageOpen()) showToast('Loading the shared report…');
        await store.loadSharedReport();
      } catch (error) {
        return showToast('Could not load the shared report yet. Try again.');
      }
      if (key) { ppState.key = key; ppState.box.set(key, true); document.querySelector('#pp-settle-form').dataset.dir = ''; }
      if (moneyPageOpen()) closeMoneyPage({ fromHistory: true });
      if (groupsPageOpen()) closeGroupsPage({ fromHistory: true });
      document.querySelector('#ledger').hidden = true;
      peoplePage().hidden = false;
      markTopBar();
      renderSharedPanel();
      // Coming from the circle on an entry: go to that entry's row, in its running box or in its settled box, and mark it for a moment.
      const target = ppState.focusSid ? [...peoplePage().querySelectorAll('.pp-row')].find(row => row.dataset.sid === ppState.focusSid) : null;
      ppState.focusSid = '';
      if (target) {
        target.classList.add('is-pinged-row');
        target.scrollIntoView({ block: 'center' });
        setTimeout(() => target.classList.remove('is-pinged-row'), 2200);
      }
      const box = !target && key ? [...peoplePage().querySelectorAll('.pp-box:not(.is-settled)')].find(node => node.dataset.person === key) : null;
      if (box) { box.scrollIntoView({ block: 'start' }); box.classList.add('is-pinged'); setTimeout(() => box.classList.remove('is-pinged'), 1600); } else if (!target) window.scrollTo(0, 0);
      if (push && !/^#people/.test(location.hash)) history.pushState(null, '', '#people');
    }
    function closePeoplePage({ fromHistory = false } = {}) {
      if (!peoplePageOpen()) return;
      peoplePage().hidden = true;
      ppState.settleOpen = false;
      document.querySelector('#ledger').hidden = false;
      markTopBar();
      if (!fromHistory && /^#people/.test(location.hash)) history.back();
    }
    const openPeopleDialog = () => (peoplePageOpen() ? closePeoplePage() : openSharedPanel());
    const ppDay = date => { const [y, m, d] = String(date).split('-'); return !y || !m || !d ? String(date || '') : d === '00' ? '—' : `${d}.${m}.${y.slice(-2)}`; };
    // One shared entry as one compact line: the date, the description with a small mark for the split, and the share still due.
    // Who paid is the colour bar on the left (green mine, red theirs); the cost and the people are in the tooltip.
    // The mark is the other person's part as a percentage (50% half each, 0% all mine, 100% all theirs), kept faint beside the description.
    function sharedEntryRow(entry, owed, name, property, editable = false) {
      const money = minor => sharedMoney(minor, property);
      const parts = SharedLedger.split(entry);
      const mine = entry.paidBy !== 'friend';
      const due = mine ? parts.friendShare : parts.myShare;
      const his = Number(entry.hisPct);
      const mark = [`${his}%`, his === 50 ? 'Half each' : his === 0 ? 'All mine: nothing to share' : his === 100 ? `All ${name}’s` : `${name}’s part is ${his}%`];
      const settled = owed === 0;
      const note = '';   // no paid statuses on a row: it records its share, and the summary says where things stand
      const tip = `${mine ? 'I paid' : `${name} paid`} ${money(parts.cost)} · ${mark[1]}${editable ? ' · double-click to edit' : ''}`;
      return `<div class="pp-row ${mine ? 'is-mine' : 'is-theirs'}${settled && !editable ? ' is-settled' : ''}${editable ? ' is-editable' : ''}" data-sid="${escapeHtml(entry.id)}" data-note="${escapeHtml(note)}" title="${escapeHtml(tip)}">
        <time class="pp-date" datetime="${escapeHtml(entry.date)}">${escapeHtml(ppDay(entry.date))}</time>
        <span class="pp-what"><b>${escapeHtml(entry.description)}</b>${entry.place ? `<em class="pp-comment" title="${escapeHtml(entry.place)}">${escapeHtml(entry.place)}</em>` : ''}<i class="pp-split" aria-label="${escapeHtml(mark[1])}">${escapeHtml(mark[0])}</i>${entry.notes?.length || entry.about || editable ? `<button type="button" class="pp-notes-btn${entry.notes?.length || entry.about ? ' has-some' : ''}" data-notes-toggle="${escapeHtml(entry.id)}" aria-expanded="${ppState.notesOpen.has(entry.id)}" aria-label="Notes and description of ${escapeHtml(entry.description)}" title="${escapeHtml(entry.about ? `${entry.about}` : 'Notes and description')}"><i class="ti ti-${entry.about && !entry.notes?.length ? 'info-circle' : 'notes'}" aria-hidden="true"></i>${entry.notes?.length ? `<span>${entry.notes.length}</span>` : ''}</button>` : ''}</span>
        <span class="pp-due"><small class="pp-left">${note}</small><b>${money(due)}</b></span></div>`;
    }
    // Every settlement with one person, newest first: the date, who paid whom and how much, each item it cleared with the
    // amount applied to it, and what went to or came from the buffer or was let go.
    function settlementsHtml(settles, entries, name, property, withUndo) {
      const money = minor => sharedMoney(minor, property);
      const describe = sid => entries.find(entry => entry.id === sid)?.description || 'an item no longer shared';
      return settles.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).map(settle => {
        const paid = settle.cash > 0 ? `${escapeHtml(name)} paid you` : settle.cash < 0 ? `You paid ${escapeHtml(name)}` : 'No money moved';
        const covers = settle.items.map(item => `${escapeHtml(describe(item.to))} (${money(item.a)})`).join(', ');
        const letGo = settle.forgiven ? ` · ${money(Math.abs(settle.forgiven))} let go (${settle.treatment === 'none' ? 'left out' : settle.treatment === 'expense' ? 'counted as expense' : 'counted as income'})` : '';
        const buffer = settle.credit ? ` · buffer ${settle.credit > 0 ? '+' : '−'}${money(settle.credit)}` : '';
        return `<li><span>${escapeHtml(settle.date)}</span> <b class="${settle.cash >= 0 ? 'income' : 'expense'}">${settle.cash >= 0 ? '+' : '−'} ${money(settle.cash)}</b> <em class="shared-hist-who">${paid}</em><small>${covers ? `Cleared ${covers}` : 'Kept in buffer'}${buffer}${letGo}${settle.note ? ` · ${escapeHtml(settle.note)}` : ''}</small>${withUndo && settle.cash && !settle.via && !transactions.some(row => row.cleared?.id === settle.id) ? ` <button type="button" class="shared-undo" data-record-settle="${escapeHtml(settle.id)}" title="This payment is not in the ledger yet: add it to the REPAYMENTS subsection of its month">Add to REPAYMENTS</button>` : ''}${withUndo ? ` <button type="button" class="shared-undo" data-undo-settle="${escapeHtml(settle.id)}" title="Take this settlement back: the items it paid become open again">Undo</button>` : ''}</li>`;
      }).join('') || '<li class="shared-none">No settlements yet.</li>';
    }
    // The People page reads the stored shared report (sharedReport/<currency>/<person>, see SharedLedger.report and
    // ExpenseStore.loadSharedReport) and works nothing out when it opens: these turn a stored report back into the shapes the
    // boxes draw. Only what is typed into the payment panel is planned live, for that one person.
    function ppBundle({ property, name, node }) {
      const entries = (node.entries || []).map(row => ({ id: row.id, amount: row.amount, paidBy: row.paidBy, hisPct: row.hisPct, shared: true, date: row.date, description: row.description, property, with: name, owed: Number(row.owed) || 0, paid: Number(row.paid) || 0, closedBy: row.closedBy || '', place: row.place || '', about: row.about || '', notes: row.notes || [] }));
      const open = (direction, mineSide) => entries.filter(entry => (entry.paidBy !== 'friend') === mineSide && entry.owed > 0).map(entry => ({ id: entry.id, entry, owed: entry.owed, direction, settled: false }));
      const settles = (node.settles || []).map(settle => ({ ...settle, items: settle.items || [] }));
      return {
        entries, settles,
        pending: { receivable: open('friend-owes-me', true), payable: open('i-owe-friend', false), receivableTotal: node.receivableTotal || 0, payableTotal: node.payableTotal || 0, net: node.net || 0, buffer: node.buffer || 0, overall: node.overall || 0, auto: [], from: [] }
      };
    }
    const ppBundleFor = (property, name) => {
      const node = store.sharedReports?.get(store.reportKeyOf(property, name));
      return node ? ppBundle({ property, name, node }) : { entries: [], settles: [], pending: { receivable: [], payable: [], receivableTotal: 0, payableTotal: 0, net: 0, buffer: 0, overall: 0, auto: [], from: [] } };
    };
    // The settled boxes of a person, as stored: one per settlement that finished entries, with those entries and the payments
    // that touched them. `moved` is what those payments came to, from my side: + they paid me, − I paid them.
    function ppClosed(bundle, node) {
      return (node.closed || []).map(item => {
        const entries = bundle.entries.filter(entry => entry.closedBy === item.id);
        const ids = new Set(entries.map(entry => entry.id));
        return { ...item, entries, settles: bundle.settles.filter(settle => settle.items.some(row => ids.has(row.to))), moved: item.moved || 0 };
      });
    }
    function renderSharedPanel() {
      const people = store.sharedReportPeople().map(person => {
        const bundle = ppBundle(person);
        return { ...person, key: sharedKeyOf(person.property, person.name), bundle, closed: ppClosed(bundle, person.node) };
      });
      // A running box while anything is open (or money is held ahead); each settlement that finished entries is a capsule.
      // What is in a running box: everything not closed that is open or has been paid on. (Items paid in full stay here, marked paid, until
      // you close permanently; only then do they become a capsule.)
      const runningOf = person => person.bundle.entries.filter(entry => !entry.closedBy && (entry.owed > 0 || entry.paid > 0));
      const active = people.filter(person => runningOf(person).length || person.bundle.pending.buffer !== 0);
      const capsules = people.flatMap(person => person.closed.map(item => ({ person, series: item })));
      document.querySelector('#pp-empty').hidden = people.length > 0;
      document.querySelectorAll('[data-pp-order]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.ppOrder === ppState.order)));
      if (!active.some(person => person.key === ppState.key)) ppState.key = active[0]?.key || null;
      renderSettlePanel(active);
      const host = document.querySelector('#pp-boxes');
      // One running settlement opens by default; with several they are all wrapped into capsules and you open the one you want to
      // work with. A click wraps an open one back into a capsule (what you chose is remembered in ppState.box).
      ppState.activeCount = active.length;
      const isOpen = person => ppState.adding === person.key || (ppState.box.has(person.key) ? ppState.box.get(person.key) : active.length === 1);
      const opened = active.filter(isOpen);
      host.classList.toggle('is-single', opened.length === 1);
      host.innerHTML = opened.map(person => sharedBoxHtml(person, { entries: runningOf(person), series: [] })).join('');
      const caps = document.querySelector('#pp-run-caps');
      caps.innerHTML = active.filter(person => !isOpen(person)).map(person => {
        const { overall, receivable, payable } = person.bundle.pending;
        const count = receivable.length + payable.length;
        const money = sharedMoney(Math.abs(overall), person.property);
        return `<button type="button" role="listitem" class="pp-run-cap ${regions[person.property]?.color || ''}" data-box-toggle="${escapeHtml(person.key)}" aria-expanded="false" title="${escapeHtml(`Open ${person.name}: ${count} open item${count === 1 ? '' : 's'}`)}"><b>${escapeHtml(person.name)}</b><small>${escapeHtml(regions[person.property]?.code || person.property)}</small><span class="${overall > 0 ? 'is-in' : overall < 0 ? 'is-out' : ''}">${overall === 0 ? '0' : `${overall > 0 ? '+' : '−'}${money}`}</span><em>${count}</em><i class="ti ti-chevron-down" aria-hidden="true"></i></button>`;
      }).join('');
      const newHost = document.querySelector('#pp-new');
      newHost.innerHTML = !isViewer && ppState.adding === '__new__' ? ppNewPaneHtml() : '';
      document.querySelector('#pp-new-btn').hidden = isViewer;
      document.querySelector('#pp-new-btn').setAttribute('aria-expanded', String(ppState.adding === '__new__'));
      [host, newHost].forEach(area => area.querySelectorAll('.pp-add').forEach(ppMountWheels));
      renderSettledTable(capsules);
      sharedRecalc();
    }
    // The one settlement panel at the top: it works on whichever person is chosen in it (or with "Settle…" on a box).
    function renderSettlePanel(active) {
      const panel = document.querySelector('#pp-settle');
      const form = document.querySelector('#pp-settle-form');
      panel.hidden = isViewer || !active.length || !ppState.settleOpen;
      if (panel.hidden) return;
      const code = property => regions[property]?.code || property;
      form.elements.who.innerHTML = active.map(person => `<option value="${escapeHtml(person.key)}"${person.key === ppState.key ? ' selected' : ''}>${escapeHtml(person.name)} · ${escapeHtml(code(person.property))}</option>`).join('');
      form.dataset.person = ppState.key;
      const person = active.find(item => item.key === ppState.key);
      const { property, name } = person;
      const { overall, buffer: held, receivable, payable } = person.bundle.pending;
      const money = minor => sharedMoney(Math.abs(minor), property);
      const say = overall === 0 ? 'All square' : overall > 0 ? `${escapeHtml(name)} owes you ${money(overall)}` : `You owe ${escapeHtml(name)} ${money(overall)}`;
      document.querySelector('#pp-settle-say').innerHTML = `<strong class="${overall > 0 ? 'is-in' : overall < 0 ? 'is-out' : ''}">${say}</strong>${held ? `<small>${held > 0 ? `${escapeHtml(name)} paid ${money(held)} ahead` : `I paid ${money(held)} ahead`}</small>` : ''}
        ${receivable.length || payable.length ? `<button type="button" class="quiet-button" data-balance-fill="${overall >= 0 ? 'in' : 'out'}" data-balance-amount="${overall === 0 ? '' : (Math.abs(overall) / 100).toFixed(2)}">${overall === 0 ? 'Settle all (they cancel out)' : 'Pay the full balance'}</button>` : ''}`;
      form.elements.dir.options[0].textContent = `${name} paid me`;
      form.elements.dir.options[1].textContent = `I paid ${name}`;
      // The open expenses to tick: what is ticked is settled together, as one group, and becomes one settled box.
      const open = [...receivable, ...payable].sort((x, y) => String(y.entry.date).localeCompare(String(x.entry.date)) || String(y.id).localeCompare(String(x.id)));
      [...ppState.ticked].forEach(id => { if (!open.some(row => row.id === id)) ppState.ticked.delete(id); });
      // Two lists, ticked separately: what I owe them (their expenses) and what they owe me (mine). Tick what is settled now, and tick
      // anything owed the other way that you also want counted in it: the settlement is the difference. Nothing is netted unless ticked.
      const sideRows = direction => open.filter(row => row.direction === direction);
      const sideHtml = (title, hint, direction) => {
        const rows = sideRows(direction);
        if (!rows.length) return '';
        const all = rows.every(row => ppState.ticked.has(row.id));
        return `<div class="pp-pick-head ${direction === 'friend-owes-me' ? 'is-mine' : 'is-theirs'}"><span><b>${title}</b><small>${hint}</small></span><em class="pp-pick-sum" data-sum-for="${direction}"></em><label class="pp-pick-all"><input type="checkbox" data-pick-all="${direction}"${all ? ' checked' : ''}> All</label></div>`
          + rows.map(row => `<label class="pp-pick ${row.direction === 'friend-owes-me' ? 'is-mine' : 'is-theirs'}"><input type="checkbox" name="pick" data-dir="${row.direction}" value="${escapeHtml(row.id)}"${ppState.ticked.has(row.id) ? ' checked' : ''}><time>${escapeHtml(ppDay(row.entry.date))}</time><span>${escapeHtml(row.entry.description)}</span><b>${money(row.owed)}</b></label>`).join('');
      };
      document.querySelector('#pp-settle-items').innerHTML = `<p class="pp-pick-hint">Tick what you settle now. Tick the other list too to count it in this settlement (the final amount is the difference). Nothing is netted unless you tick it. For a part payment, tick nothing and just type the amount: it pays the oldest first.</p>`
        + sideHtml('I owe them', 'their expenses', 'i-owe-friend') + sideHtml('They owe me', 'my expenses', 'friend-owes-me');
      if (!form.elements.date.value) {
        const now = new Date();
        form.elements.date.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      }
    }
    // What is ticked sets the amount and the direction (unless the amount was typed by hand): the net of the ticked expenses.
    function sharedFillFromTicks(form) {
      if (form.dataset.amt === '1') return;
      const { bundle } = sharedPlan(form);
      const open = [...bundle.pending.receivable, ...bundle.pending.payable].filter(row => ppState.ticked.has(row.id));
      const net = open.reduce((sum, row) => sum + (row.direction === 'friend-owes-me' ? row.owed : -row.owed), 0);
      form.elements.amount.value = open.length && net !== 0 ? (Math.abs(net) / 100).toFixed(2) : '';
      if (open.length) form.elements.dir.value = net < 0 ? 'out' : 'in';
    }
    // One person's box, the same for a running series and a settled one. Running: the summary, the balance and a Settle… button
    // (payment is made in the panel above). Settled (`readonly`): the same box with the settled amount first, a balance of 0
    // and nothing to edit.
    function sharedBoxHtml(person, { entries, series, readonly = false }) {
      const { property, name } = person;
      const { pending } = person.bundle;
      const ids = new Set(entries.map(entry => entry.id));
      const money = minor => sharedMoney(Math.abs(minor), property);
      const overall = readonly ? 0 : pending.overall;
      const held = readonly ? 0 : pending.buffer;
      const openBy = new Map(readonly ? [] : [...pending.receivable, ...pending.payable].map(row => [row.id, row.owed]));
      // The header says what each of us has put in. Mine: their part of what I paid, plus any cash I gave them. Theirs: my part of what they paid, plus
      // any cash they gave me. The balance is the difference, so the figures add up. (Cash is read from the payments that touched what is in this box.)
      const idsHere = new Set(entries.map(entry => entry.id));
      const boxSettles = readonly ? series[0].settles : person.bundle.settles.filter(settle => (settle.items || []).some(item => idsHere.has(item.to)));
      const cashIGave = boxSettles.reduce((sum, settle) => sum + (Number(settle.cash) < 0 ? -Number(settle.cash) : 0), 0);
      const cashTheyGave = boxSettles.reduce((sum, settle) => sum + (Number(settle.cash) > 0 ? Number(settle.cash) : 0), 0);
      const sharesMine = entries.filter(entry => entry.paidBy !== 'friend').reduce((sum, entry) => sum + SharedLedger.split(entry).friendShare, 0);
      const sharesTheirs = entries.filter(entry => entry.paidBy === 'friend').reduce((sum, entry) => sum + SharedLedger.split(entry).myShare, 0);
      const paidByMe = sharesMine + cashIGave;
      const paidByThem = sharesTheirs + cashTheyGave;
      const moved = readonly ? series[0].moved : 0;
      const word = moved > 0 ? 'from' : moved < 0 ? 'to' : 'with';
      const tone = overall > 0 ? 'is-in' : overall < 0 ? 'is-out' : '';
      const say = readonly ? `Settled ${word} ${escapeHtml(name)}` : overall === 0 ? 'All square' : overall > 0 ? `${escapeHtml(name)} owes you ${money(overall)}` : `You owe ${escapeHtml(name)} ${money(overall)}`;
      const keyAttr = escapeHtml(person.key);
      // A running box shows every payment that reached something still open (a part payment, even one that also finished an older item, which
      // then sits in a settled box too): each one a row of its own with its parts, so a "settle only" payment is always on the page.
      const runningPayments = readonly ? [] : boxSettles;
      const paid = ppPaymentRows(readonly ? series[0].settles : runningPayments, person.bundle.entries, name, property);
      // Money held ahead (an earlier payment that cleared less than was paid, or one made on an entry that was then removed, shared with someone else
      // or changed) is said above the list, with where it came from. It is not an expense: it comes off the next settlement.
      const heldBy = !readonly && held ? person.bundle.settles.filter(settle => Number(settle.credit)).sort((a, b) => String(b.date).localeCompare(String(a.date))) : null;
      const heldHtml = heldBy ? `<div class="pp-held"><p><b>${held < 0 ? `You paid ${escapeHtml(name)} ${money(held)} ahead` : `${escapeHtml(name)} paid you ${money(held)} ahead`}.</b> It is not an expense: it is money already given that no open item uses, and it comes off your next settlement with them.</p>
        <ul>${heldBy.map(settle => `<li><time>${escapeHtml(ppDay(settle.date))}</time><span>${escapeHtml(settle.note || settle.name || 'A payment')}</span><b>${money(settle.credit)}</b></li>`).join('')}</ul>
        ${isViewer ? '' : `<button type="button" class="quiet-button" data-held-clear="${keyAttr}" title="Remove the held amount">Clear it…</button>`}</div>` : '';
      const entryList = entries.length ? sharedEntryList(entries, openBy, name, property, false, !readonly && !isViewer) : (heldBy ? '' : '<p class="pp-none">Nothing open.</p>');
      const list = heldHtml + entryList;
      // Everything is paid but nothing is closed yet: offer to close it (it becomes a capsule), without needing a payment.
      const canClose = !readonly && !isViewer && entries.length > 0 && !entries.some(entry => entry.owed > 0) && !held;
      const settledSpan = readonly ? `<span class="settled-amount" title="Settled: what the payments came to">${moved ? `${moved > 0 ? '+' : '−'}${money(moved)}` : '0'}</span>` : '';
      return `<section class="ledger-panel ${regions[property]?.color || ''} pp-box${readonly ? ' is-settled' : ''}${!readonly && person.key === ppState.key && !isViewer ? ' is-selected' : ''}" data-person="${keyAttr}"${readonly && series[0].colour ? ` style="--accent:${escapeHtml(SharedLedger.fixedColour(series[0].colour, series[0].id))}"` : ''}>
        <header class="ledger-panel-head">
          ${readonly ? '' : `<button type="button" class="icon-button pp-wrap-btn" data-box-toggle="${keyAttr}" aria-expanded="true" aria-label="Wrap ${escapeHtml(name)} into a capsule" title="Wrap into a capsule"><i class="ti ti-chevron-down" aria-hidden="true"></i></button>`}
          ${!isViewer && ppState.renaming === person.key ? `<form class="pp-rename" data-rename-for="${keyAttr}" novalidate><input name="name" maxlength="30" autocomplete="off" list="pp-names-rename" value="${escapeHtml(name)}" aria-label="New name"><button type="submit" class="primary-button pp-add-go" aria-label="Save the name"><i class="ti ti-check" aria-hidden="true"></i></button><button type="button" class="icon-button" data-rename-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button><datalist id="pp-names-rename">${[...new Set(store.sharedReportPeople().map(item => item.name))].filter(item => item !== name).map(item => `<option value="${escapeHtml(item)}"></option>`).join('')}</datalist></form>` : `<h3>${escapeHtml(name)} <small>${escapeHtml(regions[property]?.code || property)}</small>${isViewer ? '' : `<button type="button" class="pp-name-pen" data-rename-open="${keyAttr}" aria-label="Change the name ${escapeHtml(name)}" title="Change the name (for every currency)"><i class="ti ti-pencil" aria-hidden="true"></i></button>`}${readonly ? ' <span class="pp-lock" title="Settled: the entries cannot be changed"><i class="ti ti-lock" aria-hidden="true"></i></span>' : ''}</h3>`}
          ${readonly ? `<span class="pp-settled-on" title="The day this was settled">Settled ${escapeHtml(ppDay(series[0].last))}</span>` : ''}
          ${readonly && !isViewer ? `<button type="button" class="quiet-button pp-reopen-btn" data-reopen-capsule="${escapeHtml(series[0].id)}" title="Take this capsule apart: its items go back to the running box, still marked paid"><i class="ti ti-lock-open" aria-hidden="true"></i> Reopen</button>` : ''}
          ${isViewer || readonly ? '' : `<button type="button" class="quiet-button pp-settle-btn" data-settle-pick="${keyAttr}"><i class="ti ti-cash" aria-hidden="true"></i> Settle</button>`}
          ${canClose ? `<button type="button" class="quiet-button pp-close-btn" data-close-box="${keyAttr}" title="Everything here is paid: close it permanently, as a settled capsule"><i class="ti ti-lock" aria-hidden="true"></i> Close</button>` : ''}
          ${isViewer || readonly ? '' : `<button type="button" class="icon-button pp-add-btn" data-add-open="${keyAttr}" aria-expanded="${ppState.adding === person.key}" aria-label="Add a shared expense with ${escapeHtml(name)}" title="Add a shared expense"><i class="ti ti-plus" aria-hidden="true"></i></button>`}
          <div class="ledger-totals pp-totals">
            ${settledSpan}
            <span class="income" title="${escapeHtml(`What I put in: ${money(sharesMine)} (${name}’s part of what I paid)${cashIGave ? ` + ${money(cashIGave)} I paid to ${name}` : ''}`)}">${money(paidByMe)}</span>
            <span class="expense group-start" title="${escapeHtml(`What ${name} put in: ${money(sharesTheirs)} (my part of what ${name} paid)${cashTheyGave ? ` + ${money(cashTheyGave)} paid to me` : ''}`)}">${money(paidByThem)}</span>
          </div>
          <span class="pp-bal balance ${tone}" title="${escapeHtml(readonly ? 'Balance: nothing open' : `Balance: ${overall === 0 ? 'nothing open' : overall > 0 ? `${name} owes me` : `I owe ${name}`}. ${money(pending.receivableTotal)} they owe me − ${money(pending.payableTotal)} I owe them${held ? (held > 0 ? ` − ${money(held)} paid ahead by ${name}` : ` + ${money(held)} I paid ahead`) : ''}`)}">${overall === 0 ? '0' : `${overall > 0 ? '+' : '−'}${money(overall)}`}</span>
        </header>
        <p class="pp-summary">I put <b>${money(paidByMe)}</b>${cashIGave ? ` <em>(${money(sharesMine)} on my expenses + ${money(cashIGave)} paid to ${escapeHtml(name)})</em>` : ''} · ${escapeHtml(name)} put <b>${money(paidByThem)}</b>${cashTheyGave ? ` <em>(${money(sharesTheirs)} on ${escapeHtml(name)}’s expenses + ${money(cashTheyGave)} paid to me)</em>` : ''} · ${readonly ? 'settled' : say}</p>
        ${!readonly && !isViewer && ppState.adding === person.key ? ppAddPaneHtml(person) : ''}
        <div class="pp-list">${paid.html}${list}</div>
      </section>`;
    }
    // ---- Adding a shared expense from here: the "+" on a box ------------------------------------------------------------
    // A compact form. The date is three looping wheels (day, month, year; scroll or drag, only the numbers show), who paid is an
    // I | THEY toggle, and the section is chosen from the month's expense sections or made new on the spot. It adds the entry
    // there as an ordinary expense marked as shared with this box's person: so it shows in that month's box and, once the stored
    // report is rebuilt, in this box.
    const NEW_SECTION = '__new__';
    // The months this currency is active in, newest first: [{ year, monthIndex, key }].
    const ppMonthsFor = property => store.yearIds().map(Number).sort((a, b) => b - a).flatMap(year => Array.from({ length: 12 }, (_, index) => 11 - index)
      .filter(monthIndex => store.monthSetup(year, monthIndex)[property]?.active).map(monthIndex => ({ year, monthIndex, key: keyOf(year, monthIndex) })));
    // The expense sections of a month with their subsections, as the options of one list, and a last option to make a new one.
    function ppWhereOptions(property, monthKey) {
      const [year, monthIndex] = yearMonthOf(monthKey);
      const groups = store.sections(year, monthIndex, property).filter(section => section.type === 'expense' && !section.closed && section.subsections?.length);
      return groups.map(section => `<optgroup label="${escapeHtml(section.name)}">${section.subsections.map(sub => `<option value="${escapeHtml(`${section.name}\u0001${sub}`)}">${escapeHtml(section.name)} › ${escapeHtml(sub)}</option>`).join('')}</optgroup>`).join('')
        + `<option value="${NEW_SECTION}">＋ New section…</option>`;
    }
    // Choosing "New section…" turns the list into a text input on the same line, with a cross at its end to go back to the list.
    // It takes "Section › Subsection"; one name alone is used for both.
    function ppWhereChanged(form) {
      const isNew = form.elements.where.value === NEW_SECTION;
      form.elements.where.hidden = isNew;
      form.elements.newName.hidden = !isNew;
      form.querySelector('[data-where-cancel]').hidden = !isNew || form.elements.where.options.length < 2;   // nothing to go back to
      if (isNew && document.activeElement !== form.elements.newName) form.elements.newName.focus();
    }
    // One looping wheel: a single number shows, and scrolling (or dragging, or the arrow keys) steps it up or down. The list is laid out
    // three times and put back in the middle copy after every stop, so it never ends. Fewer than three values do not loop.
    function ppWheel(host, { label = String, onChange = () => {} }) {
      const H = 28;
      host.innerHTML = '<div class="pp-wheel-track" tabindex="0" role="listbox"></div>';
      const track = host.firstElementChild;
      let list = [];
      let current = null;
      let loop = false;
      let timer = 0;
      const place = () => { track.scrollTop = (loop ? list.length + list.indexOf(current) : list.indexOf(current)) * H; };
      const build = (values, value) => {
        list = values;
        loop = list.length >= 3;
        current = list.includes(value) ? value : list[0];
        const cells = loop ? [...list, ...list, ...list] : list;
        track.innerHTML = cells.map(item => `<div class="pp-wheel-item">${escapeHtml(label(item))}</div>`).join('');
        place();
      };
      const settle = () => {
        const top = Math.round(track.scrollTop / H);
        const index = loop ? ((top % list.length) + list.length) % list.length : Math.min(list.length - 1, Math.max(0, top));
        const next = list[index];
        const changed = next !== current;
        current = next;
        place();
        if (changed) onChange(current);
      };
      const step = by => {
        const index = list.indexOf(current) + by;
        const next = loop ? list[((index % list.length) + list.length) % list.length] : list[Math.min(list.length - 1, Math.max(0, index))];
        if (next === current) return;
        current = next;
        place();
        onChange(current);
      };
      track.addEventListener('scroll', () => { clearTimeout(timer); timer = setTimeout(settle, 110); });
      track.addEventListener('keydown', event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        step(event.key === 'ArrowUp' ? -1 : 1);
      });
      // A mouse drags it like a finger does.
      let drag = null;
      track.addEventListener('pointerdown', event => { if (event.pointerType === 'mouse') { drag = { y: event.clientY, top: track.scrollTop }; track.setPointerCapture(event.pointerId); } });
      track.addEventListener('pointermove', event => { if (drag) track.scrollTop = drag.top - (event.clientY - drag.y); });
      ['pointerup', 'pointercancel'].forEach(name => track.addEventListener(name, () => { if (drag) { drag = null; settle(); } }));
      host._wheel = { set: build, value: () => current };
      return host._wheel;
    }
    // Who and which currency an add pane is for: fixed on a person's box, chosen in the pane opened with the page's "+".
    const ppAddTarget = form => (form.dataset.addFor ? sharedParse(form.dataset.addFor) : { property: form.elements.currency.value, name: form.elements.with.value.trim() });
    // The page's "+": the same pane with a currency list and a person field (suggestions are the people already here).
    function ppNewPaneHtml() {
      const names = [...new Set(store.sharedReportPeople().map(person => person.name))];
      const options = Object.entries(regions).sort((a, b) => (a[1].order ?? 0) - (b[1].order ?? 0)).map(([key, region]) => `<option value="${escapeHtml(key)}">${escapeHtml(region.code || key)}</option>`).join('');
      const extra = `<div class="pp-add-row pp-add-who"><select name="currency" aria-label="Currency">${options}</select><input name="with" list="pp-names" maxlength="30" autocomplete="off" placeholder="Shared with (name)" aria-label="Shared with"><datalist id="pp-names">${names.map(name => `<option value="${escapeHtml(name)}"></option>`).join('')}</datalist></div>`;
      return `<section class="ledger-panel pp-box pp-newbox"><header class="ledger-panel-head"><h3>New shared expense</h3></header>${ppAddPaneHtml({ key: '', name: 'They' }, extra)}</section>`;
    }
    function ppAddPaneHtml(person, extra = '') {
      const { name } = person;
      return `<form class="pp-add" data-add-for="${escapeHtml(person.key)}" novalidate>${extra}
        <div class="pp-add-row pp-add-top">
          <div class="pp-wheel is-day" data-wheel="day" role="spinbutton" aria-label="Day"></div>
          <div class="pp-wheel is-month" data-wheel="month" role="spinbutton" aria-label="Month"></div>
          <div class="pp-wheel is-year" data-wheel="year" role="spinbutton" aria-label="Year"></div>
          <div class="pp-toggle" role="group" aria-label="Who paid"><button type="button" data-by="me" aria-pressed="true" title="I paid">I</button><button type="button" data-by="friend" aria-pressed="false" title="${escapeHtml(name)} paid">THEY</button></div>
          <label class="pp-his" title="${escapeHtml(name)}’s part, in %"><input name="his" type="number" min="0" max="100" step="1" inputmode="numeric" value="50" aria-label="${escapeHtml(name)}’s part in percent">%</label>
          <span class="pp-where"><select name="where" aria-label="Section and subsection"></select><input name="newName" maxlength="70" autocomplete="off" placeholder="New section › subsection" aria-label="New section and subsection" hidden><button type="button" class="pp-where-x" data-where-cancel aria-label="Cancel the new section" title="Cancel" hidden><i class="ti ti-x" aria-hidden="true"></i></button></span>
        </div>
        <input type="hidden" name="day"><input type="hidden" name="month"><input type="hidden" name="by" value="me">
        <div class="pp-add-row">
          <input name="description" maxlength="80" autocomplete="off" placeholder="Description" aria-label="Description">
          <input name="place" maxlength="60" autocomplete="off" placeholder="Comment" aria-label="Comment">
          <input name="amount" type="text" inputmode="decimal" autocomplete="off" placeholder="Amount" aria-label="Amount">
          <button type="submit" class="primary-button pp-add-go" aria-label="Add"><i class="ti ti-check" aria-hidden="true"></i></button>
          <button type="button" class="icon-button" data-add-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
        </div>
        <p class="settings-error" role="alert" hidden></p>
      </form>`;
    }
    // Brings the wheels of a freshly drawn pane to life: the years and months this currency has, the days of the chosen month, the
    // current month chosen, and the section list for it.
    function ppMountWheels(form) {
      const { property } = ppAddTarget(form);
      const months = ppMonthsFor(property);
      const where = form.elements.where;
      form.querySelectorAll('.pp-wheel').forEach(wheel => { wheel.hidden = false; });
      if (!months.length) { where.innerHTML = '<option value="">No month is set up for this currency</option>'; form.querySelectorAll('.pp-wheel').forEach(wheel => { wheel.hidden = true; }); return; }
      const now = new Date();
      const start = months.find(item => item.key === keyOf(now.getFullYear(), now.getMonth())) || months[0];
      const pad = value => String(value).padStart(2, '0');
      const monthsOf = year => months.filter(item => item.year === year).map(item => item.monthIndex + 1).sort((a, b) => a - b);
      const daysOf = (year, month) => Array.from({ length: new Date(year, month, 0).getDate() + 1 }, (_, day) => day);   // 0 is "no day"
      const at = { year: start.year, month: start.monthIndex + 1, day: start.key === keyOf(now.getFullYear(), now.getMonth()) ? now.getDate() : 1 };
      const wheel = name => form.querySelector(`[data-wheel="${name}"]`);
      const closest = (list, value) => list.reduce((best, item) => (Math.abs(item - value) < Math.abs(best - value) ? item : best), list[0]);
      let lastKey = '';
      const sync = () => {
        const key = keyOf(at.year, at.month - 1);
        form.elements.month.value = key;
        form.elements.day.value = String(at.day);
        if (key !== lastKey) { lastKey = key; where.innerHTML = ppWhereOptions(property, key); ppWhereChanged(form); }
      };
      const rebuildDays = () => { at.day = Math.min(at.day, daysOf(at.year, at.month).length - 1); wheel('day')._wheel.set(daysOf(at.year, at.month), at.day); };
      const rebuildMonths = () => { const list = monthsOf(at.year); at.month = closest(list, at.month); wheel('month')._wheel.set(list, at.month); rebuildDays(); };
      ppWheel(wheel('day'), { label: String, onChange: value => { at.day = value; sync(); } });
      ppWheel(wheel('month'), { label: pad, onChange: value => { at.month = value; rebuildDays(); sync(); } });
      ppWheel(wheel('year'), { label: String, onChange: value => { at.year = value; rebuildMonths(); sync(); } });
      wheel('year')._wheel.set([...new Set(months.map(item => item.year))].sort((a, b) => a - b), at.year);
      wheel('month')._wheel.set(monthsOf(at.year), at.month);
      wheel('day')._wheel.set(daysOf(at.year, at.month), at.day);
      sync();
    }
    async function saveSharedAdd(form) {
      const error = form.querySelector('.settings-error');
      const fail = message => { error.textContent = message; error.hidden = false; form.querySelector('.pp-add-go').disabled = false; };
      error.hidden = true;
      const { property, name } = ppAddTarget(form);
      if (!name) { form.elements.with.focus(); return fail('Say who it is shared with.'); }
      const month = form.elements.month.value;
      if (!month) return fail('No month is set up for this currency.');
      const choice = String(form.elements.where.value);
      const isNew = choice === NEW_SECTION;
      const typed = isNew ? form.elements.newName.value.split(/[›>]/).map(part => part.trim()) : [];
      let section = isNew ? ExpenseStore.safeKey(typed[0]) : choice.split('\u0001')[0];
      let category = isNew ? ExpenseStore.safeKey(typed[1] || typed[0]) : choice.split('\u0001')[1];
      if (!section || !category) { (isNew ? form.elements.newName : form.elements.where).focus(); return fail(isNew ? 'Name the new section (and its subsection after ›).' : 'Pick the section it goes under.'); }
      const date = dateFromForm({ day: form.elements.day }, month);
      const description = form.elements.description.value.trim();
      const parsed = ExpenseStore.readAmount(form.elements.amount.value);
      const his = Number(form.elements.his.value);
      if (!date) return fail('Pick the day.');
      if (!description) { form.elements.description.focus(); return fail('Enter a description.'); }
      if (parsed.error || parsed.empty || !(parsed.value > 0)) { form.elements.amount.focus(); return fail('Enter the amount, above zero.'); }
      if (!Number.isInteger(his) || his < 0 || his > 100) return fail('Their part is a whole number from 0 to 100.');
      form.querySelector('.pp-add-go').disabled = true;
      const [year, monthIndex] = yearMonthOf(month);
      // The series a new expense joins is worked out from every shared entry, so every year is loaded first (once, when writing).
      try { await store.ensureAllYears(); await store.ensureMonth(year, monthIndex); } catch (loadError) { return fail('Could not load that month yet. Try again.'); }
      // A new section (or a new subsection in one the month already has) is added to that month's list first.
      if (isNew) {
        const sections = store.ownSections(year, monthIndex, property);
        const same = text => ExpenseStore.nameKey(text);
        const found = sections.find(item => item.type === 'expense' && same(item.name) === same(section));
        if (found?.closed) return fail(`“${found.name}” is closed. Reopen it, or use another name.`);
        if (found) { section = found.name; const known = found.subsections.find(sub => same(sub) === same(category)); if (known) category = known; else found.subsections.push(category); }
        else if (sections.some(item => same(item.name) === same(section))) return fail(`“${section}” is already used by a section of another kind in that month.`);
        else sections.push({ name: section, type: 'expense', subsections: [category] });
        trackSave(store.saveMonthSections(year, monthIndex, property, sections));
      }
      const holder = panelScope(month, property).sections().find(item => item.name === section && item.type === 'expense');
      if (!holder || holder.closed) return fail(`“${section}” is not open for adding in that month.`);
      const created = {
        id: `new-${Date.now()}`, property, date, section, category, description, place: form.elements.place?.value.trim() || '', amount: Math.round(parsed.value * 100),
        ...(parsed.formula && { formula: parsed.formula }), type: 'expense', sid: newSharedKey('sh'), shared: { by: form.elements.by.value === 'friend' ? 'friend' : 'me', his, with: name }
      };
      assignSeries(created, name);
      transactions.push(created);
      saveTransactions();
      ppState.adding = '';
      try { await store.refreshSharedReport(); } catch (refreshError) { showToast('Added, but the shared report could not be updated yet.'); }
      renderSharedPanel();
      renderLedger();
      showToast(`Added “${description}” to ${section} › ${category}, shared with ${name}.`);
    }
    // The inline edit form that stands in for a row: day, description, amount, who paid and their part. Only what was changed is
    // written (so an amount that is a formula stays one unless it is touched).
    function ppRowFormHtml(entry, name) {
      const last = new Date(Number(entry.date.slice(0, 4)), Number(entry.date.slice(5, 7)), 0).getDate();
      const day = String(Number(entry.date.slice(8, 10)));
      const amount = (entry.amount / 100).toFixed(2);
      const mine = entry.paidBy !== 'friend';
      return `<form class="pp-row-form ${mine ? 'is-mine' : 'is-theirs'}" data-edit-sid="${escapeHtml(entry.id)}" novalidate>
        <input name="day" data-day-input type="text" pattern="[0-9]*" maxlength="2" min="0" max="${last}" inputmode="numeric" autocomplete="off" value="${day}" data-initial="${day}" aria-label="Day" title="Day (0 for no date)">
        <input name="description" maxlength="80" autocomplete="off" value="${escapeHtml(entry.description)}" data-initial="${escapeHtml(entry.description)}" aria-label="Description">
        <input name="amount" type="text" inputmode="decimal" autocomplete="off" value="${amount}" data-initial="${amount}" aria-label="Amount">
        <div class="pp-toggle" role="group" aria-label="Who paid"><button type="button" data-by="me" aria-pressed="${mine}" title="I paid">I</button><button type="button" data-by="friend" aria-pressed="${!mine}" title="${escapeHtml(name)} paid">THEY</button></div>
        <input type="hidden" name="by" value="${mine ? 'me' : 'friend'}" data-initial="${mine ? 'me' : 'friend'}">
        <label class="pp-his" title="${escapeHtml(name)}’s part, in %"><input name="his" type="number" min="0" max="100" step="1" inputmode="numeric" value="${Number(entry.hisPct)}" data-initial="${Number(entry.hisPct)}" aria-label="${escapeHtml(name)}’s part in percent">%</label>
        <input name="place" maxlength="60" autocomplete="off" placeholder="Comment" value="${escapeHtml(entry.place || '')}" data-initial="${escapeHtml(entry.place || '')}" aria-label="Comment" class="pp-wide">
        <input name="about" maxlength="500" autocomplete="off" placeholder="Description (a longer note)" value="${escapeHtml(entry.about || '')}" data-initial="${escapeHtml(entry.about || '')}" aria-label="Description" class="pp-wide">
        <button type="submit" class="primary-button pp-add-go" aria-label="Save"><i class="ti ti-check" aria-hidden="true"></i></button>
        <button type="button" class="icon-button" data-edit-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>
        <button type="button" class="icon-button pp-danger" data-edit-delete="${escapeHtml(entry.id)}" aria-label="Delete the entry" title="Delete this entry"><i class="ti ti-trash" aria-hidden="true"></i></button>
        <p class="settings-error" role="alert" hidden></p>
      </form>`;
    }
    // Writes an inline edit to the real ledger entry, so its month card changes too, then rebuilds the stored report.
    async function saveSharedEdit(form) {
      const error = form.querySelector('.settings-error');
      const submit = form.querySelector('.pp-add-go');
      const fail = message => { error.textContent = message; error.hidden = false; submit.disabled = false; };
      error.hidden = true;
      const sid = form.dataset.editSid;
      const changed = name => form.elements[name].value.trim() !== form.elements[name].dataset.initial;
      const parsed = ExpenseStore.readAmount(form.elements.amount.value);
      const description = form.elements.description.value.trim();
      const his = Number(form.elements.his.value);
      if (!description) { form.elements.description.focus(); return fail('Enter a description.'); }
      if (changed('amount') && (parsed.error || parsed.empty || !(parsed.value > 0))) { form.elements.amount.focus(); return fail('Enter the amount, above zero.'); }
      if (!Number.isInteger(his) || his < 0 || his > 100) return fail('Their part is a whole number from 0 to 100.');
      submit.disabled = true;
      try { await store.ensureAllYears(); } catch (loadError) { return fail('Could not load the ledger yet. Try again.'); }
      const item = transactions.find(row => row.sid === sid && !row.parentId);
      if (!item || !item.shared) return fail('That entry could not be found. It may have been changed in the ledger.');
      if (changed('amount') && transactions.some(row => row.parentId === item.id)) return fail('This entry’s amount is the sum of its notes. Change the notes in its month.');
      if (changed('day')) {
        const date = dateFromForm({ day: form.elements.day }, item.date.slice(0, 7));
        if (!date) return fail('Enter a day within the month (0 for no date).');
        item.date = date;
      }
      if (changed('description')) item.description = description;
      if (changed('place')) { const place = form.elements.place.value.trim(); if (place) item.place = place; else delete item.place; }
      if (changed('about')) { const about = form.elements.about.value.trim(); if (about) item.about = about; else delete item.about; }
      if (changed('amount')) { item.amount = Math.round(parsed.value * 100); if (parsed.formula) item.formula = parsed.formula; else delete item.formula; }
      const by = form.elements.by.value === 'friend' ? 'friend' : 'me';
      // A different payer starts the entry afresh (what was paid on it becomes buffer), as when it is shared again from the ledger.
      if (item.shared.by !== by && releasePayments(item)) { item.sid = newSharedKey('sh'); delete item.series; }
      item.shared = { ...item.shared, by, his };
      if (!item.series) assignSeries(item, item.shared.with);
      saveTransactions();
      ppState.editing = '';
      try { await store.refreshSharedReport(); } catch (refreshError) { showToast('Saved, but the shared report could not be updated yet.'); }
      renderSharedPanel();
      renderLedger();
      showToast(`Updated “${item.description}”.`);
    }
    // A settled or running box also records the payments made: each one a row in the same list as the entries, with its day, the entry it was
    // paid with (or "Paid to / Received from") and the cash that moved. It is only a repayment: nothing hangs under it, and what it does to
    // the balance is worked out in the summary line under the header.
    function ppPaymentRows(settles, entries, name, property) {
      const money = minor => sharedMoney(Math.abs(minor), property);
      const html = settles.filter(settle => (settle.items || []).length || settle.cash).slice().sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id))).map(settle => {
        const cash = Number(settle.cash) || 0;
        const label = settle.entry?.description || (cash === 0 ? `Settled with ${name}` : cash < 0 ? `Paid to ${name}` : `Received from ${name}`);
        return `<div class="pp-row is-pay ${cash < 0 ? 'is-out' : cash > 0 ? 'is-in' : ''}" data-sid="${escapeHtml(`pay:${settle.id}`)}">
          <time class="pp-date" datetime="${escapeHtml(settle.date)}">${escapeHtml(ppDay(settle.date))}</time>
          <span class="pp-what"><b>${escapeHtml(label)}</b></span>
          <span class="pp-due"><b>${money(cash)}</b></span></div>`;
      }).join('');
      return { html, countedIds: new Set() };
    }
    // Every shared entry as rows, by date or with mine first.
    // Under an open row: its long description (about), its notes (the parts the entry is made of; with notes it counts as their
    // sum), and, on a running box, forms to add, change and delete them.
    function ppEntryDetailHtml(entry, name, property, editable) {
      const money = minor => sharedMoney(Math.abs(minor), property);
      const last = new Date(Number(entry.date.slice(0, 4)), Number(entry.date.slice(5, 7)), 0).getDate();
      const noteForm = (note = null) => `<form class="pp-note-form" data-note-for="${escapeHtml(entry.id)}"${note ? ` data-note-id="${escapeHtml(note.id)}"` : ''} novalidate>
        <input name="day" data-day-input type="text" pattern="[0-9]*" maxlength="2" min="0" max="${last}" inputmode="numeric" autocomplete="off" placeholder="DD" value="${note ? Number(note.date.slice(8, 10)) : ''}" aria-label="Day">
        <input name="description" maxlength="80" autocomplete="off" placeholder="Note" value="${note ? escapeHtml(note.description) : ''}" aria-label="Note">
        <input name="amount" type="text" inputmode="decimal" autocomplete="off" placeholder="Amount" value="${note ? (note.amount / 100).toFixed(2) : ''}" aria-label="Amount">
        <button type="submit" class="primary-button pp-add-go" aria-label="${note ? 'Save the note' : 'Add the note'}"><i class="ti ti-${note ? 'check' : 'plus'}" aria-hidden="true"></i></button>
        ${note ? '<button type="button" class="icon-button" data-note-cancel aria-label="Cancel"><i class="ti ti-x" aria-hidden="true"></i></button>' : ''}
        <p class="settings-error" role="alert" hidden></p></form>`;
      const notes = (entry.notes || []).slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).map(note => (editable && ppState.noteEdit === note.id ? noteForm(note)
        : `<div class="pp-note-row"><time>${escapeHtml(ppDay(note.date))}</time><span>${escapeHtml(note.description)}${note.place ? ` <em>${escapeHtml(note.place)}</em>` : ''}</span><b>${money(note.amount)}</b>${editable ? `<button type="button" class="pp-row-pen" data-note-edit="${escapeHtml(note.id)}" aria-label="Edit the note" title="Edit"><i class="ti ti-pencil" aria-hidden="true"></i></button><button type="button" class="pp-row-pen" data-note-delete="${escapeHtml(note.id)}" aria-label="Delete the note" title="Delete"><i class="ti ti-trash" aria-hidden="true"></i></button>` : ''}</div>`)).join('');
      return `<div class="pp-row-detail" data-detail-for="${escapeHtml(entry.id)}">${entry.about ? `<p class="pp-about">${escapeHtml(entry.about)}</p>` : ''}${notes}${editable && !ppState.noteEdit ? noteForm() : ''}</div>`;
    }
    // Adds or changes one note of a shared entry (in the ledger it is a sub-entry of it).
    async function saveSharedNote(form) {
      const error = form.querySelector('.settings-error');
      const submit = form.querySelector('.pp-add-go');
      const fail = message => { error.textContent = message; error.hidden = false; submit.disabled = false; };
      error.hidden = true;
      const description = form.elements.description.value.trim();
      const parsed = ExpenseStore.readAmount(form.elements.amount.value);
      if (!description) { form.elements.description.focus(); return fail('Enter the note.'); }
      if (parsed.error || parsed.empty || !(parsed.value > 0)) { form.elements.amount.focus(); return fail('Enter the amount, above zero (or a formula like =120+80).'); }
      submit.disabled = true;
      try { await store.ensureAllYears(); } catch (loadError) { return fail('Could not load the ledger yet. Try again.'); }
      const parent = transactions.find(row => row.sid === form.dataset.noteFor && !row.parentId);
      if (!parent) return fail('That entry could not be found. It may have been changed in the ledger.');
      const day = form.elements.day.value.trim();
      const date = day === '' ? parent.date : dateFromForm({ day: form.elements.day }, parent.date.slice(0, 7));
      if (!date) return fail('Enter a day within the month (0 for no date).');
      const amount = Math.round(parsed.value * 100);
      const existing = form.dataset.noteId ? transactions.find(row => row.id === form.dataset.noteId) : null;
      if (form.dataset.noteId && !existing) return fail('That note could not be found.');
      if (existing) {
        Object.assign(existing, { description, date, amount });
        if (parsed.formula) existing.formula = parsed.formula; else delete existing.formula;
      } else {
        transactions.push({
          id: `${parent.id}-sub-${Date.now()}`, parentId: parent.id, property: parent.property, type: parent.type, category: parent.category, section: parent.section,
          description, date, amount, ...(parsed.formula && { formula: parsed.formula }), ...(parent.eventId && { eventId: parent.eventId })
        });
      }
      saveTransactions();
      ppState.noteEdit = '';
      try { await store.refreshSharedReport(); } catch (refreshError) { showToast('Saved, but the shared report could not be updated yet.'); }
      renderSharedPanel();
      renderLedger();
      showToast(existing ? 'Note updated.' : 'Note added. The entry now counts as the sum of its notes.');
    }
    // Deleting goes through the ledger's own delete (confirmation, and the bin), then the box is redrawn from a rebuilt report.
    async function deleteSharedRow(kind, id) {
      try { await store.ensureAllYears(); } catch (loadError) { return showToast('Could not load the ledger yet. Try again.'); }
      const row = kind === 'note' ? transactions.find(item => item.id === id) : transactions.find(item => item.sid === id && !item.parentId);
      if (!row) return showToast('That could not be found. It may have been changed in the ledger.');
      deleteRow({ deleteRow: kind, entryId: row.id, month: row.date.slice(0, 7), property: row.property, type: row.type, section: row.section, category: row.category });
      if (!transactions.some(item => item.id === row.id)) {
        ppState.editing = '';
        try { await store.refreshSharedReport(); } catch (refreshError) { showToast('Deleted, but the shared report could not be updated yet.'); }
        renderSharedPanel();
      }
    }
    function sharedEntryList(entries, openBy, name, property, hideSettled, editable = false) {
      const money = minor => sharedMoney(Math.abs(minor), property);
      // By date: newest first; an entry with no day (day 0) stays on top, as everywhere else in the ledger.
      const undated = entry => String(entry.date).slice(8, 10) === '00';
      const byDate = (a, b) => (undated(b) - undated(a)) || String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id));
      // The amount of a row is its share (what is owed on it): largest or smallest first, then newest first among equals.
      const shareOf = entry => { const parts = SharedLedger.split(entry); return entry.paidBy === 'friend' ? parts.myShare : parts.friendShare; };
      const byAmount = sign => (a, b) => sign * (shareOf(b) - shareOf(a)) || byDate(a, b);
      const order = ppState.order === 'amount-desc' ? byAmount(1) : ppState.order === 'amount-asc' ? byAmount(-1) : byDate;
      const shown = entries.filter(entry => !(hideSettled && !openBy.get(entry.id))).sort(order);
      const row = entry => (editable && ppState.editing === entry.id ? ppRowFormHtml(entry, name) : sharedEntryRow(entry, openBy.get(entry.id) || 0, name, property, editable))
        + (ppState.notesOpen.has(entry.id) ? ppEntryDetailHtml(entry, name, property, editable) : '');
      if (!shown.length) return '<p class="pp-none">Nothing open.</p>';
      if (ppState.order !== 'split') return shown.map(row).join('');   // by date, or by amount
      const cost = items => items.reduce((sum, entry) => sum + SharedLedger.split(entry).cost, 0);
      const mineList = shown.filter(entry => entry.paidBy !== 'friend');
      const theirList = shown.filter(entry => entry.paidBy === 'friend');
      const group = (title, cls, items) => items.length ? `<div class="pp-group ${cls}"><span>${title}</span><b>${money(cost(items))}</b></div>${items.map(row).join('')}` : '';
      return group('My spendings', 'is-mine', mineList) + group(`${escapeHtml(name)}’s spendings`, 'is-theirs', theirList);
    }
    // Every settlement that finished entries is a small capsule under the running boxes: "date · amount · from/to name", the amount
    // being what was settled (what they paid me, or what I paid them: the shares and the final settling amount together). Listed
    // newest first. Choosing one opens its own read-only box underneath the capsules.
    function renderSettledTable(capsules) {
      const section = document.querySelector('#pp-settled');
      section.hidden = !capsules.length;
      const detail = document.querySelector('#pp-settled-detail');
      if (!capsules.length) { detail.innerHTML = ''; return; }
      const ordered = capsules.map(cap => ({ ...cap, id: `${cap.person.key}|${cap.series.id}` }))
        .sort((a, b) => b.series.last.localeCompare(a.series.last) || a.person.name.localeCompare(b.person.name) || a.id.localeCompare(b.id));
      if (!ordered.some(cap => cap.id === ppState.cap)) ppState.cap = '';
      document.querySelector('#pp-settled-count').textContent = `${capsules.length}`;
      document.querySelector('#pp-settled-body').innerHTML = ordered.map(({ person, series, id }) => {
        const word = series.moved > 0 ? 'from' : series.moved < 0 ? 'to' : 'with';
        const amount = sharedMoney(Math.abs(series.moved), person.property);
        const tone = series.moved > 0 ? 'is-in' : series.moved < 0 ? 'is-out' : '';
        const tip = `${word} ${person.name} · settled ${ppDay(series.last)} · ${series.entries.length} item${series.entries.length === 1 ? '' : 's'}`;
        return `<button type="button" role="listitem" class="pp-run-cap is-settled ${regions[person.property]?.color || ''}" data-cap-toggle="${escapeHtml(id)}" aria-pressed="${id === ppState.cap}" title="${escapeHtml(tip)}"><b>${escapeHtml(person.name)}</b><small>${escapeHtml(regions[person.property]?.code || person.property)}</small><span class="${tone}">${series.moved ? `${series.moved > 0 ? '+' : '−'}${amount}` : '0'}</span><em>${series.entries.length}</em><i class="ti ti-chevron-down" aria-hidden="true"></i></button>`;
      }).join('');
      const chosen = ordered.find(cap => cap.id === ppState.cap);
      detail.innerHTML = chosen ? sharedBoxHtml(chosen.person, { entries: chosen.series.entries, series: [chosen.series], readonly: true }) : '';
    }
    // The cash in minor units, signed from my side: positive when they paid me, negative when I paid them. 0 when empty.
    function sharedCash(form) {
      const typed = ExpenseStore.readAmount(form.elements.amount.value);
      if (typed.error) return null;
      if (typed.empty) return 0;
      const minor = Math.round(Math.abs(typed.value) * 100);
      return form.elements.dir.value === 'out' ? -minor : minor;
    }
    // The payment as it would be saved: the ticked expenses, each cleared in full as one settlement, the cash that moved, and
    // what is kept as buffer when the cash is not exactly what those expenses net to (cash = what they net to + credit).
    function sharedPlan(form) {
      const { property, name } = sharedParse(form.dataset.person);
      const bundle = ppBundleFor(property, name);
      const cash = sharedCash(form);
      const open = [...bundle.pending.receivable, ...bundle.pending.payable];
      const picked = open.filter(row => ppState.ticked.has(row.id));
      if (cash === null) return { bundle, property, name, cash, net: 0, plan: null };
      // Nothing ticked and an amount typed: a part payment. It pays the oldest items on the side the money is for, whole ones first and
      // the last one in part; whatever is left on an item stays open. (Ticked items are settled in full, as one group.)
      if (!picked.length && cash) {
        const planned = SharedLedger.planPayment({ entries: bundle.entries, settlements: bundle.settles, cash });
        const net = planned.items.reduce((sum, item) => sum + (open.find(row => row.id === item.to)?.direction === 'friend-owes-me' ? item.a : -item.a), 0);
        return { bundle, property, name, cash, net, partial: true, plan: { items: planned.items, credit: planned.credit, buffer: planned.buffer } };
      }
      const items = picked.map(row => ({ to: row.id, a: row.owed }));
      const net = picked.reduce((sum, row) => sum + (row.direction === 'friend-owes-me' ? row.owed : -row.owed), 0);
      const credit = cash - net;
      return { bundle, property, name, cash, net, plan: { items, credit, buffer: bundle.pending.buffer + credit } };
    }
    function sharedRecalc() {
      const form = document.querySelector('#pp-settle-form');
      document.querySelectorAll('.pp-box .pp-row').forEach(row => row.classList.remove('is-planned'));
      if (!form || form.closest('#pp-settle').hidden || !form.dataset.person) return;
      const { bundle, property, name, cash, net, plan, partial } = sharedPlan(form);
      const money = minor => sharedMoney(Math.abs(minor), property);
      const paidNow = new Map((plan?.items || []).map(item => [item.to, item.a]));
      // The total of what is ticked in each list, beside its heading (what they owe me; what I owe them).
      form.querySelectorAll('[data-sum-for]').forEach(slot => {
        const rows = [...bundle.pending.receivable, ...bundle.pending.payable].filter(row => row.direction === slot.dataset.sumFor && ppState.ticked.has(row.id));
        slot.textContent = rows.length ? `${rows.length} ticked · ${money(rows.reduce((total, row) => total + row.owed, 0))}` : '';
      });
      const note = form.querySelector('.pp-preview');
      const box = [...document.querySelectorAll('.pp-box:not(.is-settled)')].find(node => node.dataset.person === form.dataset.person);
      box?.querySelectorAll('.pp-row').forEach(row => {
        const on = partial ? paidNow.has(row.dataset.sid) : ppState.ticked.has(row.dataset.sid);
        row.classList.toggle('is-planned', on);
        const left = row.querySelector('.pp-left');
        if (!left) return;
        if (partial && on) {
          const owed = [...bundle.pending.receivable, ...bundle.pending.payable].find(item => item.id === row.dataset.sid)?.owed || 0;
          left.textContent = paidNow.get(row.dataset.sid) >= owed ? 'paid in full' : `${money(owed - paidNow.get(row.dataset.sid))} left`;
        } else left.textContent = on ? 'settled together' : (row.dataset.note || '');
      });
      note.className = 'pp-preview';
      if (cash === null) { note.textContent = 'That amount is not a number.'; return; }
      if (!plan.items.length) { note.textContent = 'Tick the expenses this settlement is for (they are settled together as one group), or just type an amount for a part payment: it pays the oldest first.'; return; }
      if (partial) {
        const rows = [...bundle.pending.receivable, ...bundle.pending.payable];
        const full = plan.items.filter(item => item.a >= (rows.find(row => row.id === item.to)?.owed || 0)).length;
        const part = plan.items.length - full;
        const remaining = rows.reduce((sum, row) => sum + (row.direction === 'friend-owes-me' ? 1 : -1) * (row.owed - (paidNow.get(row.id) || 0)), 0) - plan.buffer;
        note.textContent = `Part payment, oldest first: ${[full ? `${full} paid in full` : '', part ? `${part} part paid` : ''].filter(Boolean).join(', ')}. It is recorded as a repayment, not as income or expense. After this: ${remaining === 0 ? 'all square.' : remaining > 0 ? `${name} still owes you ${money(remaining)}.` : `you still owe ${name} ${money(remaining)}.`}`;
        note.classList.add(remaining === 0 ? 'is-done' : remaining > 0 ? 'is-in' : 'is-out');
        return;
      }
      const open = [...bundle.pending.receivable, ...bundle.pending.payable].filter(row => !ppState.ticked.has(row.id));
      const rest = open.reduce((sum, row) => sum + (row.direction === 'friend-owes-me' ? row.owed : -row.owed), 0);
      const after = rest - plan.buffer;
      const gap = cash - net;
      const extra = gap === 0 ? '' : ` ${money(gap)} ${Math.abs(cash) > Math.abs(net) ? 'more' : 'less'} than the ticked expenses is kept as buffer.`;
      const pickedRows = [...bundle.pending.receivable, ...bundle.pending.payable].filter(row => ppState.ticked.has(row.id));
      const theyOwe = pickedRows.filter(row => row.direction === 'friend-owes-me');
      const iOwe = pickedRows.filter(row => row.direction !== 'friend-owes-me');
      const sum = list => list.reduce((total, row) => total + row.owed, 0);
      const unit = theyOwe.length && iOwe.length ? `${money(sum(theyOwe))} they owe me (${theyOwe.length}) − ${money(sum(iOwe))} I owe them (${iOwe.length}) = ${net === 0 ? 'nothing to pay' : `${money(net)}, ${net > 0 ? `${name} pays me` : `I pay ${name}`}`}. ` : '';
      note.textContent = `${unit}${plan.items.length} expense${plan.items.length === 1 ? '' : 's'} settled together${extra} After this: ${after === 0 ? 'all square.' : after > 0 ? `${name} still owes you ${money(after)}.` : `you still owe ${name} ${money(after)}.`}`;
      note.classList.add(after === 0 ? 'is-done' : after > 0 ? 'is-in' : 'is-out');
    }
    // Where a person's repayments are recorded: a path from year to section, subsection and entry, each step optional after
    // the section. Several targets can be added; each is listed with a × to take it off.
    function repayLabel(target, property) {
      const parts = [target.year || 'Any year', target.section, target.category, target.entry ? `${target.entry.date} · ${target.entry.description}` : ''].filter(Boolean);
      return parts.join(' › ');
    }
    // A section picked in the repayment path is waiting to be used: the form's button then uses it, with its own amounts,
    // instead of asking for an amount that moved.
    function afterRepayChange(message) {
      store.syncRepayFlags();
      saveTransactions();
      renderSharedPanel();
      renderLedger();
      showToast(message);
    }
    // Checks a target before it is kept. Returns what is wrong, or '' when it can be used.
    function repayProblem(target) {
      const { property, with: who } = target;
      // 1. Only an ordinary Income or Expenses section: not a settlement or savings block, a custom section or an event.
      const kinds = new Set();
      store.yearIds().filter(id => !target.year || String(id) === String(target.year)).forEach(id => { for (let month = 0; month < 12; month++) store.sections(id, month, property).filter(section => ExpenseStore.nameKey(section.name) === ExpenseStore.nameKey(target.section)).forEach(section => kinds.add(section.type)); });
      if (kinds.has('net')) return `“${target.section}” is a custom section (settlement, savings or similar). Only Income or Expenses sections can hold repayments.`;
      if (target.entry && !transactions.some(row => store.repayCovers({ ...target }, row))) return 'That entry could not be found.';
      const covered = transactions.filter(row => store.repayCovers(target, row));
      // 2. Nothing in it may already be something else: a shared expense, a recorded settlement, a linked repayment, a marker.
      const shared = covered.find(row => row.sid && row.shared);
      if (shared) return `“${shared.description}” is a shared expense. A section that holds shared expenses cannot also be a repayment section.`;
      const cleared = covered.find(row => row.cleared?.id && !String(row.cleared.id).startsWith('rp:'));
      if (cleared) return `“${cleared.description}” already records a settlement (it is marked CLEARED). It cannot also be a repayment.`;
      const linked = covered.find(row => row.moneyId);
      if (linked) return `“${linked.description}” is linked to a loan, so it cannot be used as a repayment.`;
      const spoken = covered.find(row => ExpenseStore.normalizeAlloc(row.alloc).length);
      if (spoken) return `“${spoken.description}” already says what it covers. Clear that first.`;
      // 3. Not already in use for another person (or another currency), and not already covered for this one.
      const compat = (a, b) => !a || !b || JSON.stringify(a) === JSON.stringify(b);
      const overlaps = row => row.property === property && ExpenseStore.nameKey(row.section) === ExpenseStore.nameKey(target.section)
        && compat(row.year, target.year) && compat(row.category && ExpenseStore.nameKey(row.category), target.category && ExpenseStore.nameKey(target.category)) && compat(row.entry, target.entry);
      const other = store.repayRegistry().find(row => row.with !== who && overlaps(row));
      if (other) return `That is already used for repayments to ${other.with} (${repayLabel(other, property)}). One place can repay only one person.`;
      const same = store.repayRegistry().find(row => row.with === who && overlaps(row) && (!row.year || row.year === target.year) && (!row.category || row.category === target.category) && (!row.entry || JSON.stringify(row.entry) === JSON.stringify(target.entry)));
      if (same) return `Already covered by ${repayLabel(same, property)}.`;
      // 4. Entries already in there must be repayments in their own right: the right way round and with an amount.
      const wrong = covered.find(row => !Math.round(Math.abs(store.entryTotal(row.id))));
      if (wrong) return `“${wrong.description}” has no amount, so it cannot settle anything.`;
      return '';
    }
    // "Just settle" still leaves a trace in the month: the money that moved is written as an entry in the REPAYMENTS subsection
    // of the month the settlement is dated in, named "from Sairam" (he paid me: Income) or "to Sairam" (I paid him: Expense).
    // An existing REPAYMENTS subsection of that kind is used; otherwise it is added to the month's first open section of that
    // kind, and a section is made when there is none. The entry is registered as that person's repayment on its own, so it
    // carries the REPAYMENT mark and stays out of income and expenses like the other repayments in the block, which may belong
    // to other people. Checks first and changes nothing when it says no; `apply()` does the work and returns the entry, which
    // the settlement then names as where its money came from.
    const REPAYMENT_BLOCK = 'REPAYMENTS';
    function planRepaymentEntry({ date, property, name, cash }) {
      const [year, monthIndex] = yearMonthOf(date.slice(0, 7));
      if (!store.year(year)) return { error: `There is no ${year} in the ledger yet, so the repayment has nowhere to go. Add the year first, or record it as income or expense.` };
      const type = cash > 0 ? 'income' : 'expense';
      const same = (a, b) => ExpenseStore.nameKey(a) === ExpenseStore.nameKey(b);
      const kind = store.sections(year, monthIndex, property).filter(item => item.type === type);
      const home = kind.find(item => !item.closed && item.subsections?.some(sub => same(sub, REPAYMENT_BLOCK)))
        || kind.find(item => item.subsections?.some(sub => same(sub, REPAYMENT_BLOCK)))
        || kind.find(item => !item.closed);
      const sectionName = home?.name || REPAYMENT_BLOCK;
      const category = home?.subsections?.find(sub => same(sub, REPAYMENT_BLOCK)) || REPAYMENT_BLOCK;
      const entry = { id: newRowId(), property, date, section: sectionName, category, description: `${cash > 0 ? 'from' : 'to'} ${name}`, place: '', amount: Math.abs(cash), type };
      const target = { property, with: name, section: sectionName, category, entry: { date, description: entry.description, amount: Number(entry.amount) } };
      const holder = store.repayFor(entry);
      if (holder && holder !== name) return { error: `“${sectionName} › ${category}” is already set as the place ${holder} repays into.` };
      if (!holder) {
        transactions.push(entry);
        const problem = repayProblem(target);
        transactions.pop();
        if (problem) return { error: problem };
      }
      return {
        apply() {
          const sections = store.ownSections(year, monthIndex, property);
          let section = sections.find(item => item.type === type && item.name === sectionName);
          if (!section) sections.push(section = { name: sectionName, type, subsections: [] });
          if (!section.subsections.includes(category)) section.subsections.push(category);
          trackSave(store.saveMonthSections(year, monthIndex, property, sections));
          transactions.push(entry);
          if (!holder) trackSave(store.changeRepay(target));
          store.syncRepayFlags();
          return entry;
        }
      };
    }
    // A settlement made before it was written into the month (or one that was never recorded) gets its REPAYMENTS entry now,
    // the same way "Just settle" would have made it, and names it as where its money came from.
    function recordSettlementAsRepayment(id) {
      if (isViewer) return viewOnly();
      const settle = store.settleList().find(item => item.id === id);
      if (!settle) return showToast('That settlement could not be found.');
      if (!settle.cash) return showToast('No money moved in this one, so there is nothing to record.');
      if (settle.via || transactions.some(row => row.cleared?.id === id)) return showToast('This settlement is already recorded in the ledger.');
      const plan = planRepaymentEntry({ date: settle.date, property: settle.property, name: settle.with, cash: settle.cash });
      if (plan.error) return showToast(plan.error);
      const entry = plan.apply();
      saveTransactions();
      trackSave(store.saveSettle({ ...settle, via: store.repaySignature(entry), name: entry.description }));
      renderLedger();
      if (peoplePageOpen()) renderSharedPanel();
      showToast(`Added “${entry.description}” (${sharedMoney(entry.amount, settle.property)}) to ${entry.section} › ${entry.category} on ${settle.date}.`);
    }
    async function saveSharedSettlement(form) {
      const error = form.querySelector('.settings-error');
      const fail = message => { error.textContent = message; error.hidden = false; const submit = form.querySelector('button[type="submit"]'); if (submit) submit.disabled = false; };
      error.hidden = true;
      const { bundle, property, name, cash, net, plan } = sharedPlan(form);
      const date = form.elements.date.value;
      if (cash === null) return fail('Enter the amount that was paid.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail('Pick the date.');
      if (!plan.items.length) return fail('Tick the expenses this settlement is for, or type an amount for a part payment.');
      if (cash === 0 && net !== 0) return fail('Enter the amount that was paid.');
      const result = SharedLedger.settle({ entries: bundle.entries, settlements: bundle.settles, items: plan.items, cash, treatment: 'none', credit: plan.credit });
      if (!result.ok) return fail(result.error);
      if (result.forgiven !== 0) return fail('That payment does not add up to the items it clears.');
      // The report on screen is what was planned from; saving needs the months themselves (the repayment entry, the income or
      // expense entry), so they are loaded now: once, here, when something is being written, not every time the page opens.
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try { await store.ensureAllYears(); } catch (loadError) { button.disabled = false; return fail('Could not load every year yet. Try again.'); }
      const settleId = newSharedKey('st');
      const recordAs = form.elements.record.value;
      // "Also as income / expense": the money that moved becomes an entry in the date's month, marked CLEARED in the series colour.
      let recorded = null;
      if (recordAs === 'income' || recordAs === 'expense') {
        if (!result.settlement.cash) return fail('Nothing moved in cash, so there is nothing to record.');
        const scope = panelScope(date.slice(0, 7), property);
        const section = scope.sections().find(item => item.type === recordAs && !item.closed && item.subsections?.length);
        if (!section) return fail(`Add a ${recordAs} section with a subsection in that month first, so the payment has somewhere to go.`);
        const colour = bundle.entries.find(row => row.id === result.settlement.items[0]?.to)?.item.series?.colour || '#94a3b8';
        recorded = { id: `new-${Date.now()}-r`, property, date, section: section.name, category: section.subsections[0], description: `Settled with ${name}`, place: '', amount: Math.abs(result.settlement.cash), type: recordAs, cleared: { id: settleId, colour }, ...scope.fields };
      }
      // "Settle only": the money that moved is kept as a repayment entry in the month's REPAYMENTS section (see planRepaymentEntry).
      let repayEntry = null;
      if (!recorded && result.settlement.cash) {
        const repay = planRepaymentEntry({ date, property, name, cash: result.settlement.cash });
        if (repay.error) return fail(repay.error);
        repayEntry = repay.apply();
      }
      const record = {
        id: settleId, date, property, with: name, items: result.settlement.items,
        cash: result.settlement.cash, forgiven: 0, treatment: 'none', note: form.elements.note.value.trim(),
        // Close permanently: everything paid in full by now becomes a settled capsule (and only then; paying never makes one by itself).
        closes: Boolean(form.elements.closes?.checked)
      };
      if (result.settlement.credit) record.credit = result.settlement.credit;
      if (repayEntry) { record.via = store.repaySignature(repayEntry); record.name = repayEntry.description; }
      if (recorded) transactions.push(recorded);
      if (recorded || repayEntry) saveTransactions();
      trackSave(store.saveSettle(record));
      const left = SharedLedger.pending(bundle.entries, [...bundle.settles, record]).overall;
      form.elements.note.value = '';
      form.elements.amount.value = '';
      form.elements.record.value = 'no';
      form.dataset.dir = '';
      form.dataset.amt = '';
      ppState.ticked.clear();
      // The stored report is rebuilt now (not after the usual pause) so the boxes show the new dues at once.
      try { await store.refreshSharedReport(); } catch (refreshError) { showToast('Saved, but the shared report could not be updated yet.'); }
      button.disabled = false;
      ppState.settleOpen = false;
      renderSharedPanel();
      renderLedger();
      showToast(`Payment saved. ${left === 0 ? 'All square: moved to Settled.' : left > 0 ? `${name} still owes you ${sharedMoney(left, property)}.` : `You still owe ${name} ${sharedMoney(-left, property)}.`}`);
    }
    document.addEventListener('click', event => { if (event.target.closest('#trash-button')) openTrashDialog(); });
    {
      const wrapper = document.querySelector('.header-utility');
      const button = document.querySelector('#utility-menu-button');
      const setOpen = open => {
        if (!wrapper || !button) return;
        wrapper.classList.toggle('is-open', open);
        button.setAttribute('aria-expanded', String(open));
      };
      document.addEventListener('click', event => {
        if (event.target.closest('#utility-menu-button')) return setOpen(!wrapper.classList.contains('is-open'));
        if (event.target.closest('#header-utility-menu')) {
          if (event.target.closest('[data-special-cards-menu]')) {
            setOpen(false);
            setSpecialMode(!specialMode);
            renderLedger();
            window.scrollTo({ top: 0 });
            return;
          }
          if (event.target.closest('button')) setOpen(false);
          return;
        }
        setOpen(false);
      });
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !wrapper?.classList.contains('is-open')) return;
        setOpen(false);
        button.focus();
      });
    }
    // The key: an icon in the top bar with the other tools; it opens a small panel under it and closes on a click elsewhere or Escape.
    {
      const setKey = open => {
        const pop = document.querySelector('#legend-pop');
        const button = document.querySelector('#key-button');
        if (!pop || !button) return;
        pop.hidden = !open;
        button.setAttribute('aria-expanded', String(open));
      };
      document.addEventListener('click', event => {
        if (event.target.closest('#key-button')) return setKey(document.querySelector('#legend-pop')?.hidden);
        if (!event.target.closest('#legend-pop')) setKey(false);
      });
      document.addEventListener('keydown', event => { if (event.key === 'Escape') setKey(false); });
    }
    function setupSharedDialogs() {
      const panel = document.querySelector('#people-page');
      if (!panel) return;
      const form = document.querySelector('#pp-settle-form');
      const pick = key => {
        ppState.key = key;
        form.elements.amount.value = '';
        form.dataset.dir = '';
        form.dataset.amt = '';
        ppState.ticked.clear();
        form.querySelector('.settings-error').hidden = true;
        renderSharedPanel();
      };
      panel.addEventListener('change', event => {
        if (event.target.matches('.pp-add [name="where"]')) return ppWhereChanged(event.target.closest('.pp-add'));
        if (event.target.matches('.pp-add [name="currency"]')) return ppMountWheels(event.target.closest('.pp-add'));
        if (!form.contains(event.target)) return;
        if (event.target.name === 'who') return pick(event.target.value);
        if (event.target.name === 'pick') {
          ppState.ticked[event.target.checked ? 'add' : 'delete'](event.target.value);
          const everyone = [...form.querySelectorAll('[name="pick"]')];
          form.querySelectorAll('[data-pick-all]').forEach(allBox => { const group = everyone.filter(box => box.dataset.dir === allBox.dataset.pickAll); allBox.checked = group.length > 0 && group.every(box => box.checked); });
          sharedFillFromTicks(form);
          return sharedRecalc();
        }
        if (event.target.matches('[data-pick-all]')) {
          form.querySelectorAll(`[name="pick"][data-dir="${event.target.dataset.pickAll}"]`).forEach(box => { box.checked = event.target.checked; ppState.ticked[event.target.checked ? 'add' : 'delete'](box.value); });
          sharedFillFromTicks(form);
          return sharedRecalc();
        }
        if (event.target.name === 'dir') form.dataset.dir = '1';
        if (event.target.name === 'dir' || event.target.name === 'date') sharedRecalc();
      });
      panel.addEventListener('input', event => {
        if (event.target.name !== 'amount' || !form.contains(event.target)) return;
        form.dataset.amt = event.target.value.trim() === '' ? '' : '1';
        if (!form.dataset.amt) sharedFillFromTicks(form);
        sharedRecalc();
      });
      panel.addEventListener('toggle', event => {
        const id = event.target.dataset?.more;
        if (id) ppState.open[event.target.open ? 'add' : 'delete'](id);
      }, true);
      panel.addEventListener('click', event => {
        const reopen = event.target.closest('[data-reopen-capsule]');
        if (reopen) {
          const settle = store.realSettleList().find(item => item.id === reopen.dataset.reopenCapsule);
          if (!settle) return showToast('That capsule cannot be reopened.');
          if (!window.confirm('Reopen this capsule? Its items go back to the running box, still marked paid. Nothing is unpaid or deleted.')) return;
          const { year, ...saved } = settle;
          trackSave(store.saveSettle({ ...saved, closes: false }));
          ppState.cap = '';
          return store.refreshSharedReport().then(() => { renderSharedPanel(); showToast('Reopened: its items are back in the running box.'); }, () => showToast('Reopened, but the shared report could not be updated yet.'));
        }
        const closeBox = event.target.closest('[data-close-box]');
        if (closeBox) {
          const { property, name } = sharedParse(closeBox.dataset.closeBox);
          if (!window.confirm(`Close ${name} permanently? Everything paid in full moves into a settled capsule, and the box clears.`)) return;
          const now = new Date();
          const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          trackSave(store.saveSettle({ id: newSharedKey('st'), date, property, with: name, items: [], cash: 0, forgiven: 0, treatment: 'none', closes: true, note: 'Closed permanently' }));
          return store.refreshSharedReport().then(() => { renderSharedPanel(); showToast(`Closed ${name}: it is now a settled capsule.`); }, () => showToast('Closed, but the shared report could not be updated yet.'));
        }
        const heldClear = event.target.closest('[data-held-clear]');
        if (heldClear) {
          const { property, name } = sharedParse(heldClear.dataset.heldClear);
          const bundle = ppBundleFor(property, name);
          const held = bundle.pending.buffer;
          if (!held) return renderSharedPanel();
          if (!window.confirm(`Clear the ${sharedMoney(Math.abs(held), property)} held ahead with ${name}? Nothing else changes; it is no longer taken off a settlement.`)) return;
          const now = new Date();
          const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          trackSave(store.saveSettle({ id: newSharedKey('st'), date, property, with: name, items: [], cash: 0, forgiven: 0, treatment: 'none', credit: -held, note: 'The amount held ahead was cleared' }));
          return store.refreshSharedReport().then(() => { renderSharedPanel(); showToast(`Cleared the amount held with ${name}.`); }, () => showToast('Cleared, but the shared report could not be updated yet.'));
        }
        const renameOpen = event.target.closest('[data-rename-open]');
        if (renameOpen) { ppState.renaming = renameOpen.dataset.renameOpen; renderSharedPanel(); const field = panel.querySelector('.pp-rename [name="name"]'); field?.focus(); return field?.select(); }
        if (event.target.closest('[data-rename-cancel]')) { ppState.renaming = ''; return renderSharedPanel(); }
        const boxToggle = event.target.closest('[data-box-toggle]');
        if (boxToggle) {
          const key = boxToggle.dataset.boxToggle;
          const open = ppState.box.has(key) ? ppState.box.get(key) : ppState.activeCount === 1;
          ppState.box.set(key, !open);
          if (open && ppState.adding === key) ppState.adding = '';
          renderSharedPanel();
          if (!open) [...panel.querySelectorAll('.pp-box')].find(node => node.dataset.person === key)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          return;
        }
        const addOpen = event.target.closest('[data-add-open]');
        if (addOpen) {
          ppState.adding = ppState.adding === addOpen.dataset.addOpen ? '' : addOpen.dataset.addOpen;
          renderSharedPanel();
          return panel.querySelector('.pp-add [name="with"], .pp-add [name="description"]')?.focus();
        }
        if (event.target.closest('[data-add-cancel]')) { ppState.adding = ''; return renderSharedPanel(); }
        const whereX = event.target.closest('[data-where-cancel]');
        if (whereX) {
          const add = whereX.closest('.pp-add');
          add.elements.newName.value = '';
          add.elements.where.selectedIndex = 0;
          ppWhereChanged(add);
          return add.elements.where.focus();
        }
        const notesBtn = event.target.closest('[data-notes-toggle]');
        if (notesBtn) {
          const id = notesBtn.dataset.notesToggle;
          ppState.notesOpen[ppState.notesOpen.has(id) ? 'delete' : 'add'](id);
          ppState.noteEdit = '';
          renderSharedPanel();
          return panel.querySelector(`[data-detail-for="${CSS.escape(id)}"] [name="description"]`)?.focus();
        }
        const noteEdit = event.target.closest('[data-note-edit]');
        if (noteEdit) { ppState.noteEdit = noteEdit.dataset.noteEdit; renderSharedPanel(); return panel.querySelector('.pp-note-form[data-note-id] [name="description"]')?.focus(); }
        if (event.target.closest('[data-note-cancel]')) { ppState.noteEdit = ''; return renderSharedPanel(); }
        const noteDelete = event.target.closest('[data-note-delete]');
        if (noteDelete) return deleteSharedRow('note', noteDelete.dataset.noteDelete);
        const entryDelete = event.target.closest('[data-edit-delete]');
        if (entryDelete) return deleteSharedRow('entry', entryDelete.dataset.editDelete);
        if (event.target.closest('[data-edit-cancel]')) { ppState.editing = ''; return renderSharedPanel(); }
        const by = event.target.closest('.pp-toggle [data-by]');
        if (by) {
          const add = by.closest('.pp-add, .pp-row-form');
          add.elements.by.value = by.dataset.by;
          add.querySelectorAll('.pp-toggle [data-by]').forEach(button => button.setAttribute('aria-pressed', String(button === by)));
          return;
        }
        if (event.target.closest('#pp-settle-close')) { ppState.settleOpen = false; return renderSharedPanel(); }
        const order = event.target.closest('[data-pp-order]');
        if (order) {
          ppState.order = order.dataset.ppOrder;
          try { localStorage.setItem('kajanauday-pp-order', ppState.order); } catch (error) { /* Kept for this visit only. */ }
          return renderSharedPanel();
        }
        const settleBox = event.target.closest('[data-settle-pick]');
        if (settleBox) {
          ppState.settleOpen = true;
          ppState.box.set(settleBox.dataset.settlePick, true);
          pick(settleBox.dataset.settlePick);
          document.querySelector('#pp-settle').scrollIntoView({ block: 'start', behavior: 'smooth' });
          return form.elements.amount.focus({ preventScroll: true });
        }
        const toggle = event.target.closest('[data-cap-toggle]');
        if (toggle) {
          ppState.cap = ppState.cap === toggle.dataset.capToggle ? '' : toggle.dataset.capToggle;
          renderSharedPanel();
          if (ppState.cap) document.querySelector('#pp-settled-detail').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          return;
        }
        const fill = event.target.closest('[data-balance-fill]');
        if (fill) {
          form.querySelectorAll('[name="pick"]').forEach(box => ppState.ticked.add(box.value));
          form.dataset.amt = '';
          renderSharedPanel();
          sharedFillFromTicks(form);
          sharedRecalc();
          return form.elements.amount.focus();
        }
        const button = event.target.closest('[data-repay-remove]');
        if (button) {
          const owner = button.closest('.pp-box');
          const { property, name } = sharedParse(owner.dataset.person);
          const target = store.repayTargets(property, name)[Number(button.dataset.repayRemove)];
          if (!target) return;
          trackSave(store.changeRepay(target, true));
          afterRepayChange('Repayment target removed.');
        }
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        saveSharedSettlement(form);
      });
      panel.addEventListener('dblclick', event => {
        const row = event.target.closest('.pp-box:not(.is-settled) .pp-row.is-editable');
        if (!row || event.target.closest('button, input')) return;
        ppState.editing = row.dataset.sid;
        renderSharedPanel();
        panel.querySelector('.pp-row-form [name="description"]')?.focus();
      });
      panel.addEventListener('submit', event => {
        const renameForm = event.target.closest('.pp-rename');
        if (renameForm) { event.preventDefault(); return renameSharedPerson(renameForm); }
        const noteForm = event.target.closest('.pp-note-form');
        if (noteForm) { event.preventDefault(); return saveSharedNote(noteForm); }
        const edit = event.target.closest('.pp-row-form');
        if (edit) { event.preventDefault(); return saveSharedEdit(edit); }
        const add = event.target.closest('.pp-add');
        if (!add) return;
        event.preventDefault();
        saveSharedAdd(add);
      });
      window.addEventListener('popstate', () => {
        const wanted = /^#people/.test(location.hash);
        if (wanted && !peoplePageOpen()) openSharedPanel(null, { push: false });
        else if (!wanted && peoplePageOpen()) closePeoplePage({ fromHistory: true });
      });
      // Esc cancels the innermost thing that is open here, one at a time: a note being changed, an entry being edited, the add pane,
      // the open notes, the settle panel. It never leaves the page (the Ledger button does that).
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !peoplePageOpen() || document.querySelector('dialog[open]')) return;
        if (ppState.renaming) ppState.renaming = '';
        else if (ppState.noteEdit) ppState.noteEdit = '';
        else if (ppState.editing) ppState.editing = '';
        else if (ppState.adding) ppState.adding = '';
        else if (ppState.notesOpen.size) ppState.notesOpen.clear();
        else if (ppState.settleOpen) ppState.settleOpen = false;
        else return;
        event.preventDefault();
        renderSharedPanel();
      });
      const mark = document.querySelector('#shared-mark-form');
      mark.addEventListener('input', updateSharedMarkHint);
      mark.addEventListener('change', updateSharedMarkHint);
      mark.addEventListener('click', event => {
        const quick = event.target.closest('[data-his]');
        if (!quick) return;
        mark.elements.his.value = quick.dataset.his;
        updateSharedMarkHint();
      });
      mark.addEventListener('submit', event => {
        event.preventDefault();
        saveSharedMark(mark);
      });
      document.querySelector('#shared-mark-stop').addEventListener('click', stopSharing);
    }
    function openMergeDialog(month, property, kind) {
      if (isViewer) return viewOnly();
      Object.assign(mergeState, { month, property, kind, picked: new Set() });
      const list = mergeCandidates();
      if (list.length < 2) return showToast('Close at least two of them first.');
      document.querySelector('#merge-dialog-title').textContent = `Merge settled ${(window.LedgerBlueprints.GROUPS[kind] || window.LedgerBlueprints.GROUPS.settlement).one}s`;
      document.querySelector('#merge-where').textContent = `${regions[property].code} · ${panelScope(month, property).label}`;
      document.querySelector('#merge-error').hidden = true;
      renderMergeDialog();
      document.querySelector('#merge-dialog').showModal();
    }
    function setupMergeDialog() {
      const dialog = document.querySelector('#merge-dialog');
      if (!dialog) return;
      const form = document.querySelector('#merge-form');
      form.addEventListener('change', event => {
        const pick = event.target.closest('[data-merge-pick]');
        if (!pick) return;
        const name = pick.dataset.mergePick;
        if (pick.checked) mergeState.picked.add(name); else mergeState.picked.delete(name);
        document.querySelector('#merge-error').hidden = true;
        renderMergeTarget();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const error = document.querySelector('#merge-error');
        const names = mergeCandidates().map(section => section.name).filter(name => mergeState.picked.has(name));
        if (names.length < 2) {
          error.textContent = 'Pick at least two.';
          error.hidden = false;
          return;
        }
        const target = document.querySelector('#merge-target').value || names[0];
        mergeSections(mergeState.month, mergeState.property, mergeState.kind, names, target);
        dialog.close();
      });
    }
    function setupMonthSettings() {
      const dialog = document.querySelector('#month-settings-dialog');
      const form = document.querySelector('#month-settings-form');
      form.addEventListener('change', event => {
        const active = event.target.closest('[data-month-active]');
        if (active) monthState.setup[active.dataset.monthActive].active = active.checked;
        const carry = event.target.closest('[data-month-carry]');
        if (carry) monthState.setup[carry.dataset.monthCarry].carry = carry.checked;
        if (active) renderMonthSettings();
        // A custom section's counting rule: how it counts in the month, and which side positive amounts go to.
        const rule = event.target.closest('[data-side-mode]');
        const block = rule?.closest('[data-currency]');
        if (rule && block) {
          const section = monthSectionsFor(block.dataset.currency)[Number(rule.closest('.config-section').dataset.sectionIndex)];
          ExpenseStore.ensureCalc(section)[rule.dataset.sideMode].mode = rule.value;
          monthState.dirty.add(block.dataset.currency);
        }
        const sectionOf = element => {
          const holder = element.closest('[data-currency]');
          const box = element.closest('.config-section');
          if (!holder || !box) return null;
          monthState.dirty.add(holder.dataset.currency);
          return monthSectionsFor(holder.dataset.currency)[Number(box.dataset.sectionIndex)];
        };
        // What a subsection of a settlement or a pot stands for.
        const roleField = event.target.closest('[data-section-role]');
        if (roleField) {
          const section = sectionOf(roleField);
          if (section) {
            section.roles ||= {};
            section.roles[roleField.dataset.sectionRole] = roleField.value;
          }
        }
        // Closing one off, or opening it again.
        const closedBox = event.target.closest('[data-section-closed]');
        if (closedBox) {
          const section = sectionOf(closedBox);
          if (section && closedBox.checked) Object.assign(section, { closed: true, closedOn: section.closedOn || todayKey().slice(0, 10) });
          else if (section) { delete section.closed; delete section.closedOn; }
          if (section) renderMonthSections();
        }
      });
      form.addEventListener('input', event => {
        const name = event.target.closest('.config-section-name');
        const block = event.target.closest('[data-currency]');
        if (!name || !block) return;
        monthSectionsFor(block.dataset.currency)[Number(name.closest('.config-section').dataset.sectionIndex)].name = name.value;
        monthState.dirty.add(block.dataset.currency);
      });
      form.addEventListener('click', event => {
        const block = event.target.closest('#month-sections [data-currency]');
        if (!block) return;
        const key = block.dataset.currency;
        const list = monthSectionsFor(key);
        const box = event.target.closest('.config-section');
        const typeButton = event.target.closest('[data-section-type]');
        const changed = (typeButton && box) || (event.target.closest('[data-section-kind]') && box) || (event.target.closest('[data-remove-section]') && box) || event.target.closest('[data-month-add-section]');
        if (!changed) return;
        const kindButton = event.target.closest('[data-section-kind]');
        if (kindButton && box) {
          const section = list[Number(box.dataset.sectionIndex)];
          const was = ExpenseStore.sectionKind(section);
          section.kind = kindButton.dataset.sectionKind;
          if (was !== section.kind) {
            section.roles = {};
            section.calc = ExpenseStore.defaultCalc(section.kind);
          }
        } else if (typeButton) list[Number(box.dataset.sectionIndex)].type = typeButton.dataset.sectionType;
        else if (box) list.splice(Number(box.dataset.sectionIndex), 1);
        else list.push({ name: '', originalName: null, type: 'expense', subsections: [] });
        monthState.dirty.add(key);
        renderMonthSections();
        if (!box) document.querySelector(`#month-sections [data-currency="${key}"] .config-section:last-child .config-section-name`)?.focus();
      });
      form.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.matches('.config-section-name')) event.preventDefault();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const { year, month, setup } = monthState;
        const error = document.querySelector('#month-settings-error');
        const fail = message => {
          error.textContent = message;
          error.hidden = false;
        };
        if (!Object.values(setup).some(item => item.active)) return fail('Keep at least one currency on.');
        const edited = [...monthState.dirty].filter(key => setup[key].active);
        for (const key of edited) {
          const names = monthSectionsFor(key).map(section => section.name.trim().toLowerCase());
          if (names.some(name => !name)) return fail(`${regions[key].code}: every section needs a name.`);
          if (new Set(names).size !== names.length) return fail(`${regions[key].code}: section names must be unique.`);
        }
        let renamed = false;
        edited.forEach(key => {
          const list = monthSectionsFor(key);
          // Entries follow a section renamed here, in this month and currency only.
          list.forEach(section => {
            const name = section.name.trim();
            if (!section.originalName || section.originalName === name) return;
            transactions.forEach(item => {
              if (item.property === key && item.date.startsWith(keyOf(year, month)) && item.section === section.originalName) {
                item.section = name;
                renamed = true;
              }
            });
          });
          // Keep every setting a section has (custom sections' block flag and counting rule), not just its name and type.
          // A subsection added or renamed here gets its role settled now, so nothing is left without one.
          list.filter(section => section.type === 'net').forEach(section => ExpenseStore.ensureCalc(section));
          trackSave(store.saveMonthSections(year, month, key, list.map(({ originalName, ...section }) => ({ ...section, name: section.name.trim(), subsections: [...section.subsections] }))));
        });
        if (renamed) saveTransactions();
        trackSave(store.saveMonthSetup(year, month, setup));
        dialog.close();
        renderLedger();
        showToast(`Saved ${monthLabel(new Date(year, month, 1))} settings.`);
      });
    }

    // ---- Year configuration (months.html) ----
    // Edits are held as per-year drafts so the user can hop between year boxes; Save validates and writes every touched year.
    // A year's currencies are { <cur>: { from: <month name>, opening, carryIn } }: active from `from` (months can override),
    // opening either on the previous year's closing (carryIn) or on the amount set here.
    const configState = { year: null, drafts: {}, events: {} };
    const toMajor = minor => String(Math.round(Number(minor || 0) / 100));
    function draftFromYear(year) {
      const node = store.year(year);
      return {
        dirty: false,
        from: Object.fromEntries(store.currencyKeys().map(key => [key, node?.currencies[key]?.from || ''])),
        openings: Object.fromEntries(store.currencyKeys().map(key => [key, toMajor(node?.currencies[key]?.opening)])),
        carryIn: Object.fromEntries(store.currencyKeys().map(key => [key, Boolean(node?.currencies[key]?.carryIn)]))
      };
    }
    function configDraft(year) {
      configState.drafts[year] ||= draftFromYear(year);
      return configState.drafts[year];
    }
    const draftCurrencies = draft => store.currencyKeys().filter(key => draft.from[key]);
    function markConfigDirty() {
      configDraft(configState.year).dirty = true;
      document.querySelector(`[data-config-year="${configState.year}"]`)?.classList.add('is-dirty');
    }
    // LinkedIn-style tag field: type and press Enter or comma, paste a comma list, Backspace removes the last chip, × removes any chip.
    // suggestions(values) → names to offer while typing (see suggest); a picked name is added as one chip.
    function chipInput({ values, label, placeholder, countFor = () => 0, onChange = () => {}, suggestions = null }) {
      const root = document.createElement('div');
      root.className = 'chip-field';
      root.innerHTML = `<div class="chip-input"><input type="text" name="chip-input" aria-label="${escapeHtml(label)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off"></div><p class="chip-hint" aria-live="polite"></p>`;
      const box = root.querySelector('.chip-input');
      const input = root.querySelector('input');
      const hint = root.querySelector('.chip-hint');
      const draw = () => {
        box.querySelectorAll('.chip').forEach(chip => chip.remove());
        values.forEach((value, index) => {
          const count = countFor(value);
          const chip = document.createElement('span');
          chip.className = 'chip';
          chip.innerHTML = `<span>${escapeHtml(value)}</span>${count ? `<small title="${count} ${count === 1 ? 'entry' : 'entries'} this month">${count}</small>` : ''}<button type="button" aria-label="Remove ${escapeHtml(value)}" data-chip-index="${index}">×</button>`;
          box.insertBefore(chip, input);
        });
        input.placeholder = values.length ? '' : placeholder;
      };
      const say = message => { hint.textContent = message; root.classList.toggle('has-hint', Boolean(message)); };
      const add = (raw, { whole = false } = {}) => {
        const problems = [];
        (whole ? [raw] : raw.split(/[,\n]/)).map(part => part.trim().replace(/\s+/g, ' ')).filter(Boolean).forEach(part => {
          const value = part.slice(0, 40);
          if (values.some(existing => nameKey(existing) === nameKey(value))) return problems.push(`"${value}" is already added.`);
          values.push(value);
        });
        input.value = '';
        say(problems.join(' '));
        draw();
        onChange();
      };
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ',' || (event.key === 'Tab' && input.value.trim())) {
          event.preventDefault();
          add(input.value);
        } else if (event.key === 'Backspace' && !input.value && values.length) {
          values.pop();
          say('');
          draw();
          onChange();
        }
      });
      input.addEventListener('paste', event => {
        const text = event.clipboardData.getData('text');
        if (!/[,\n]/.test(text)) return;
        event.preventDefault();
        add(`${input.value},${text}`);
      });
      input.addEventListener('blur', () => { if (input.value.trim()) add(input.value); });
      box.addEventListener('click', event => {
        const remove = event.target.closest('[data-chip-index]');
        if (remove) {
          values.splice(Number(remove.dataset.chipIndex), 1);
          say('');
          draw();
          onChange();
        }
        input.focus();
      });
      if (suggestions) suggest.attach(input, { items: () => suggestions(values), onPick: item => { add(item.name, { whole: true }); input.focus(); } });
      draw();
      return root;
    }
    // One row per currency: the month it starts, and what the year opens on (last year's closing, or a set amount).
    function renderConfigCurrencies() {
      const year = configState.year;
      const draft = configDraft(year);
      const previousYear = store.year(year - 1) ? year - 1 : null;
      document.querySelector('#config-currencies').innerHTML = store.currencyKeys().map(key => {
        const region = regions[key];
        const used = Boolean(draft.from[key]);
        const closing = previousYear ? store.yearTotals(previousYear, key).closing : 0;
        const carryNote = !previousYear ? `no ${year - 1} in Firebase` : `${closing < 0 ? '−' : '+'}${formatMoney(Math.abs(closing), key)} as ${closing < 0 ? 'an expense' : 'income'}`;
        return `<div class="config-currency${used ? '' : ' is-off'}">
          <span class="config-cur-code"><span class="cur-dot ${region.color}"></span>${escapeHtml(region.code)}</span>
          <label class="money-field"><select name="from-${key}" data-config-from="${key}" aria-label="${escapeHtml(region.code)} starts">${['', ...MONTH_NAMES].map(name => `<option value="${name}"${draft.from[key] === name ? ' selected' : ''}>${name ? `from ${name}` : 'Not used this year'}</option>`).join('')}</select></label>
          ${used ? `<label class="check-field"><input type="checkbox" name="carry-in-${key}" data-config-carry-in="${key}"${draft.carryIn[key] ? ' checked' : ''}${previousYear ? '' : ' disabled'}><span>Bring in ${year - 1} closing <em>${escapeHtml(carryNote)}</em></span></label>
          <label class="money-field${draft.carryIn[key] ? ' is-disabled' : ''}"><span>Opening</span><input type="number" name="opening-${key}" step="1" inputmode="numeric" value="${escapeHtml(draft.openings[key])}" data-config-money="openings" data-property="${key}" aria-label="${escapeHtml(region.code)} opening balance"${draft.carryIn[key] ? ' disabled' : ''}></label>` : ''}
        </div>`;
      }).join('') || '<span class="config-muted">No currencies in Firebase</span>';
    }
    function renderConfig() {
      const year = configState.year;
      const years = store.yearIds().map(Number).reverse();
      document.querySelector('#year-settings-title').textContent = year ? `${year} configuration` : 'No years yet';
      document.querySelector('#config-years').innerHTML = years.map(value => {
        const summary = configState.drafts[value] || draftFromYear(value);
        const currencies = draftCurrencies(summary).map(key => `${regions[key].code}${summary.from[key] === 'January' ? '' : ` from ${summary.from[key].slice(0, 3)}`}`);
        return `<button type="button" class="config-year${value === year ? ' is-active' : ''}${summary.dirty ? ' is-dirty' : ''}" data-config-year="${value}" aria-pressed="${value === year}"><strong>${value}</strong><span>${currencies.join(' · ') || 'No currency'}</span></button>`;
      }).join('');
      document.querySelector('.config-body').hidden = !year;
      if (!year) return;
      renderConfigCurrencies();
      renderConfigEvents();
      document.querySelector('#year-settings-error').hidden = true;
    }
    // ---- Special events of the year: listed here, added with +, saved with the dialog ----
    // Each event shows at the top of its year's months, like a month with its own name, with a panel for each currency it
    // is tagged with.
    function eventDraft(year) {
      configState.events[year] ||= store.eventsOfYear(year).map(event => ({ id: event.id, name: event.name, include: event.include, currencies: [...event.currencies], removed: false }));
      return configState.events[year];
    }
    // A currency an event already has entries in stays tagged; it can be turned off once those entries are gone.
    const eventCurrencyLocked = (row, key) => Boolean(row.id && store.eventItems(row.id, key).length);
    // Currency tags offered for an event: the year's currencies, plus any the event already uses.
    function eventCurrencyChips(row, year) {
      const used = row.id ? store.eventCurrencies(row.id) : [];
      const keys = store.ordered([...store.yearCurrencies(year), ...row.currencies, ...used]);
      return `<div class="event-currencies" role="group" aria-label="Currencies for ${escapeHtml(row.name || 'this event')}">${keys.map(key => {
        const on = row.currencies.includes(key) || eventCurrencyLocked(row, key);
        const locked = eventCurrencyLocked(row, key);
        const title = locked ? `Has ${regions[key].code} entries` : `${on ? 'Remove' : 'Add'} ${regions[key].code}`;
        return `<button type="button" class="event-currency" data-event-currency="${key}" aria-pressed="${on}" title="${escapeHtml(title)}"${locked ? ' aria-disabled="true"' : ''}><span class="cur-dot ${regions[key].color}"></span>${escapeHtml(regions[key].code)}</button>`;
      }).join('')}</div>`;
    }
    function renderConfigEvents() {
      const year = configState.year;
      const rows = eventDraft(year);
      const visible = rows.map((row, index) => ({ row, index })).filter(({ row }) => !row.removed);
      document.querySelector('#config-events').innerHTML = visible.map(({ row, index }) => {
        const entries = row.id ? store.eventItems(row.id).filter(item => !item.parentId).length : 0;
        return `<div class="config-event" data-event-index="${index}">
          <i class="ti ti-star-filled" aria-hidden="true"></i>
          <input class="config-event-name" name="event-name" value="${escapeHtml(row.name)}" placeholder="Event name, e.g. Marriage" aria-label="Event name" maxlength="60" autocomplete="off">
          <span class="config-usage">${entries ? `${entries} ${entries === 1 ? 'entry' : 'entries'}` : ''}</span>
          ${eventCurrencyChips(row, year)}
          <label class="event-switch" title="Also count this event's entries in the months they happened"><input type="checkbox" name="event-include" data-event-include${row.include ? ' checked' : ''}><span class="event-switch-track" aria-hidden="true"></span><span>Show in months</span></label>
          <button type="button" class="icon-button config-remove" data-remove-event aria-label="Delete ${escapeHtml(row.name || 'event')}" title="Delete event"><i class="ti ti-trash" aria-hidden="true"></i></button>
        </div>`;
      }).join('');
    }
    // Saves the year's event changes: new events, renames, Show in months, and deletions (after confirming any with entries).
    function saveConfigEvents() {
      const changed = [];
      for (const [year, rows] of Object.entries(configState.events)) {
        const kept = rows.filter(row => !row.removed);
        const names = kept.map(row => nameKey(row.name));
        if (names.some(name => !name)) return { problem: `${year}: every event needs a name.`, year };
        if (new Set(names).size !== names.length) return { problem: `${year}: event names must be unique.`, year };
        if (kept.some(row => !row.currencies.length)) return { problem: `${year}: every event needs a currency.`, year };
      }
      // A name may also not repeat an event of another year, so the same event is never created twice.
      const removed = new Set(Object.values(configState.events).flat().filter(row => row.removed && row.id).map(row => row.id));
      for (const [year, rows] of Object.entries(configState.events)) {
        for (const row of rows.filter(item => !item.removed)) {
          const clash = store.eventList().find(other => other.id !== row.id && !removed.has(other.id) && nameKey(other.name) === nameKey(row.name)
            && !(configState.events[other.year] || []).some(item => item.id === other.id && nameKey(item.name) !== nameKey(row.name)));
          if (clash && clash.year !== Number(year)) return { problem: `“${row.name.trim()}” already exists in ${clash.year}. Open ${clash.year} to use it, or choose another name.`, year };
        }
      }
      const doomed = Object.values(configState.events).flat().filter(row => row.removed && row.id);
      const withEntries = doomed.filter(row => store.eventItems(row.id).length);
      if (withEntries.length && !window.confirm(`Delete ${withEntries.map(row => `“${store.eventName(row.id)}”`).join(', ')} and all ${withEntries.length === 1 ? 'its' : 'their'} entries? This cannot be undone.`)) return { problem: 'Nothing was deleted.', cancelled: true };
      doomed.forEach(row => {
        trackSave(store.deleteEvent(row.id));
        expandedMonths.delete(`ev:${row.id}`);
        changed.push(`deleted ${row.name}`);
      });
      Object.entries(configState.events).forEach(([year, rows]) => rows.filter(row => !row.removed).forEach(row => {
        const name = row.name.trim().replace(/\s+/g, ' ');
        if (!row.id) {
          const id = `ev-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
          trackSave(store.createEvent(id, name, Number(year), row.currencies));
          store.events[id].currencies.forEach(key => store.ownEventSections(id, key));
          trackSave(store.saveEventMeta(id, { sections: store.events[id].sections, ...(row.include && { include: true }) }));
          expandedMonths.add(`ev:${id}`);
          setSpecialMode(true);
          changed.push(`added ${name}`);
          return;
        }
        const fields = {};
        if (name !== store.eventName(row.id)) {
          // The section named after the event follows the new name, in its list and on its entries.
          const old = nameKey(store.eventName(row.id));
          const lists = store.events[row.id].sections;
          const named = Object.values(lists).flat().filter(section => nameKey(section.name) === old);
          if (named.length) {
            named.forEach(section => { section.name = name; });
            store.eventItems(row.id).filter(item => item.section && nameKey(item.section) === old).forEach(item => { item.section = name; });
            fields.sections = lists;
            saveTransactions();
          }
          fields.name = name;
        }
        if (row.include !== store.events[row.id].include) fields.include = row.include;
        const currencies = store.ordered(row.currencies);
        if (currencies.join() !== store.ordered(store.events[row.id].currencies).join()) fields.currencies = currencies;
        if (Object.keys(fields).length) {
          trackSave(store.saveEventMeta(row.id, fields));
          changed.push(`updated ${name}`);
        }
      }));
      saveExpandedMonths();
      return { changed };
    }
    function showConfigYear(year) {
      configState.year = store.year(year) ? year : null;
      renderConfig();
    }
    function openYearSettings(year) {
      if (isViewer) return viewOnly();
      const dialog = document.querySelector('#year-settings-dialog');
      if (!dialog) return;
      configState.drafts = {};
      configState.events = {};
      showConfigYear(year);
      dialog.showModal();
    }
    // Next year sets itself up once it is four months away (from September): it takes this year's currencies and brings
    // in their closing balances. Its months start with no sections.
    function ensureNextYear() {
      const today = new Date();
      const next = today.getFullYear() + 1;
      const current = store.year(next - 1);
      if (today.getMonth() < 8 || store.year(next) || !current) return;
      const currencies = Object.fromEntries((current.metadata.currencies || []).map(key => [key, { from: 'January', opening: 0, carryIn: true }]));
      if (Object.keys(currencies).length) saveYearConfig(next, { currencies });
    }
    function validateDraft(draft) {
      if (!draftCurrencies(draft).length) return 'Choose a start month for at least one currency.';
      const amounts = draftCurrencies(draft).filter(key => !draft.carryIn[key]).map(key => draft.openings[key]);
      if (amounts.some(value => String(value).trim() !== '' && !Number.isFinite(Number(value)))) return 'Opening balance must be a number.';
      return '';
    }
    function setupYearConfig() {
      const dialog = document.querySelector('#year-settings-dialog');
      const form = document.querySelector('#year-settings-form');
      if (!dialog || !form) return;
      document.querySelector('#config-years').addEventListener('click', event => {
        const button = event.target.closest('[data-config-year]');
        if (button) showConfigYear(Number(button.dataset.configYear));
      });
      form.addEventListener('input', event => {
        const draft = configDraft(configState.year);
        const money = event.target.closest('[data-config-money]');
        if (money) draft[money.dataset.configMoney][money.dataset.property] = money.value;
        const from = event.target.closest('[data-config-from]');
        if (from) draft.from[from.dataset.configFrom] = from.value;
        const carryIn = event.target.closest('[data-config-carry-in]');
        if (carryIn) draft.carryIn[carryIn.dataset.configCarryIn] = carryIn.checked;
        if (from || carryIn) renderConfigCurrencies();
        if (money || from || carryIn) markConfigDirty();
      });
      const eventRow = target => {
        const row = target.closest('.config-event');
        return row ? eventDraft(configState.year)[Number(row.dataset.eventIndex)] : null;
      };
      form.addEventListener('input', event => {
        const row = eventRow(event.target);
        if (row && event.target.matches('.config-event-name')) row.name = event.target.value;
      });
      form.addEventListener('change', event => {
        const row = eventRow(event.target);
        if (row && event.target.matches('[data-event-include]')) row.include = event.target.checked;
      });
      form.addEventListener('click', event => {
        if (event.target.closest('#config-add-event')) {
          const first = store.yearCurrencies(configState.year)[0] || store.currencyKeys()[0];
          eventDraft(configState.year).push({ id: null, name: '', include: false, currencies: first ? [first] : [], removed: false });
          renderConfigEvents();
          return document.querySelector('#config-events .config-event:last-child .config-event-name')?.focus();
        }
        const chip = event.target.closest('[data-event-currency]');
        if (chip) {
          const row = eventRow(chip);
          const key = chip.dataset.eventCurrency;
          const error = document.querySelector('#year-settings-error');
          const on = row.currencies.includes(key);
          const problem = eventCurrencyLocked(row, key) ? `“${row.name.trim() || 'This event'}” has ${regions[key].code} entries, so ${regions[key].code} stays on.`
            : on && row.currencies.length === 1 ? 'An event needs at least one currency.' : '';
          error.textContent = problem;
          error.hidden = !problem;
          if (problem) return;
          row.currencies = on ? row.currencies.filter(item => item !== key) : [...row.currencies, key];
          renderConfigEvents();
          return document.querySelector(`#config-events [data-event-index="${chip.closest('.config-event').dataset.eventIndex}"] [data-event-currency="${key}"]`)?.focus();
        }
        const remove = event.target.closest('[data-remove-event]');
        if (remove) {
          eventRow(remove).removed = true;
          renderConfigEvents();
        }
      });
      // Enter inside a plain field should not save the whole dialog by accident.
      form.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.matches('input')) event.preventDefault();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const error = document.querySelector('#year-settings-error');
        const touched = Object.entries(configState.drafts).filter(([, draft]) => draft.dirty);
        for (const [year, draft] of touched) {
          const problem = validateDraft(draft);
          if (problem) {
            configState.year = Number(year);
            renderConfig();
            error.textContent = `${year}: ${problem}`;
            error.hidden = false;
            return;
          }
        }
        const events = saveConfigEvents();
        if (events.problem) {
          if (events.year) {
            configState.year = Number(events.year);
            renderConfig();
          }
          error.textContent = events.problem;
          error.hidden = false;
          return;
        }
        touched.forEach(([year, draft]) => {
          const currencies = Object.fromEntries(draftCurrencies(draft).map(key => [key, { from: draft.from[key], opening: Math.round(Number(draft.openings[key] || 0) * 100), carryIn: draft.carryIn[key] }]));
          saveYearConfig(Number(year), { currencies });
        });
        dialog.close();
        renderLedger();
        const parts = [...(touched.length ? [`saved ${touched.map(([year]) => year).join(' & ')} settings`] : []), ...events.changed];
        showToast(parts.length ? `${parts.join(', ').replace(/^./, char => char.toUpperCase())}.` : 'No changes to save.');
      });
    }
    // ---- Search (ledger-search.js): every entry and note, by date or word in either script ----
    // Rows carry where they live (month or ★ event, section › subsection) and how to open them in the ledger.
    function searchRows(year) {
      const byId = new Map(transactions.map(item => [item.id, item]));
      const rows = [];
      transactions.forEach(item => {
        const rowYear = Number(item.date.slice(0, 4));
        if (year && rowYear !== year) return;
        const parent = item.parentId ? byId.get(item.parentId) : null;
        const head = parent || item;
        const headYear = Number(head.date.slice(0, 4));
        const monthIndex = Number(head.date.slice(5, 7)) - 1;
        const eventName = head.eventId ? store.eventName(head.eventId) : '';
        const section = head.eventId ? (head.section || eventName) : store.summarySection(head, store.sections(headYear, monthIndex, head.property)).name;
        const mKey = head.eventId ? `ev:${head.eventId}` : keyOf(headYear, monthIndex);
        rows.push({
          id: item.id, parentId: item.parentId || null, year: rowYear, date: item.date, kind: item.parentId ? 'note' : 'entry', tags: item.tags || [],
          description: item.description, comment: item.place || '', parent: parent?.description || '',
          type: head.type, amount: item.parentId ? Number(item.amount) : store.entryTotal(item.id), property: item.property,
          where: head.eventId ? `★ ${eventName}` : monthLabel(new Date(headYear, monthIndex, 1)), crumbs: `${section} › ${head.category}`,
          category: head.category, section, eventName,
          jump: { year: headYear, mKey, property: head.property, type: head.type, entryId: head.id, noteId: item.parentId ? item.id : null, category: head.category }
        });
      });
      return rows;
    }
    // Opens a result in the ledger: its year and month (or event), its subsection, and its entry's notes for a note;
    // then scrolls it into view and makes it glow. Only already-loaded data is shown; a month not yet fetched is loaded.
    async function openSearchResult({ year, mKey, property, entryId, noteId, category }) {
      // Special events live under the Special tab; anything else under its year.
      setSpecialMode(mKey.startsWith('ev:'));
      if (!specialMode && currentMonth.getFullYear() !== year) selectLedgerYear(year);
      expandedMonths.add(mKey);
      saveExpandedMonths();
      // The currency being opened must be among the panels showing.
      const chosen = monthCurrencies.get(mKey);
      if (chosen && !chosen.includes(property)) {
        monthCurrencies.set(mKey, [...chosen, property]);
        saveMonthCurrencies();
      }
      if (noteId && entryId) expandedEntries.add(entryId);
      if (!mKey.startsWith('ev:')) {
        const [y, m] = yearMonthOf(mKey);
        if (!store.isLoaded(y, m)) await store.ensureMonth(y, m);
      }
      renderLedger();
      const block = document.querySelector(`.month-block[data-month-key="${CSS.escape(mKey)}"]`);
      if (!block) return showToast('Could not find that in the ledger.');
      const lineOf = el => el?.closest('.ledger-entry-line');
      let target = noteId ? block.querySelector(`[data-note-id="${CSS.escape(noteId)}"] .ledger-entry-line`) : null;
      target ||= entryId ? lineOf(block.querySelector(`[data-toggle-entry][data-entry-id="${CSS.escape(entryId)}"]`)) : null;
      target ||= [...block.querySelectorAll(`.ledger-panel[data-property="${CSS.escape(property)}"] .ledger-cat`)]
        .find(cat => catName(cat) === category)?.querySelector(':scope > summary');
      target ||= block.querySelector('.month-ledger-head');
      for (let details = target.closest('details'); details; details = details.parentElement.closest('details')) details.open = true;
      target.classList.remove('is-search-hit');
      void target.offsetWidth; // restart the glow when the same row is opened twice
      target.classList.add('is-search-hit');
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    // ---- Hashtags: a tag given by gesture (right-click or two-finger tap on a row), or #word in an entry's description or
    // comment, or in its subsection's or section's name, groups entries
    // across every month, year and event; a note can carry its own. The ★ page lists every tag and sums each one up.
    function hashtagIndex() {
      const tags = new Map();
      searchRows(null).forEach(row => {
        const own = LedgerSearch.rowTags(row, `${row.description} ${row.comment}`);
        const fromNames = row.kind === 'entry' ? LedgerSearch.hashtags(`${row.category} ${row.section}`) : [];
        new Set([...own, ...fromNames]).forEach(tag => {
          const entry = tags.get(tag) || { tag, rows: [], latest: '' };
          entry.rows.push(row);
          if (row.date > entry.latest) entry.latest = row.date;
          tags.set(tag, entry);
        });
      });
      // A tagged note inside a tagged entry is already in the entry's amount.
      tags.forEach(entry => {
        const ids = new Set(entry.rows.map(row => row.id));
        entry.rows = entry.rows.filter(row => !(row.kind === 'note' && ids.has(row.parentId)));
      });
      return [...tags.values()].sort((a, b) => b.latest.localeCompare(a.latest) || a.tag.localeCompare(b.tag));
    }
    // Income and expenses per currency: income entries and positive custom-section amounts in, the rest out.
    function hashtagSums(rows) {
      const sums = new Map();
      rows.forEach(row => {
        const sum = sums.get(row.property) || { in: 0, out: 0 };
        const incoming = row.type === 'income' || (row.type === 'net' && row.amount > 0);
        sum[incoming ? 'in' : 'out'] += Math.abs(row.amount);
        sums.set(row.property, sum);
      });
      return [...sums].sort(([a], [b]) => store.currencyKeys().indexOf(a) - store.currencyKeys().indexOf(b));
    }
    // ---- Copy and paste: a section (or all of Income or Expenses), a subsection or an entry, from any month or special
    // event into another. A paste copies the names only, or the entries too ("with entries"); copied entries keep their
    // amounts, signs, formulas, notes and tags, take the target's month (same day, within it) or keep their date in an event,
    // and are new rows: the source is never changed. Entries are copied only within one currency.
    let clipboard = null; // { kind: 'sections' | 'subsection' | 'entry', mKey, property, label, ... }
    let copySeq = 0;
    const newRowId = () => `new-${Date.now()}-${++copySeq}`;
    const scopeName = (mKey, property) => `${mKey.startsWith('ev:') ? `★ ${store.eventName(mKey.slice(3))}` : panelScope(mKey, property).label} ${regions[property]?.code || property}`;
    // The date a copied row takes in the target: the same day in the target month, or its own full date in an event.
    function dateIn(mKey, date) {
      if (mKey.startsWith('ev:')) return date;
      const [year, monthIndex] = yearMonthOf(mKey);
      const last = new Date(year, monthIndex + 1, 0).getDate();
      const day = Number(date.slice(8, 10));
      // Day 0 is not a day. It marks a row that stands for a group rather than something that happened on a date (see
      // the level-shifting paste below), so it is carried through rather than nudged to the first of the month.
      if (day === 0) return `${mKey}-00`;
      return `${mKey}-${String(Math.min(day || 1, last)).padStart(2, '0')}`;
    }
    // Copies one entry (and its notes) into a target panel, under the given section and subsection.
    // Income and Expenses hold an amount as a plain size: the block it sits in is what says which way the money went,
    // which is why they refuse a negative one. A settlement or a pot holds it signed, because one section has to show
    // both directions at once. So a row moved between them keeps the direction of the money rather than the number:
    // £500 of expense becomes −£500 inside a settlement, and comes back out of one as £500 again.
    const amountAcross = (amount, from, to) => {
      if (from === to) return amount;
      if (to === 'net') return from === 'expense' ? -Math.abs(amount) : Math.abs(amount);
      return Math.abs(amount);
    };
    // Whether that move turns money in into money out, or the other way. It happens when a block cannot say what the
    // row used to mean — cash that came in, dropped into Expenses — and the ledger says so rather than quietly flipping.
    const flipsAcross = (amount, from, to) => {
      if (from === to || !Number(amount)) return false;
      const wasIn = from === 'net' ? Number(amount) > 0 : from === 'income';
      const isIn = to === 'net' ? amountAcross(amount, from, to) > 0 : to === 'income';
      return wasIn !== isIn;
    };
    // A subsection arriving from Income or Expenses has never had a role, and the section default ("Paid for the
    // group") is wrong for half of them: money coming back is not another thing you paid for. So it takes the role
    // that matches the way its money goes, and the settlement's figures read right the moment it lands.
    const roleArriving = (into, from) => {
      const kindKey = ExpenseStore.sectionKind(into);
      if (from === 'net') return ExpenseStore.SECTION_ROLES.fallback[kindKey];
      if (kindKey === 'savings') return from === 'income' ? 'return' : 'save';
      if (kindKey !== 'settlement') return ExpenseStore.SECTION_ROLES.fallback[kindKey];
      return from === 'income' ? 'settle' : 'cost';
    };
    // Counted while a paste runs, and reported once when it finishes: a row whose money changed direction is still
    // pasted, but the reader is told, because the figure stays the same size while meaning the opposite.
    let crossed = 0;
    const crossedNote = () => (crossed ? ` ${crossed} ${crossed === 1 ? 'row' : 'rows'} changed direction — check the sign.` : '');
    // A row carried into another block: its amount is converted, and a formula that no longer works out the amount it
    // is shown against is dropped, because a stale formula on a converted row would read as the truth.
    const carryRow = (row, type) => {
      // No block to land in means nothing to convert: a row keeps what it is rather than being left typeless, which
      // would drop it out of every bucket the month adds up.
      if (!type) return row;
      const from = row.type || type;
      if (from === type) return row;
      const amount = amountAcross(row.amount, from, type);
      if (flipsAcross(row.amount, from, type)) crossed += 1;
      row.type = type;
      // Only a settlement divides an amount or says what a repayment covered, so a row leaving one stops saying
      // either: both name subsections of the settlement it has just left.
      if (type !== 'net') { delete row.split; delete row.alloc; }
      if (amount !== row.amount) { row.amount = amount; delete row.formula; }
      return row;
    };
    function cloneEntry(item, mKey, property, section, category, type = item.type) {
      const scope = panelScope(mKey, property);
      const copy = carryRow({ ...item, id: newRowId(), property, date: dateIn(mKey, item.date), section, category, ...scope.fields }, type);
      if (!scope.isEvent) delete copy.eventId;
      delete copy.moneyId;
      delete copy.moneyRole;
      delete copy.moneyRef;
      delete copy.groups;
      // What a repayment covered names the
      // subsections of the settlement it was written in, and a copy landing anywhere else would be naming things
      // that are not there — so it arrives saying nothing about what it covers, to be said again where it lands.
      // A copy keeps the sharing (who paid, the friend's part) but gets a key of its own, so the original's settlements never
      // apply to it. It then joins the open series of that person, the same way a new mark does.
      if (item.sid && item.shared) { copy.sid = newSharedKey('sh'); delete copy.series; }
      if (section !== item.section || type !== 'net') delete copy.alloc;
      if (Array.isArray(item.tags)) copy.tags = [...item.tags];
      const notes = transactions.filter(note => note.parentId === item.id).map(note => carryRow({ ...note, id: newRowId(), parentId: copy.id, property, date: dateIn(mKey, note.date), category, ...(Array.isArray(note.tags) ? { tags: [...note.tags] } : {}), ...scope.fields }, type));
      notes.forEach(note => {
        if (!scope.isEvent) delete note.eventId;
      });
      transactions.push(copy, ...notes);
      if (copy.sid) assignSeries(copy, copy.shared.with);
      return 1;
    }
    // ---- pasting across levels ------------------------------------------------------------------
    // The ledger holds Section → Subsection → Entry → Note. Pasting onto a row of another level says "put it here", so
    // what is pasted is reshaped to fit rather than refused: a subsection dropped where entries live becomes one entry
    // holding what it held, and an entry dropped where subsections live becomes a subsection of the same.
    // A row that stands for a group has no day of its own, so it takes day 0 — which is also what tells it apart.
    const NO_DAY = date => `${String(date).slice(0, 7)}-00`;
    // A subsection becomes one entry, and everything it held becomes that entry's notes, in date order.
    // An entry that had notes of its own kept none of its own amount — noteTotal reads the notes instead — so it comes
    // across as a label worth nothing, with its notes beside it. That is what keeps the total the same: counting both
    // the entry and the notes under it would add the same money twice.
    function foldSubsectionIntoEntry(from, into, category, mKey, property) {
      const scope = panelScope(mKey, property);
      const rows = entriesOf(from.mKey, from.property, from.type, from.section, from.name);
      if (rows.some(row => row.moneyId)) {
        showToast('Linked money entries cannot be folded into another entry.');
        return null;
      }
      const date = scope.isEvent ? (rows[0]?.date || ledgerCtx.today()) : NO_DAY(`${mKey}-01`);
      const parent = carryRow({
        id: newRowId(), property, date, section: into.name, category,
        description: from.name, place: '', amount: 0, type: into.type, ...scope.fields
      }, into.type);
      const notes = [];
      const asNote = (row, amount) => {
        const note = carryRow({ ...row, id: newRowId(), parentId: parent.id, property, date: dateIn(mKey, row.date),
          section: into.name, category, amount, ...(Array.isArray(row.tags) ? { tags: [...row.tags] } : {}), ...scope.fields }, into.type);
        delete note.split;
        delete note.alloc;
        delete note.moneyId;
        delete note.moneyRole;
        delete note.moneyRef;
        delete note.groups;
        if (!scope.isEvent) delete note.eventId;
        notes.push(note);
      };
      rows.forEach(row => {
        const kids = transactions.filter(item => item.parentId === row.id);
        // Worth nothing when its notes already carry the money; worth what it says when it has none.
        asNote(row, kids.length ? 0 : Number(row.amount));
        kids.forEach(kid => asNote(kid, Number(kid.amount)));
      });
      transactions.push(parent, ...notes);
      return { entries: 1, notes: notes.length };
    }
    // An entry becomes a subsection: its notes become the entries, each keeping its own date. An entry with no notes
    // becomes the one entry in it, so nothing arrives empty.
    function openEntryIntoSubsection(item, into, mKey, property) {
      const scope = panelScope(mKey, property);
      const name = ExpenseStore.safeKey(String(item.description || 'Pasted').trim().replace(/\s+/g, ' ')) || 'Pasted';
      if (!into.subsections.includes(name)) {
        into.subsections.push(name);
        if (into.type === 'net') (into.roles ||= {})[name] = roleArriving(into, item.type);
      }
      const kids = transactions.filter(row => row.parentId === item.id);
      const made = (kids.length ? kids : [item]).map(row => {
        const made = carryRow({ ...row, id: newRowId(), property, date: dateIn(mKey, row.date), section: into.name,
          category: name, amount: Number(row.amount), ...(Array.isArray(row.tags) ? { tags: [...row.tags] } : {}), ...scope.fields }, into.type);
        delete made.parentId;
        if (!scope.isEvent) delete made.eventId;
        delete made.moneyId;
        delete made.moneyRole;
        delete made.moneyRef;
        delete made.groups;
        return made;
      });
      transactions.push(...made);
      return { name, entries: made.length };
    }
    // The entries of a section (by its name, or listed subsections for older rows without one) in a panel.
    const entriesOf = (mKey, property, type, section, category = null) => {
      const scope = panelScope(mKey, property);
      const own = scope.sections().find(item => item.type === type && item.name === section);
      return transactions.filter(item => !item.parentId && scope.match(item) && item.type === type
        && (category === null || item.category === category)
        && (item.section === section || (!item.section && own?.subsections.includes(item.category))));
    };
    function copySections(mKey, property, type, sectionName) {
      const list = panelScope(mKey, property).sections().filter(item => item.type === type && (!sectionName || item.name === sectionName));
      if (!list.length) return showToast('Nothing to copy here yet.');
      clipboard = { kind: 'sections', mKey, property, type, sections: JSON.parse(JSON.stringify(list)), label: sectionName || (type === 'income' ? 'Income' : 'Expenses') };
      clearPicks();
      showToast(`Copied “${clipboard.label}” (${list.reduce((sum, item) => sum + item.subsections.length, 0)} subsections). Right-click (or long-press on a phone) where it should go, then Paste.`);
    }
    function copySubsection(mKey, property, type, section, name) {
      const home = panelScope(mKey, property).sections().find(item => item.type === type && item.name === section);
      const role = home?.type === 'net' ? ExpenseStore.subsectionRole(home, name) : null;
      const about = home?.subAbout?.[name] || '';
      clipboard = { kind: 'subsection', mKey, property, type, section, name, role, about, label: name };
      clearPicks();
      showToast(`Copied the subsection “${name}”. Paste it on a section in any month or event.`);
    }
    function copyEntry(id) {
      const item = transactions.find(row => row.id === id);
      if (!item) return;
      clipboard = { kind: 'entry', id, property: item.property, type: item.type, label: item.description };
      clearPicks();
      showToast(`Copied the entry “${item.description}”. Paste it on a subsection, or attach it as a note to an entry.`);
    }
    // ---- Cutting rows, one at a time or several together ---------------------------------------
    // Cut on a section, a subsection or an entry puts that row on the clipboard ready to move; cutting another one in
    // the same panel adds it to the same move. The list holds one kind of row, from one month and currency: entries
    // only ever move within a currency, and a list mixing a section with the entries inside it has no sensible meaning
    // when it lands somewhere else. Cutting a row of another kind, or in another panel, starts the list again rather
    // than silently dropping what was there.
    const picks = { kind: null, mKey: null, property: null, type: null, items: [] };
    const PICK_NAMES = { section: ['section', 'sections'], subsection: ['subsection', 'subsections'], entry: ['entry', 'entries'] };
    const pickKey = item => (item.kind === 'entry' ? `entry:${item.id}` : `${item.kind}:${item.type}|${item.section || ''}|${item.category || ''}`);
    const pickCount = () => picks.items.length;
    const pickLabel = (n = pickCount()) => `${n} ${PICK_NAMES[picks.kind][n === 1 ? 0 : 1]}`;
    // The pick a row stands for, or null where picking makes no sense (an event's read-only rows, Income / Expenses
    // as a whole, a block heading).
    function pickFor(target) {
      if (!['section', 'subsection', 'entry'].includes(target.kind)) return null;
      if (target.kind === 'entry') {
        const item = transactions.find(row => row.id === target.id);
        return item ? { kind: 'entry', id: target.id, type: item.type, label: item.description } : null;
      }
      if (!target.section) return null; // Income / Expenses as a whole is not a row to pick
      if (target.kind === 'section') return { kind: 'section', type: target.type, section: target.section, label: target.section };
      return { kind: 'subsection', type: target.type, section: target.section, category: target.category, label: target.category };
    }
    const isPicked = pick => pick && picks.items.some(item => pickKey(item) === pickKey(pick));
    function clearPicks() {
      Object.assign(picks, { kind: null, mKey: null, property: null, type: null, items: [] });
      markPicks();
    }
    // Adds or removes one row of the cut. A row of another kind, or from another panel, starts the list again. The
    // Cut that called this says how it went, so nothing is said here.
    function togglePick(target) {
      const pick = pickFor(target);
      if (!pick) return showToast('That row cannot be cut.');
      const fresh = picks.kind !== pick.kind || picks.mKey !== target.mKey || picks.property !== target.property;
      if (fresh) Object.assign(picks, { kind: pick.kind, mKey: target.mKey, property: target.property, type: pick.type, items: [] });
      const at = picks.items.findIndex(item => pickKey(item) === pickKey(pick));
      if (at >= 0) picks.items.splice(at, 1); else picks.items.push(pick);
      if (!picks.items.length) return clearPicks();
      markPicks();
    }
    // Marks the picked rows in the ledger. Called after every redraw, so a pick survives saving an entry.
    function markPicks() {
      const root = moneyPageOpen() ? '#money-page' : '#ledger';
      document.querySelectorAll(`${root} .is-picked`).forEach(el => el.classList.remove('is-picked'));
      if (!pickCount()) return;
      const panel = document.querySelector(`${root} .month-block[data-month-key="${CSS.escape(picks.mKey)}"] .ledger-panel[data-property="${CSS.escape(picks.property)}"]`);
      if (!panel) return;
      picks.items.forEach(item => {
        const row = item.kind === 'entry'
          ? panel.querySelector(`[data-toggle-entry][data-entry-id="${CSS.escape(item.id)}"]`)?.closest('.ledger-entry-cell')
          : item.kind === 'subsection'
            ? [...panel.querySelectorAll(`.ledger-cat[data-section="${CSS.escape(item.section)}"]`)]
              .find(cat => catName(cat) === item.category)
            : panel.querySelector(`.ledger-type-section[data-section="${CSS.escape(item.section)}"]`);
        row?.classList.add('is-picked');
      });
    }
    // One Cut, one row: the row goes on the clipboard ready to move, and cutting another in the same panel adds it to
    // the same move rather than starting again. Cutting a row that is already cut takes it back out of the move.
    // Nothing leaves where it is until the move lands, so a cut that is never pasted costs nothing.
    function cutRow(target) {
      if (isViewer) return viewOnly();
      togglePick(target);
      if (!pickCount()) { clipboard = null; return showToast('Nothing is cut now.'); }
      clipboard = { kind: 'picks', mode: 'cut', itemKind: picks.kind, mKey: picks.mKey, property: picks.property,
        type: picks.type, items: picks.items.map(item => ({ ...item })), label: pickLabel() };
      showToast(`${pickLabel()} cut. Open the menu where ${pickCount() === 1 ? 'it' : 'they'} should go and choose Move.`);
    }
    // Drops a cut without moving anything: the rows stay exactly where they are.
    function cancelCut() {
      clipboard = null;
      clearPicks();
      showToast('Cut cancelled. Nothing moved.');
    }
    // Whether the clipboard can go to a target ({ kind: 'panel' | 'section' | 'subsection', mKey, property, type, ... }), and
    // whether it may bring its entries along there.
    function pasteFits(target) {
      if (!clipboard || isViewer) return null;
      const sameMoney = clipboard.property === target.property;
      const isEvent = target.mKey.startsWith('ev:');
      if (clipboard.kind === 'sections' && ['panel', 'section'].includes(target.kind)) {
        if (isEvent && clipboard.type === 'net') return null;
        return { entries: sameMoney };
      }
      // A subsection or an entry goes into any of the three blocks, not just the one it came from: Income, Expenses and
      // a settlement all hold the same rows, and what differs between them — the sign, and which way the money points —
      // is converted on the way in (see amountAcross). The currency still has to match: money that would have to be
      // converted on the way is not a paste.
      // Onto a subsection is "put it where entries live": the subsection is folded into one entry. Onto a section is
      // "put it where subsections live": an entry is opened out into one. Onto an entry or note, a copied entry is
      // added as a note under its parent. All carry rows, and rows never change currency on the way, so they want the
      // same money.
      if (clipboard.kind === 'subsection' && target.kind === 'subsection') return sameMoney ? { entries: true, fold: 'entry' } : null;
      if (clipboard.kind === 'subsection' && target.kind === 'section') return { entries: sameMoney };
      if (clipboard.kind === 'entry' && target.kind === 'section') return sameMoney ? { entries: true, fold: 'subsection' } : null;
      if (clipboard.kind === 'entry' && target.kind === 'subsection') return sameMoney ? { entries: true, only: true } : null;
      if (clipboard.kind === 'entry' && ['entry', 'note'].includes(target.kind)) return sameMoney ? { entries: true, only: true, asNote: true } : null;
      // A pick list lands where one of its kind would, and a cut never leaves its currency: the entries would have to
      // change money on the way, which is not a paste but a conversion.
      if (clipboard.kind === 'picks') {
        if (clipboard.mode === 'cut' && (!sameMoney || isEvent !== clipboard.mKey.startsWith('ev:'))) return null;
        if (clipboard.itemKind === 'entry') return target.kind === 'subsection' && sameMoney ? { entries: true, only: true } : null;
        if (clipboard.itemKind === 'subsection') return ['section', 'subsection'].includes(target.kind) ? { entries: sameMoney } : null;
        if (clipboard.itemKind === 'section') {
          if (!['panel', 'section'].includes(target.kind)) return null;
          if (isEvent && clipboard.type === 'net') return null;
          return { entries: sameMoney };
        }
      }
      return null;
    }
    // Moves one entry (and its notes) to another panel, section and subsection: the same rows, re-pointed, so their
    // ids, notes and tags stay with them. Used by a cut; a copy clones instead (see cloneEntry).
    function moveEntry(item, mKey, property, section, category, type = item.type) {
      if (item.moneyId) {
        showToast('Linked money entries cannot be moved; copy them if you need an independent entry.');
        return 0;
      }
      const scope = panelScope(mKey, property);
      const fromProperty = item.property;
      Object.assign(item, { property, date: dateIn(mKey, item.date), section, category, ...scope.fields });
      carryRow(item, type);
      if (!scope.isEvent) delete item.eventId;
      // A series belongs to one person in one currency: moved to another currency, the item leaves its series and joins one there.
      if (item.sid && item.shared && fromProperty !== property) { delete item.series; assignSeries(item, item.shared.with); }
      transactions.filter(note => note.parentId === item.id).forEach(note => {
        Object.assign(note, { property, date: dateIn(mKey, note.date), category, ...scope.fields });
        carryRow(note, type);
        if (!scope.isEvent) delete note.eventId;
      });
      return 1;
    }
    // Pastes a pick list. A copy leaves the originals alone; a cut takes each one away only after it has landed, so a
    // paste that cannot be made never loses anything.
    function pastePicks(target, withEntries) {
      const { mKey, property } = target;
      const scope = panelScope(mKey, property);
      const own = scope.own();
      const from = panelScope(clipboard.mKey, clipboard.property);
      const cut = clipboard.mode === 'cut';
      if (cut) {
        const selected = clipboard.items.flatMap(pick => {
          if (pick.id) return transactions.filter(item => item.id === pick.id);
          if (pick.category && pick.section) return entriesOf(clipboard.mKey, clipboard.property, clipboard.type, pick.section, pick.category);
          if (pick.section) return entriesOf(clipboard.mKey, clipboard.property, pick.type || clipboard.type, pick.section);
          return [];
        });
        if (selected.some(item => item.moneyId)) return showToast('Linked money entries cannot be moved; copy them if you need an independent entry.');
      }
      // Where they land decides what they become: the block clicked, falling back to the one they came from.
      const intoType = target.type || clipboard.type;
      const sectionFor = name => own.find(item => item.type === intoType && item.name === name) || own.find(item => item.type === intoType);
      let added = 0;
      let moved = 0;
      if (clipboard.itemKind === 'entry') {
        const into = sectionFor(target.section);
        if (!into) return showToast('That has no section to put them in.');
        if (into.closed) return showToast(`“${into.name}” is closed. Reopen it first.`);
        clipboard.items.forEach(pick => {
          const item = transactions.find(row => row.id === pick.id);
          if (!item) return;
          moved += cut ? moveEntry(item, mKey, property, into.name, target.category, into.type) : cloneEntry(item, mKey, property, into.name, target.category, into.type);
        });
        if (moved) saveTransactions();
      } else if (clipboard.itemKind === 'subsection' && target.kind === 'subsection') {
        const into = sectionFor(target.section);
        if (!into) return showToast('That has no section to put them in.');
        if (into.closed) return showToast(`“${into.name}” is closed. Reopen it first.`);
        if (clipboard.items.some(pick => pick.section === into.name && pick.category === target.category)) {
          return showToast('Choose a different subsection to move into.');
        }
        let movedSubsections = 0;
        clipboard.items.forEach(pick => {
          const source = from.own().find(item => item.type === clipboard.type && item.name === pick.section);
          if (!source || !source.subsections.includes(pick.category)) return;
          const rows = entriesOf(clipboard.mKey, clipboard.property, clipboard.type, pick.section, pick.category);
          rows.forEach(item => {
            moveEntry(item, mKey, property, into.name, target.category, into.type);
            if (source !== into && item.type === 'net') delete item.alloc;
            moved += 1;
          });
          if (source === into && into.type === 'net') {
            transactions.filter(item => scope.match(item) && item.type === 'net' && item.section === into.name && item.alloc)
              .forEach(item => {
                const allocations = new Map();
                item.alloc.forEach(part => {
                  const name = part.to === pick.category ? target.category : part.to;
                  allocations.set(name, (allocations.get(name) || 0) + part.a);
                });
                item.alloc = [...allocations].map(([to, a]) => ({ to, a }));
              });
          } else if (source !== into && source.type === 'net') {
            transactions.filter(item => scope.match(item) && item.type === 'net' && item.section === source.name && item.alloc)
              .forEach(item => {
                item.alloc = item.alloc.filter(part => part.to !== pick.category);
                if (!item.alloc.length) delete item.alloc;
              });
          }
          source.subsections = source.subsections.filter(name => name !== pick.category);
          delete source.roles?.[pick.category];
          delete source.subAbout?.[pick.category];
          movedSubsections += 1;
        });
        if (!movedSubsections) return showToast('The cut subsection is no longer available.');
        scope.save();
        if (moved) saveTransactions();
        clipboard = null;
        clearPicks();
        renderLedger();
        const details = moved ? ` and ${moved} ${moved === 1 ? 'entry' : 'entries'}` : '';
        return showToast(`Moved ${movedSubsections} ${movedSubsections === 1 ? 'subsection' : 'subsections'}${details} into “${target.category}” in ${scopeName(mKey, property)}.${crossedNote()}`);
      } else if (clipboard.itemKind === 'subsection') {
        const into = sectionFor(target.section);
        if (!into) return showToast('That has no section to put them in.');
        if (into.closed) return showToast(`“${into.name}” is closed. Reopen it first.`);
        clipboard.items.forEach(pick => {
          const source = from.own().find(item => item.type === clipboard.type && item.name === pick.section);
          if (!into.subsections.includes(pick.category)) {
            into.subsections.push(pick.category);
            if (into.type === 'net') {
              (into.roles ||= {})[pick.category] = source?.type === 'net' ? ExpenseStore.subsectionRole(source, pick.category) : roleArriving(into, clipboard.type);
              const note = source?.subAbout?.[pick.category];
              if (note) (into.subAbout ||= {})[pick.category] = note;
            }
            added += 1;
          }
          const rows = entriesOf(clipboard.mKey, clipboard.property, clipboard.type, pick.section, pick.category);
          if (withEntries || cut) rows.forEach(item => { moved += cut ? moveEntry(item, mKey, property, into.name, pick.category, into.type) : cloneEntry(item, mKey, property, into.name, pick.category, into.type); });
          // A cut leaves nothing behind: the name goes from the section it came from, with what it stood for.
          if (cut && source && source !== into) {
            source.subsections = source.subsections.filter(name => name !== pick.category);
            delete source.roles?.[pick.category];
            delete source.subAbout?.[pick.category];
          }
        });
        if (added || cut) { scope.save(); if (cut) from.save(); }
        if (moved) saveTransactions();
      } else if (cut && clipboard.itemKind === 'section' && target.kind === 'section') {
        const into = sectionFor(target.section);
        if (!into) return showToast('That destination section is no longer available.');
        if (into.closed) return showToast(`“${into.name}” is closed. Reopen it first.`);
        if (clipboard.items.some(pick => pick.section === into.name && pick.type === into.type)) {
          return showToast('Choose a different destination section.');
        }
        let movedSections = 0;
        clipboard.items.forEach(pick => {
          const source = from.own().find(item => item.type === clipboard.type && item.name === pick.section);
          if (!source) return;
          const subsectionNames = new Map();
          source.subsections.forEach(sub => {
            let landed = sub;
            if (into.subsections.includes(landed)) {
              landed = `${sub} (${source.name})`;
              let suffix = 2;
              while (into.subsections.includes(landed)) landed = `${sub} (${source.name} ${suffix++})`;
            }
            subsectionNames.set(sub, landed);
            into.subsections.push(landed);
            if (into.type === 'net') {
              (into.roles ||= {})[landed] = source.type === 'net' && ExpenseStore.sectionKind(source) === ExpenseStore.sectionKind(into)
                ? ExpenseStore.subsectionRole(source, sub)
                : roleArriving(into, source.type);
              if (source.subAbout?.[sub]) (into.subAbout ||= {})[landed] = source.subAbout[sub];
            }
          });
          const rows = entriesOf(clipboard.mKey, clipboard.property, source.type, source.name);
          rows.forEach(item => {
            const landed = subsectionNames.get(item.category) || item.category;
            moveEntry(item, mKey, property, into.name, landed, into.type);
            if (into.type === 'net' && source.type === 'net'
              && ExpenseStore.sectionKind(source) === ExpenseStore.sectionKind(into) && item.alloc) {
              item.alloc = item.alloc.map(part => ({ ...part, to: subsectionNames.get(part.to) || part.to }));
            } else if (item.type === 'net') {
              delete item.alloc;
              delete item.split;
            }
            moved += 1;
          });
          const at = from.own().indexOf(source);
          if (at >= 0) from.own().splice(at, 1);
          if (into.type === 'net') ExpenseStore.ensureCalc(into);
          movedSections += 1;
        });
        if (!movedSections) return showToast('The cut section is no longer available.');
        scope.save();
        from.save();
        if (moved) saveTransactions();
        clipboard = null;
        clearPicks();
        renderLedger();
        const details = moved ? ` and ${moved} ${moved === 1 ? 'entry' : 'entries'}` : '';
        return showToast(`Moved ${movedSections} ${movedSections === 1 ? 'section' : 'sections'}${details} into “${into.name}” in ${scopeName(mKey, property)}.${crossedNote()}`);
      } else {
        clipboard.items.forEach(pick => {
          const source = from.own().find(item => item.type === clipboard.type && item.name === pick.section);
          if (!source) return;
          let into = own.find(item => item.type === source.type && item.name === source.name);
          if (!into) {
            const { closed, closedOn, mergedFrom, about, ...rest } = JSON.parse(JSON.stringify(source));
            into = { ...rest, subsections: [] };
            own.push(into);
            added += 1;
          }
          source.subsections.forEach(sub => {
            if (into.subsections.includes(sub)) return;
            into.subsections.push(sub);
            if (into.type === 'net') {
              (into.roles ||= {})[sub] = ExpenseStore.subsectionRole(source, sub);
              if (source.subAbout?.[sub]) (into.subAbout ||= {})[sub] = source.subAbout[sub];
            }
            added += 1;
          });
          const rows = entriesOf(clipboard.mKey, clipboard.property, source.type, source.name);
          if (withEntries || cut) rows.forEach(item => { moved += cut ? moveEntry(item, mKey, property, into.name, item.category) : cloneEntry(item, mKey, property, into.name, item.category); });
          if (cut && source !== into) from.own().splice(from.own().indexOf(source), 1);
        });
        if (added || cut) { scope.save(); if (cut) from.save(); }
        if (moved) saveTransactions();
      }
      if (cut) { clipboard = null; clearPicks(); }
      renderLedger();
      const what = [added && `${added} ${added === 1 ? 'name' : 'names'}`, moved && `${moved} ${moved === 1 ? 'entry' : 'entries'}`].filter(Boolean).join(' and ');
      showToast(what ? `${cut ? 'Moved' : 'Pasted'} ${what} into ${scopeName(mKey, property)}.${crossedNote()}` : 'Already there: nothing new to paste.');
    }
    function paste(target, withEntries) {
      if (target.closed) return showToast(`“${target.section || target.label}” is closed. Reopen it first.`);
      if (isViewer) return viewOnly();
      if (hasDraft()) return showToast('Save or cancel the current inline edit first.');
      crossed = 0;
      if (clipboard.kind === 'picks') return pastePicks(target, withEntries);
      const { mKey, property } = target;
      const scope = panelScope(mKey, property);
      const own = scope.own();
      let added = 0;
      let copied = 0;
      // The section a subsection or entry goes into: the one clicked, else the first of its type here.
      const sectionFor = (type, name) => own.find(item => item.type === type && item.name === name) || own.find(item => item.type === type);
      if (clipboard.kind === 'sections') {
        // Pasted on a section of another kind (Borrowed on Expenses, Expenses on a Lent section, Income on Savings, …),
        // the copy goes into that section rather than back into its own kind: its subsections are added there and, with
        // entries, its entries arrive converted to the block they land in (see carryRow), as a copied subsection does.
        const lands = target.kind === 'section' && target.type ? sectionFor(target.type, target.section) : null;
        if (target.kind === 'section' && target.type && clipboard.sections.some(source => source.type !== target.type)) {
          if (!lands) return showToast(`${scope.label} has no ${target.type === 'income' ? 'income' : target.type === 'net' ? 'settlement or savings' : 'expense'} section yet: add one first.`);
          if (lands.closed) return showToast(`“${lands.name}” is closed. Reopen it first.`);
        }
        clipboard.sections.forEach(source => {
          if (lands && source.type !== lands.type) {
            source.subsections.forEach(sub => {
              if (lands.subsections.includes(sub)) return;
              lands.subsections.push(sub);
              if (lands.type === 'net') {
                (lands.roles ||= {})[sub] = source.type === 'net' && ExpenseStore.sectionKind(source) === ExpenseStore.sectionKind(lands)
                  ? ExpenseStore.subsectionRole(source, sub)
                  : roleArriving(lands, source.type);
                if (source.subAbout?.[sub]) (lands.subAbout ||= {})[sub] = source.subAbout[sub];
              }
              added += 1;
            });
            if (withEntries) entriesOf(clipboard.mKey, clipboard.property, source.type, source.name).forEach(item => { copied += cloneEntry(item, mKey, property, lands.name, item.category, lands.type); });
            if (lands.type === 'net') ExpenseStore.ensureCalc(lands);
            return;
          }
          // Income and Expenses go into the section of their kind already there (adding only what is missing); a custom
          // section matches by name.
          let into = own.find(item => item.type === source.type && item.name === source.name)
            || (source.type === 'net' ? null : own.find(item => item.type === source.type));
          if (!into) {
            // A copy arrives open, whatever the original's state: it is a fresh start here, not a finished settlement.
            const { closed, closedOn, mergedFrom, about, ...rest } = JSON.parse(JSON.stringify(source));
            into = { ...rest, subsections: [] };
            own.push(into);
            added += 1;
          }
          source.subsections.forEach(sub => {
            if (into.subsections.includes(sub)) return;
            into.subsections.push(sub);
            // A subsection keeps what it stood for in the section it came from.
            if (into.type === 'net') {
              (into.roles ||= {})[sub] = ExpenseStore.subsectionRole(source, sub);
              if (source.subAbout?.[sub]) (into.subAbout ||= {})[sub] = source.subAbout[sub];
            }
            added += 1;
          });
          if (withEntries) entriesOf(clipboard.mKey, clipboard.property, source.type, source.name).forEach(item => { copied += cloneEntry(item, mKey, property, into.name, item.category); });
        });
      } else if (clipboard.kind === 'subsection') {
        const into = sectionFor(target.type, target.section);
        if (!into) return showToast(`${scope.label} has no ${target.type === 'income' ? 'income' : target.type === 'net' ? 'settlement or savings' : 'expense'} section yet: add one first.`);
        if (into.closed) return showToast(`“${into.name}” is closed. Reopen it first.`);
        // Dropped on a subsection, so it becomes one entry there, carrying what it held as that entry's notes.
        if (target.kind === 'subsection' && target.category) {
          const made = foldSubsectionIntoEntry({ mKey: clipboard.mKey, property: clipboard.property, type: clipboard.type, section: clipboard.section, name: clipboard.name }, into, target.category, mKey, property);
          if (!made) return;
          saveTransactions();
          revealKey = catKey(mKey, property, into.type, target.category);
          renderLedger();
          return showToast(`“${clipboard.name}” is now one entry in ${target.category}, with ${made.notes} ${made.notes === 1 ? 'note' : 'notes'}.${crossedNote()}`);
        }
        if (!into.subsections.includes(clipboard.name)) {
          into.subsections.push(clipboard.name);
          if (into.type === 'net') {
            (into.roles ||= {})[clipboard.name] = clipboard.role || roleArriving(into, clipboard.type);
            if (clipboard.about) (into.subAbout ||= {})[clipboard.name] = clipboard.about;
          }
          added += 1;
        }
        if (withEntries) entriesOf(clipboard.mKey, clipboard.property, clipboard.type, clipboard.section, clipboard.name).forEach(item => { copied += cloneEntry(item, mKey, property, into.name, clipboard.name, into.type); });
      } else if (clipboard.kind === 'entry') {
        const item = transactions.find(row => row.id === clipboard.id);
        if (!item) return showToast('Could not paste that entry here.');
        if (target.kind === 'entry' || target.kind === 'note') {
          const parent = target.kind === 'note'
            ? transactions.find(row => row.id === target.parentId)
            : transactions.find(row => row.id === target.id);
          if (!parent || parent.parentId) return showToast('Could not find the expense entry to attach the note to.');
          const existingNotes = transactions.filter(row => row.parentId === parent.id);
          if (!existingNotes.length) {
            const originalAmount = store.entryTotal(parent.id);
            if (originalAmount) {
              transactions.push({
                id: newRowId(),
                parentId: parent.id,
                property: parent.property,
                type: parent.type,
                category: parent.category,
                section: parent.section,
                description: parent.description,
                place: parent.place,
                date: parent.date,
                amount: originalAmount,
                ...scope.fields
              });
            }
          }
          const note = carryRow({
            ...item,
            id: newRowId(),
            parentId: parent.id,
            property: parent.property,
            date: dateIn(mKey, item.date),
            section: parent.section,
            category: parent.category,
            amount: store.entryTotal(item.id),
            ...scope.fields
          }, parent.type);
          delete note.formula;
          delete note.split;
          delete note.alloc;
          delete note.sid;
          delete note.shared;
          delete note.sharedTotal;
          delete note.series;
          delete note.moneyId;
          delete note.moneyRole;
          delete note.moneyRef;
          delete note.groups;
          if (Array.isArray(item.tags)) note.tags = [...item.tags];
          if (!scope.isEvent) delete note.eventId;
          transactions.push(note);
          saveTransactions();
          renderLedger();
          return showToast(`Pasted “${item.description}” as a note on expense “${parent.description}”.${crossedNote()}`);
        }
        const into = sectionFor(target.type, target.section);
        if (!into) return showToast('Could not paste that entry here.');
        // Dropped on a section "as an entry": it is copied as it is into the section's own entries (no subsection of its own).
        if (target.kind === 'section' && target.asEntry) {
          const direct = window.LedgerBlueprints.DIRECT_SUBSECTION;
          if (!into.subsections.includes(direct)) {
            into.subsections.push(direct);
            if (into.type === 'net') (into.roles ||= {})[direct] = roleArriving(into, item.type);
            scope.save();
          }
          copied += cloneEntry(item, mKey, property, into.name, direct, into.type);
          saveTransactions();
          revealKey = catKey(mKey, property, into.type, direct);
          renderLedger();
          return showToast(`Pasted “${item.description}” as an entry in ${into.name}.${crossedNote()}`);
        }
        // Dropped on a section, so it becomes a subsection there and its notes become the entries in it.
        if (target.kind === 'section') {
          const made = openEntryIntoSubsection(item, into, mKey, property);
          scope.save();
          saveTransactions();
          revealKey = catKey(mKey, property, into.type, made.name);
          renderLedger();
          return showToast(`“${item.description}” is now the subsection “${made.name}”, with ${made.entries} ${made.entries === 1 ? 'entry' : 'entries'}.${crossedNote()}`);
        }
        copied += cloneEntry(item, mKey, property, into.name, target.category, into.type);
      }
      if (added) scope.save();
      if (copied) saveTransactions();
      renderLedger();
      const what = [added && `${added} ${added === 1 ? 'name' : 'names'}`, copied && `${copied} ${copied === 1 ? 'entry' : 'entries'}`].filter(Boolean).join(' and ');
      showToast(what ? `Pasted ${what} into ${scopeName(mKey, property)}.${crossedNote()}` : 'Already there: nothing new to paste.');
    }

    // ---- Row menu: a right-click (computer) or a double-tap (phone) on a month, a currency panel, a section, a subsection,
    // an entry or a note lists what can be done there. On a computer it opens at the pointer; on a phone it is a sheet at
    // the bottom of the screen (tap outside or swipe it down to close). A long press on a phone opens the same menu.
    const rowMenu = { el: null, open: false, actions: [], target: null };
    // What a ledger element stands for, or null.
    function menuTargetFor(element) {
      const el = element?.nodeType === Node.TEXT_NODE ? element.parentElement : element;
      if (!el || el.closest('form') || el.closest('.ledger-cat[data-event-id]')) return null;
      const block = el.closest('.month-block');
      if (!block) return null;
      // The year card has no rows of its own, but its section and item names rename for the whole year.
      const panelProperty = el.closest('.ledger-panel')?.dataset.property;
      const yearSection = el.closest('.ledger-year-group > summary[data-year-section]');
      if (yearSection) return { kind: 'yearsection', mKey: block.dataset.monthKey, property: panelProperty, name: yearSection.dataset.yearSection, block: yearSection.closest('.ledger-type-section'), row: yearSection, label: yearSection.dataset.yearSection };
      const yearItem = el.closest('[data-year-item]');
      if (yearItem) {
        const cat = yearItem.closest('.ledger-cat');
        const typeBlock = yearItem.closest('.ledger-type-section');
        return { kind: 'yearitem', mKey: block.dataset.monthKey, property: panelProperty, type: ['income', 'net'].includes(typeBlock?.dataset.type) ? typeBlock.dataset.type : 'expense', section: cat?.dataset.section || null, category: cat ? catName(cat) : '', item: yearItem.dataset.yearItem, row: yearItem, label: yearItem.querySelector('.ledger-cat-name')?.textContent.trim() || yearItem.dataset.yearItem };
      }
      if (block.classList.contains('is-year')) return null;
      const mKey = block.dataset.monthKey;
      const panel = el.closest('.ledger-panel');
      const property = panel?.dataset.property;
      const note = el.closest('.ledger-sub-entry[data-note-id]');
      if (note) return { kind: 'note', mKey, property, id: note.dataset.noteId, parentId: transactions.find(item => item.id === note.dataset.noteId)?.parentId, row: note, label: note.querySelector('.ledger-entry-desc')?.textContent.trim() || 'Note' };
      const cell = el.closest('.ledger-entry-cell:not(.ledger-sub-entry)');
      const toggle = cell?.querySelector(':scope > .ledger-entry-line [data-toggle-entry]');
      if (toggle) return { kind: 'entry', mKey, property, id: toggle.dataset.entryId, row: cell, label: toggle.querySelector('.ledger-entry-desc')?.textContent.trim() || 'Entry' };
      const catSummary = el.closest('.ledger-cat > summary');
      const typeBlock = el.closest('.ledger-type-section');
      const blockType = ['income', 'net'].includes(typeBlock?.dataset.type) ? typeBlock.dataset.type : 'expense';
      if (catSummary) {
        const cat = catSummary.parentElement;
        return { kind: 'subsection', mKey, property, type: blockType, section: cat.dataset.section || null, kindOf: typeBlock?.dataset.kind || null, closed: typeBlock?.dataset.closed === 'true', category: catName(cat), row: catSummary, label: cat.querySelector('.ledger-cat-name')?.textContent.trim() || catName(cat) };
      }
      const typeSummary = el.closest('.ledger-type-section > summary');
      if (typeSummary && typeBlock.classList.contains('is-group')) return { kind: 'group', mKey, property, group: typeBlock.dataset.group, row: typeSummary, label: typeSummary.querySelector('strong')?.textContent.trim() || '' };
      if (typeSummary) return { kind: 'section', mKey, property, type: blockType, section: typeBlock.dataset.section || null, kindOf: typeBlock.dataset.kind || null, closed: typeBlock.dataset.closed === 'true', row: typeSummary, label: typeSummary.querySelector('strong')?.textContent.trim() || '' };
      if (el.closest('.ledger-panel-head') && panel) return { kind: 'panel', mKey, property, row: el.closest('.ledger-panel-head'), label: regions[property]?.code || property };
      if (el.closest('.month-ledger-head')) return { kind: 'month', mKey, row: el.closest('.month-ledger-head'), label: block.querySelector('.month-name')?.textContent.trim() || '' };
      return null;
    }
    // The actions for a target; `helpers` are the ledger's own (add a child as a hold does, toggle an entry's notes).
    function menuActions(target, helpers) {
      const { kind, mKey, property } = target;
      const isEvent = mKey.startsWith('ev:');
      const settings = () => (isEvent ? openYearSettings(store.events[mKey.slice(3)]?.year || currentMonth.getFullYear()) : openMonthSettings(...yearMonthOf(mKey)));
      const settingsLabel = isEvent ? 'Event settings…' : 'Month settings…';
      const edit = draft => () => {
        if (hasDraft()) return showToast('Save or cancel the current inline edit first.');
        editDraft = draft;
        renderLedger();
      };
      const add = () => helpers.addAt(target.row);
      const fits = pasteFits(target);
      const pasteAction = fits ? [clipboard.kind === 'picks'
        ? { icon: clipboard.mode === 'cut' ? 'cut' : 'clipboard', label: `${clipboard.mode === 'cut' ? 'Move' : 'Paste'} ${clipboard.label} here`, hint: `from ${scopeName(clipboard.mKey, clipboard.property)}`, paste: fits }
        : fits.asNote
          ? { icon: 'clipboard', label: `Paste “${clipboard.label}” as a note`, hint: 'attach it to this entry', paste: fits }
        : fits.fold === 'entry'
          ? { icon: 'arrow-bar-to-down', label: `Paste “${clipboard.label}” here as an entry`, hint: 'its entries and notes become this entry\u2019s notes', paste: fits }
          : fits.fold === 'subsection'
            ? { icon: 'arrow-bar-to-up', label: 'Paste entry here as a subsection', hint: 'its notes become the entries in it', paste: fits }
            : { icon: 'clipboard', label: `Paste ${clipboard.kind === 'entry' ? 'entry' : `“${clipboard.label}”`}`, hint: clipboard.kind === 'entry' ? 'a copy, with its notes' : `from ${scopeName(clipboard.mKey, clipboard.property)}`, paste: fits }] : [];
      // An entry on the clipboard can also land on a section as an entry of its own, beside the subsections.
      if (fits && clipboard.kind === 'entry' && target.kind === 'section' && !isEvent) {
        pasteAction.unshift({ icon: 'clipboard', label: `Paste “${clipboard.label}” here as an entry`, hint: 'straight into this section', paste: { entries: true, only: true }, target: { ...target, asEntry: true } });
      }
      const write = list => (isViewer ? list.filter(item => item.read) : list);
      // A group of related lines under one heading, opened on click: keeps the menu short and says in plain words what is inside.
      const group = (label, icon, hint, items) => {
        const list = items.filter(Boolean);
        return list.length ? [{ icon, label, hint, submenu: { title: label, subtitle: target.label || '', items: list } }] : [];
      };
      const moneyKind = kind === 'group'
        ? (CLOSE_TEXT[target.group] ? target.group : '')
        : CLOSE_TEXT[target.kindOf] ? target.kindOf
          : ['section', 'subsection'].includes(kind) ? moneyKindForLedgerSection(mKey, property, target.section)
            : ['entry', 'note'].includes(kind) ? moneyKindForLedgerEntry(kind === 'note' ? target.parentId : target.id)
              : '';
      const inMoneyPage = Boolean(target.row?.closest?.('#money-page'));
      if (!inMoneyPage && moneyKind && ['group', 'section', 'subsection', 'entry', 'note'].includes(kind)) {
        let sectionName = target.section || '';
        if (kind === 'entry' || kind === 'note') {
          const item = transactions.find(row => row.id === (kind === 'note' ? target.parentId : target.id));
          sectionName = item?.section || '';
        }
        const focus = sectionName ? `${property}|${sectionName}` : '';
        return write([{
          icon: 'briefcase',
          label: 'Manage in Money',
          hint: 'view and add entries in the combined money table',
          read: true,
          run: () => openMoneyPage(moneyKind, { focus })
        }]);
      }
      // Ordering a subsection: by day or by amount, a second use flips it. (Swiping across its heading does the same.)
      const sortItems = () => {
        if (isEvent || target.kind !== 'subsection') return [];
        const cat = target.row?.parentElement;
        if (!cat?.hasAttribute('data-sortable')) return [];
        const key = cat.dataset.key;
        const current = sortModes[key] || 'date-desc';
        const next = field => (current.startsWith(field) ? `${field}-${current.endsWith('desc') ? 'asc' : 'desc'}` : `${field}-desc`);
        return [
          { icon: 'calendar-down', label: 'Sort by day', hint: `now ${B().SORT_LABELS[current]} · swipe right`, run: () => sortSubsection(key, 'date', target.category) },
          { icon: 'sort-descending-numbers', label: 'Sort by amount', hint: `${B().SORT_LABELS[next('amount')]} next · swipe left`, run: () => sortSubsection(key, 'amount', target.category) }
        ];
      };
      // Move this entry to another subsection of the same panel without cutting and pasting: pick where from a list.
      const moveToItems = () => {
        if (isEvent || isViewer) return [];
        const item = transactions.find(row => row.id === target.id);
        if (!item || item.parentId) return [];
        const items = [];
        panelScope(mKey, property).sections().forEach(section => {
          if (section.closed) return;
          (section.subsections || []).forEach(sub => {
            if (section.name === item.section && sub === item.category) return;
            items.push({ icon: 'folder', label: sub, hint: section.name, run: () => {
              if (!moveEntry(item, mKey, property, section.name, sub, section.type)) return;
              saveTransactions();
              revealKey = catKey(mKey, property, section.type, sub);
              renderLedger();
              showToast(`Moved “${item.description}” to ${sub}.`);
            } });
          });
        });
        return items.length ? [{ icon: 'arrows-move', label: 'Move to…', hint: 'another subsection', submenu: { title: 'Move to', subtitle: item.description, items } }] : [];
      };
      // Cut this row: it is taken away from here and put down wherever it is next pasted. Cutting a second row in the
      // same panel adds it to the same move, so several go over together, but nothing has to be “picked” first — one
      // Cut is the whole gesture. Copy keeps its own line further down, so the two are never a pair of half-steps.
      const cutItems = () => {
        const pick = pickFor(target);
        if (!pick || isEvent) return [];
        const one = PICK_NAMES[pick.kind][0];
        const here = picks.kind === pick.kind && picks.mKey === mKey && picks.property === property;
        if (here && isPicked(pick)) return [
          { icon: 'cut', label: `Leave this ${one} out of the cut`, hint: `${pickLabel()} waiting to move`, run: () => cutRow(target) },
          { icon: 'square-x', label: `Cancel the cut (${pickLabel()})`, read: true, run: () => cancelCut() }
        ];
        return [{ icon: 'cut', label: `Cut this ${one}`,
          hint: here && pickCount() ? `moves with the ${pickLabel()} already cut` : 'it moves to wherever you paste it',
          run: () => cutRow(target) }];
      };
      // Every menu below reads in the same order, so a row's menu is learnt once rather than per kind:
      //   1. what this row is for      Edit, Add…
      //   2. how it counts             the share chips, settlement roles, savings setup, Close / Reopen
      //   3. what is attached to it    Description…, Tags…
      //   4. moving it about           Cut, Copy, Move / Paste — always the three together, in that order
      //   5. renaming it               Rename…
      //   6. taking it away            Delete, last, and the only red line
      // Anything about more than this row (how the block posts, month settings) comes after all of it, because it is a
      // different subject: those act on the panel or the month, not on what was clicked.
      if (kind === 'month') {
        const panels = [...document.querySelectorAll(`.month-block[data-month-key="${CSS.escape(mKey)}"] .ledger-panel`)].map(panel => panel.dataset.property);
        const pastes = clipboard ? panels.map(cur => ({ cur, fits: pasteFits({ kind: 'panel', mKey, property: cur }) })).filter(item => item.fits)
          .map(({ cur, fits: fit }) => ({ icon: 'clipboard', label: `Paste “${clipboard.label}” into ${regions[cur]?.code || cur}`, hint: `from ${scopeName(clipboard.mKey, clipboard.property)}`, paste: fit, target: { kind: 'panel', mKey, property: cur } })) : [];
        return write([
          ...pastes,
          { icon: 'settings', label: settingsLabel, run: settings }
        ]);
      }
      if (kind === 'panel') {
        if (inMoneyPage) {
          const kinds = mpState.kind === 'all' ? Object.keys(MONEY_PAGES) : [mpState.kind];
          return write(kinds.map(kindKey => ({
            icon: MONEY_PAGES[kindKey].icon,
            label: `Add ${window.LedgerBlueprints.GROUPS[kindKey].one}`,
            run: () => {
              ledgerDraft = { month: mKey, property, newSection: kindKey };
              renderLedger();
              showToast(`Name the ${window.LedgerBlueprints.GROUPS[kindKey].one}.`);
            }
          })).concat(pasteAction));
        }
        const startBlock = () => {
          if (hasDraft()) return showToast('Save or cancel the current inline edit first.');
          ledgerDraft = { month: mKey, property, newSection: 'settlement' };
          renderLedger();
          showToast(`Name the ${window.LedgerBlueprints.GROUPS.settlement.one}.`);
        };
        return write([
          ...(isEvent ? [{ icon: 'plus', label: 'Add subsection', run: add }] : [
            { icon: 'arrows-exchange', label: 'Add settlement', hint: 'money shared with someone', run: startBlock },
            ...group('Manage', 'briefcase', 'lending, borrowing, holds and savings', Object.entries(MONEY_PAGES).map(([kindKey, page]) => ({ icon: page.icon, label: page.title, hint: 'every one, with its payments', run: () => openMoneyPage(kindKey) })))
          ]),
          ...pasteAction,
          { icon: 'settings', label: settingsLabel, run: settings }
        ]);
      }
      if (kind === 'group') {
        const one = (window.LedgerBlueprints.GROUPS[target.group] || window.LedgerBlueprints.GROUPS.settlement).one;
        const closed = panelScope(mKey, property).sections().filter(item => item.type === 'net' && item.closed && ExpenseStore.sectionKind(item) === target.group);
        // The block has a calculation of its own, over the sections in it, so this opens the block's own setup rather
        // than one of its sections'. Each section is still set up from its own row; this is the figure the block itself
        // posts to the month, written in the same language.
        const inBlock = panelScope(mKey, property).sections().filter(item => item.type === 'net' && ExpenseStore.sectionKind(item) === target.group);
        const setupItems = isEvent ? [] : [
          { icon: 'adjustments-horizontal', label: 'Set up how it counts…',
            hint: inBlock.length ? `this block, over its ${inBlock.length} ${inBlock.length === 1 ? one : `${one}s`}` : 'this block',
            run: () => openBlockSetup(mKey, property, target.group) }
        ];
        return write([
          { icon: 'plus', label: `Add ${one}`, run: add },
          ...setupItems,
          ...(closed.length > 1 ? [{ icon: 'arrow-merge', label: `Merge settled (${closed.length})…`, hint: 'bring closed ones together', run: () => openMergeDialog(mKey, property, target.group) }] : []),
          { icon: 'pencil', label: 'Rename this block…', hint: 'here, in this month', run: edit({ kind: 'block', month: mKey, property, block: target.group }) },
          { icon: 'settings', label: settingsLabel, run: settings }
        ]);
      }
      if (kind === 'section') {
        const custom = target.section && target.type === 'net';
        const one = (window.LedgerBlueprints.GROUPS[target.kindOf] || window.LedgerBlueprints.GROUPS.settlement).one;
        const section = custom && !isEvent
          ? panelScope(mKey, property).sections().find(item => item.type === 'net' && item.name === target.section)
          : null;
        return write([
          ...(isEvent ? [] : [{ icon: 'plus', label: 'Add entry', hint: 'straight to this section', run: () => addDirectEntry(mKey, property, target.type, target.section) }]),
          { icon: 'plus', label: 'Add subsection', run: add },
          ...group('Share & settle', 'users', 'use as a repayment', repayLinkItems(target)),
          ...(section?.mergedSections?.length > 1
            ? [{ icon: 'arrow-merge', label: 'Unpack merged sections', hint: 'restore the original sections and entries', run: () => unpackSection(mKey, property, target.section) }]
            : []),
          ...(section?.mergedFrom?.length && !section.mergedSections?.length
            ? [{ icon: 'arrow-merge', label: 'Unpack older merge…', hint: 'assign subsections to the original sections', run: () => openLegacyUnpackDialog(mKey, property, target.section) }]
            : []),
          ...(custom ? [{ icon: 'adjustments-horizontal', label: 'Set up how it counts…',
            hint: target.kindOf === 'settlement' ? 'what it posts to Income and Expenses' : 'this section and its subsections',
            run: () => openSectionSetup(mKey, property, target.section) }] : []),
          ...(custom && !isEvent ? [target.closed
            ? { icon: 'lock-open', label: `Reopen this ${one}`, hint: 'so it takes entries again', run: () => setSectionClosed(mKey, property, target.section, false) }
            : { icon: 'lock', label: `Close this ${one}`, hint: 'keeps its figures, takes no more entries', run: () => setSectionClosed(mKey, property, target.section, true) }] : []),
          ...[aboutAction(target)].filter(Boolean),
          ...groupItems(target),
          ...cutItems(),
          { icon: 'copy', label: `Copy ${target.section ? 'section' : `all of ${target.label}`}`, hint: 'its name and subsections', run: () => copySections(mKey, property, target.type, target.section) },
          ...pasteAction,
          ...(custom && !isEvent ? [{ icon: 'pencil', label: 'Rename…', hint: 'here, in this month', run: edit({ kind: 'section', month: mKey, property, section: target.section }) }]
            : target.section ? [{ icon: 'pencil', label: 'Rename…', hint: settingsLabel.replace('…', ''), run: settings }] : []),
          ...(custom ? [{ icon: 'trash', label: 'Delete section', danger: true, run: () => deleteSection(target) }] : [])
        ]);
      }
      if (kind === 'subsection') {
        const roleItems = !target.kindOf || isEvent ? [] : (() => {
          const section = panelScope(mKey, property).sections().find(item => item.type === 'net' && item.name === target.section);
          if (!section) return [];
          const kindKey = ExpenseStore.sectionKind(section);
          const now = ExpenseStore.subsectionRole(section, target.category);
          return ExpenseStore.SECTION_ROLES.roles[kindKey].filter(role => role !== now).map(role => ({
            icon: 'tag', label: `Count it as: ${ExpenseStore.SECTION_ROLES.labels[role]}`,
            hint: ROLE_HINTS[role], run: () => setSubsectionRole(mKey, property, target.section, target.category, role)
          }));
        })();
        // The section a subsection belongs to, for the two actions that are really its parent's.
        const home = target.section || panelScope(mKey, property).sections().find(item => item.type === target.type && item.subsections.includes(target.category))?.name;
        // How a subsection counts is written in its section's calculation, so this opens that one dialog with this
        // subsection picked out in it, rather than inventing a second place to say the same thing.
        const setupItems = target.kindOf && home && !isEvent
          ? [{ icon: 'adjustments-horizontal', label: 'Set up how it counts…', hint: `in “${home}”`, run: () => openSectionSetup(mKey, property, home, target.category) }]
          : [];
        return write([
          { icon: 'plus', label: 'Add entry', hint: 'to this subsection', run: add },
          ...groupItems(target),
          ...group('Share & settle', 'users', 'use as a repayment, set how it counts', [...repayLinkItems(target), ...roleItems, ...setupItems]),
          ...group('Order, move & copy', 'arrows-move', clipboard ? 'something is ready to paste' : 'sort, cut, copy, paste', [...sortItems(), ...cutItems(), { icon: 'copy', label: 'Copy subsection', run: () => copySubsection(mKey, property, target.type, home, target.category) }, ...pasteAction]),
          ...group('Details', 'notes', 'description', [...[aboutAction(target)].filter(Boolean)]),
          { icon: 'pencil', label: 'Rename', run: edit({ kind: 'category', month: mKey, property, type: target.type, category: target.category }) },
          { icon: 'trash', label: 'Delete subsection', hint: 'and its entries; they go to the bin', danger: true, run: () => deleteRow({ deleteRow: 'category', month: mKey, property, type: target.type, section: target.section, category: target.category }) }
        ]);
      }
      if (kind === 'yearsection') return write([
        { icon: 'pencil', label: 'Rename…', hint: 'in every month of the year', run: () => startYearSectionRename(target.mKey, target.property, target.block, target.name) }
      ]);
      if (kind === 'yearitem') return write([
        { icon: 'pencil', label: 'Rename…', hint: 'in every month of the year', run: edit({ kind: 'year-item', month: target.mKey, property: target.property, type: target.type, section: target.section, category: target.category, item: target.item }) }
      ]);
      if (kind === 'entry') {
        const moneyItems = (() => {
          const row = transactions.find(item => item.id === target.id);
          if (!row || isEvent) return [];
          if (row.moneyRef && row.moneyId) {
            return [{
              icon: 'link', label: `Open the original “${row.moneyRef.description}”`,
              hint: `from ${monthLabel(new Date(Number(row.moneyRef.date.slice(0, 4)), Number(row.moneyRef.date.slice(5, 7)) - 1, 1))}`,
              run: () => openMoneySource(row.moneyRef.date, row.property, row.moneyId)
            }];
          }
          if (row.type !== 'net') return [];
          const section = panelScope(mKey, property).sections().find(item => item.type === 'net' && item.name === row.section);
          if (!section) return [];
          return [];
        })();
        // Money laid out for a group is divided, so the entry itself says how much of it was mine. Only such an entry
        // is asked: a repayment, a savings pot or an ordinary expense has nothing to split. The choices sit together
        // on one row, each drawn as the share of a circle it stands for — the whole of it, a half, a third, a
        // quarter, none — so sharing reads as one setting rather than as five more commands mixed in with the rest.
        const splitItems = (() => {
          const row = transactions.find(item => item.id === target.id);
          if (!row || row.type !== 'net' || isEvent) return [];
          const section = panelScope(mKey, property).sections().find(item => item.type === 'net' && item.name === row.section);
          if (!section || ExpenseStore.sectionKind(section) !== 'settlement') return [];
          if (ExpenseStore.subsectionRole(section, row.category) !== ExpenseStore.SPLIT_ROLE) return [];
          const now = row.split || null;
          const same = split => now && now.m === split.m && (split.m !== 'equal' || Number(now.n) === split.n);
          const gave = Number(row.amount) < 0;
          const choices = [
            { split: { m: 'mine' }, share: 1, caption: 'All', label: 'All of it was mine', hint: 'nothing owed either way' },
            { split: { m: 'equal', n: 2 }, share: 1 / 2, caption: '½', label: 'Shared equally: 2 ways', hint: 'half of it was mine' },
            { split: { m: 'equal', n: 3 }, share: 1 / 3, caption: '⅓', label: 'Shared equally: 3 ways', hint: 'a third of it was mine' },
            { split: { m: 'equal', n: 4 }, share: 1 / 4, caption: '¼', label: 'Shared equally: 4 ways', hint: 'a quarter of it was mine' },
            { split: { m: 'none' }, share: 0, caption: 'None', label: gave ? 'I gave it all' : 'I got it all', hint: gave ? 'none of it was mine — the lot is owed back to me' : 'none of it was mine — I owe the lot back' }
          ];
          // What the entry already says is marked rather than hidden, so the row always shows where it stands; clicking
          // that one again takes it off, which is what the Clear chip beside them does too.
          return [
            { heading: 'How much of it was mine' },
            ...choices.map(choice => ({
              chip: true, share: choice.share, caption: choice.caption, label: choice.label, on: same(choice.split),
              hint: same(choice.split) ? 'set — click again to clear it' : choice.hint,
              run: () => setEntrySplit(target.id, same(choice.split) ? null : choice.split)
            })),
            ...(now ? [{ chip: true, icon: 'eraser', caption: 'Clear', label: 'Nothing recorded as mine', hint: 'leaves the whole amount outstanding', run: () => setEntrySplit(target.id, null) }] : [])
          ];
        })();
        // A repayment, or money arriving, can say what it was for — across as many of the settlement's subsections as
        // it really covered. It sits with the share chips because it answers the same sort of question: not what this
        // row is, but how it divides.
        const allocItems = (() => {
          const row = transactions.find(item => item.id === target.id);
          if (!row || isEvent || !allocatable(row)) return [];
          const list = ExpenseStore.normalizeAlloc(row.alloc);
          const covers = list.length === 1 ? `covers “${list[0].to}”` : list.length ? `covers ${list.length} things` : 'nothing said yet';
          return [{ icon: 'arrows-split-2', label: list.length ? 'What this covers…' : 'Say what this covers…',
            hint: covers, run: () => openAllocDialog(target.id) }];
        })();
        return write([
          { icon: 'pencil', label: 'Edit', hint: 'name, amount, date', run: edit({ kind: 'entry', id: target.id }) },
          { icon: 'corner-down-right', label: 'Add note', hint: 'a line inside this entry', run: add },
          ...groupItems(target),
          ...group('Share & settle', 'users', 'split a cost, repay, link to a shared expense', [...sharedAction(target.id), ...repayLinkItems(target), ...splitItems, ...allocItems, ...moneyItems]),
          ...group('Move & copy', 'arrows-move', clipboard ? 'something is ready to paste' : 'move, copy, cut, paste', [...cutItems(), ...moveToItems(), { icon: 'copy', label: 'Copy entry', hint: 'with its notes', run: () => copyEntry(target.id) }, ...pasteAction]),
          ...group('Details', 'notes', 'description, tags, special card', [...[aboutAction(target)].filter(Boolean), { icon: 'hash', label: 'Tags…', run: () => openTagPicker(target.row.querySelector('.ledger-entry-desc') || target.row) }, ...cardLinkAction(target.id)]),
          { icon: 'trash', label: 'Delete entry', hint: 'and its notes; it goes to the bin', danger: true, run: () => deleteRow({ deleteRow: 'entry', entryId: target.id }) }
        ]);
      }
      return write([
        { icon: 'pencil', label: 'Edit', run: edit({ kind: 'note', id: target.id }) },
        ...groupItems(target),
        ...[aboutAction(target)].filter(Boolean),
        { icon: 'hash', label: 'Tags…', run: () => openTagPicker(target.row.querySelector('.ledger-entry-desc') || target.row) },
        ...pasteAction,
        { icon: 'trash', label: 'Delete note', danger: true, run: () => deleteRow({ deleteRow: 'note', entryId: target.id }) }
      ]);
    }
    // "Description…" for any row the menu can be opened on. It says Add when there is none yet, and opens straight
    // into the editor then; an existing one opens read-only, behind its padlock.
    function aboutAction(target) {
      const scope = { entry: () => ({ kind: 'entry', id: target.id }), note: () => ({ kind: 'note', id: target.id }),
        section: () => (target.section ? { kind: 'section', mKey: target.mKey, property: target.property, type: target.type, section: target.section } : null),
        subsection: () => ({ kind: 'subsection', mKey: target.mKey, property: target.property, type: target.type, section: target.section, category: target.category })
      }[target.kind]?.();
      if (!scope || !aboutHome(scope)) return null;
      const has = Boolean(aboutHome(scope).read());
      return { icon: 'notes', label: has ? 'Description…' : 'Add description…', hint: has ? 'read it, or unlock to edit' : 'a longer note, kept off the row',
        read: has, run: () => openAboutPop(scope, target.row, !has) };
    }
    const ROLE_HINTS = {
      cost: 'real money out for the group, or back in',
      share: 'a note about the split — not a movement of money',
      settle: 'money between you and the other side',
      save: 'into the pot, or back out of it',
      return: 'what the pot earned — counted as income'
    };
    // Changes what one subsection of a settlement or a pot stands for. Nothing about the entries changes; what changes
    // is how they are read, so the figures and what is outstanding are worked out again from the same amounts.
    // What part of one settlement entry was mine. It lives on the entry, so the split stays with the money it divides
    // instead of being mirrored by hand into a second subsection that nothing keeps in step with it.
    function setEntrySplit(id, split) {
      if (isViewer) return viewOnly();
      const item = transactions.find(row => row.id === id);
      if (!item) return showToast('Could not find that entry. Refresh and try again.');
      if (split) item.split = split; else delete item.split;
      saveTransactions();
      renderLedger();
      showToast(split
        ? `“${item.description}”: ${ExpenseStore.splitLabel(split).toLowerCase()}.`
        : `“${item.description}”: nothing recorded as mine.`);
    }
    function setSubsectionRole(mKey, property, sectionName, category, role) {
      if (isViewer) return viewOnly();
      const scope = panelScope(mKey, property);
      const section = scope.own().find(item => item.type === 'net' && item.name === sectionName);
      if (!section) return showToast('That section is no longer set up here.');
      section.roles ||= {};
      section.roles[category] = role;
      scope.save();
      renderLedger();
      showToast(`“${category}” now counts as ${ExpenseStore.SECTION_ROLES.labels[role].toLowerCase()}.`);
    }
    // A custom section goes only when it is empty here (its entries would otherwise lose their place).
    function deleteSection(target) {
      const scope = panelScope(target.mKey, target.property);
      const own = scope.own();
      const index = own.findIndex(item => item.type === target.type && item.name === target.section);
      if (index < 0) return;
      if (entriesOf(target.mKey, target.property, target.type, target.section).length) return showToast('Move or delete its entries first.');
      if (!window.confirm(`Delete the section “${target.section}” from ${scope.label}?`)) return;
      trackSave(store.addTrash({ kind: 'section', label: target.section, detail: `${scope.label} · ${target.property.toUpperCase()}`, mKey: target.mKey, property: target.property, sectionData: JSON.parse(JSON.stringify(own[index])) }));
      own.splice(index, 1);
      scope.save();
      renderLedger();
      showToast(`Deleted “${target.section}”.`);
    }
    // An action is drawn as a full-width line unless it asks to be a chip: chips that sit next to each other in the
    // list become one row of small buttons, which is how a setting with a handful of values (how a cost was shared)
    // stays one thing to read instead of that many commands among everything else the menu offers.
    function drawRowMenu(list, title, subtitle) {
      const { el } = rowMenu;
      rowMenu.actions = list;
      el.querySelector('.row-menu-title').innerHTML = `<b>${escapeHtml(title)}</b>${subtitle ? `<small>${escapeHtml(subtitle)}</small>` : ''}`;
      const parts = [];
      list.forEach((item, index) => {
        const last = parts[parts.length - 1];
        if (item.chip && last?.chips) last.chips.push({ item, index });
        else parts.push(item.chip ? { chips: [{ item, index }] } : { item, index });
      });
      el.querySelector('.row-menu-list').innerHTML = parts.map(part => {
        if (part.chips) return `<div class="row-menu-chips" role="group">${part.chips.map(({ item, index }) => chipHtml(item, index)).join('')}</div>`;
        const { item, index } = part;
        if (item.heading) return `<p class="row-menu-head">${escapeHtml(item.heading)}</p>`;
        return `<button type="button" role="menuitem" class="row-menu-item${item.danger ? ' is-danger' : ''}" data-menu-index="${index}"><i class="ti ti-${item.icon}" aria-hidden="true"></i><span>${escapeHtml(item.label)}${item.hint ? `<small>${escapeHtml(item.hint)}</small>` : ''}</span></button>`;
      }).join('') || '<p class="row-menu-empty">Nothing to do here.</p>';
    }
    // One chip: an icon, or a circle filled to the share it stands for, over a short caption. The words are kept for
    // the tooltip and for a screen reader, so nothing is lost by the row being short.
    function chipHtml(item, index) {
      const mark = item.icon
        ? `<i class="ti ti-${item.icon}" aria-hidden="true"></i>`
        : `<span class="row-menu-pie${item.share ? '' : ' is-empty'}" style="--share:${item.share}" aria-hidden="true"></span>`;
      // A share is one of a set, so it is a radio; the Clear chip beside them is an ordinary command.
      const role = item.icon ? 'role="menuitem"' : `role="menuitemradio" aria-checked="${item.on ? 'true' : 'false'}"`;
      const tip = escapeHtml(`${item.label}${item.hint ? ` — ${item.hint}` : ''}`);
      return `<button type="button" ${role} class="row-menu-chip${item.on ? ' is-on' : ''}" data-menu-index="${index}" title="${tip}" aria-label="${escapeHtml(item.label)}">${mark}<small>${escapeHtml(item.caption)}</small></button>`;
    }
    const KIND_NAMES = { month: 'Month', panel: 'Currency', group: 'Block', section: 'Section', subsection: 'Subsection', entry: 'Entry', note: 'Note', yearsection: 'Year section', yearitem: 'Year item' };
    function openRowMenu(target, point, touch, helpers) {
      const { el } = rowMenu;
      rowMenu.target = target;
      rowMenu.helpers = helpers;
      el.classList.toggle('is-sheet', touch);
      el.style.left = el.style.top = '';
      const where = target.kind === 'month' ? '' : `${scopeName(target.mKey, target.property)}`;
      drawRowMenu(menuActions(target, helpers), `${KIND_NAMES[target.kind]} · ${target.label}`, where);
      el.hidden = false;
      rowMenu.open = true;
      document.querySelector('.row-menu-backdrop').hidden = !touch;
      target.row?.classList.add('is-menu-target');
      if (!touch) {
        // At the pointer, kept inside the window.
        const width = el.offsetWidth;
        const height = el.offsetHeight;
        el.style.left = `${Math.max(8, Math.min(point.x, innerWidth - width - 8))}px`;
        el.style.top = `${Math.max(8, Math.min(point.y, innerHeight - height - 8))}px`;
      }
      requestAnimationFrame(() => el.classList.add('is-shown'));
      el.querySelector('.row-menu-item, .row-menu-chip')?.focus({ preventScroll: true });
    }
    function closeRowMenu() {
      if (!rowMenu.open) return;
      rowMenu.open = false;
      rowMenu.target?.row?.classList.remove('is-menu-target');
      rowMenu.el.classList.remove('is-shown');
      document.querySelector('.row-menu-backdrop').hidden = true;
      rowMenu.el.hidden = true;
    }
    function setupRowMenu() {
      const el = document.createElement('div');
      el.className = 'row-menu';
      el.setAttribute('role', 'menu');
      el.hidden = true;
      el.innerHTML = '<span class="row-menu-grip" aria-hidden="true"></span><p class="row-menu-title"></p><div class="row-menu-list"></div>';
      const backdrop = document.createElement('div');
      backdrop.className = 'row-menu-backdrop';
      backdrop.hidden = true;
      document.body.append(backdrop, el);
      rowMenu.el = el;
      el.addEventListener('click', event => {
        const item = event.target.closest('[data-menu-index]');
        if (!item) return;
        const action = rowMenu.actions[Number(item.dataset.menuIndex)];
        if (action.back) return drawRowMenu(menuActions(rowMenu.target, rowMenu.helpers), `${KIND_NAMES[rowMenu.target.kind]} · ${rowMenu.target.label}`, rowMenu.target.kind === 'month' ? '' : scopeName(rowMenu.target.mKey, rowMenu.target.property));
        // An action that asks something first draws its own page, with a way back to the menu it came from.
        if (action.submenu) {
          return drawRowMenu([...action.submenu.items, { icon: 'arrow-left', label: 'Back', back: true }], action.submenu.title, action.submenu.subtitle);
        }
        if (action.paste) {
          const target = action.target || rowMenu.target;
          if (action.paste.fold === 'entry') { closeRowMenu(); return paste(target, true); }
          // Entries can come along only where they fit (same currency, same kind); then ask which.
          if (action.paste.only || (clipboard.kind === 'picks' && clipboard.mode === 'cut')) { closeRowMenu(); return paste(target, true); }
          if (!action.paste.entries) { closeRowMenu(); return paste(target, false); }
          rowMenu.pasteTarget = target;
          return drawRowMenu([
            { icon: 'list', label: 'Names only', hint: 'no entries; no totals change', pasteMode: false },
            { icon: 'list-details', label: 'With entries', hint: 'copies the entries too; the target\'s totals grow', pasteMode: true },
            { icon: 'arrow-left', label: 'Back', back: true }
          ], `Paste “${clipboard.label}”`, `into ${scopeName(target.mKey, target.property)}`);
        }
        if (action.pasteMode !== undefined) {
          const target = rowMenu.pasteTarget;
          closeRowMenu();
          return paste(target, action.pasteMode);
        }
        closeRowMenu();
        action.run?.();
      });
      el.addEventListener('keydown', event => {
        const items = [...el.querySelectorAll('.row-menu-item, .row-menu-chip')];
        const at = items.indexOf(document.activeElement);
        if (event.key === 'Escape') { event.preventDefault(); closeRowMenu(); }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
        }
      });
      backdrop.addEventListener('click', closeRowMenu);
      document.addEventListener('pointerdown', event => {
        if (rowMenu.open && !el.contains(event.target) && !el.classList.contains('is-sheet')) closeRowMenu();
      }, true);
      // The ledger scrolling away under the menu closes it; the menu's own list scrolling does not. The list has a
      // max height and scrolls once there are enough items, and that scroll was closing the menu mid-reach.
      addEventListener('scroll', event => {
        if (rowMenu.open && !el.classList.contains('is-sheet') && !el.contains(event.target)) closeRowMenu();
      }, true);
      addEventListener('resize', closeRowMenu);
      // On a phone, the sheet follows a finger dragging it down, and closes past a short distance.
      let drag = null;
      el.addEventListener('touchstart', event => {
        if (!el.classList.contains('is-sheet') || el.querySelector('.row-menu-list').scrollTop > 0) return;
        drag = { y: event.touches[0].clientY, moved: 0 };
      }, { passive: true });
      el.addEventListener('touchmove', event => {
        if (!drag) return;
        drag.moved = Math.max(0, event.touches[0].clientY - drag.y);
        el.style.transform = `translateY(${drag.moved}px)`;
      }, { passive: true });
      el.addEventListener('touchend', () => {
        if (!drag) return;
        el.style.transform = '';
        if (drag.moved > 70) closeRowMenu();
        drag = null;
      });
    }

    // ---- Tag picker: a click on a row's day, a right-click or a two-finger tap on an entry or note row; tags are kept on
    // the row itself ----
    const tagPicker = { pop: null, id: null, row: null };
    // The entry or note a ledger element belongs to (not an open form).
    function taggableRow(element) {
      const cell = element?.closest?.('.ledger-entry-cell');
      if (!cell || element.closest('form')) return null;
      const id = cell.dataset.noteId || cell.querySelector(':scope > .ledger-entry-line [data-entry-id]')?.dataset.entryId;
      return id ? { id, cell } : null;
    }
    function drawTagPicker() {
      const { pop, id } = tagPicker;
      const item = transactions.find(row => row.id === id);
      if (!item) return closeTagPicker();
      const own = LedgerSearch.rowTags({ tags: item.tags });
      const written = LedgerSearch.hashtags(`${item.description} ${item.place || ''}`);
      // Tags in use anywhere (by gesture or in text), most used first, then this row's.
      const counts = new Map();
      transactions.forEach(row => LedgerSearch.rowTags(row, `${row.description} ${row.place || ''}`).forEach(tag => counts.set(tag, (counts.get(tag) || 0) + 1)));
      const all = [...new Set([...own, ...written, ...[...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag]) => tag)])];
      pop.querySelector('.tag-pop-title').textContent = item.description;
      pop.querySelector('.tag-pop-list').innerHTML = all.map(tag => {
        const fromText = written.includes(tag);
        const on = own.includes(tag);
        // A tag on the row shows × to take it off; others add with a click.
        return `<button type="button" class="hashtag-chip tag-c${LedgerSearch.tagColour(tag)}" data-pick-tag="${escapeHtml(tag)}" aria-pressed="${on || fromText}"${fromText ? ' disabled title="Written in the text; edit the text to remove it"' : ` title="${on ? 'Remove' : 'Add'} #${escapeHtml(tag)}"`}>#${escapeHtml(tag)}${on ? '<i class="ti ti-x" aria-hidden="true"></i>' : ''}</button>`;
      }).join('') || '<span class="config-muted">No tags yet. Type one below.</span>';
    }
    function placeTagPicker() {
      const { pop, row } = tagPicker;
      if (!row?.isConnected) return;
      const r = row.getBoundingClientRect();
      const below = innerHeight - r.bottom > pop.offsetHeight + 12 || r.top < pop.offsetHeight + 12;
      pop.style.top = `${below ? r.bottom + 4 : r.top - pop.offsetHeight - 4}px`;
      pop.style.left = `${Math.max(8, Math.min(r.left + 24, innerWidth - pop.offsetWidth - 8))}px`;
    }
    function openTagPicker(element) {
      const found = taggableRow(element);
      if (!found) return false;
      if (isViewer) { viewOnly(); return true; }
      Object.assign(tagPicker, { id: found.id, row: found.cell });
      tagPicker.pop.hidden = false;
      drawTagPicker();
      placeTagPicker();
      const input = tagPicker.pop.querySelector('input');
      input.value = '';
      input.focus();
      return true;
    }
    function closeTagPicker() {
      if (!tagPicker.pop || tagPicker.pop.hidden) return;
      tagPicker.pop.hidden = true;
      tagPicker.id = null;
      tagPicker.row = null;
    }
    // Adds or removes a tag on the row, saves, and redraws the ledger (its line) and the picker.
    function toggleRowTag(tag, on) {
      const item = transactions.find(row => row.id === tagPicker.id);
      const clean = String(tag).trim().replace(/^#+/, '').toLocaleLowerCase();
      if (!item || !LedgerSearch.hashtags(`#${clean}`).includes(clean)) return showToast('A tag is letters, digits, _ and -, like gold or trip-2026.');
      const tags = new Set(LedgerSearch.rowTags({ tags: item.tags }));
      if (on) tags.add(clean); else tags.delete(clean);
      if (tags.size) item.tags = [...tags]; else delete item.tags;
      saveTransactions();
      const id = item.id;
      renderLedger();
      // The row was drawn again: follow it.
      tagPicker.row = document.querySelector(`[data-note-id="${CSS.escape(id)}"]`) || document.querySelector(`[data-toggle-entry][data-entry-id="${CSS.escape(id)}"]`)?.closest('.ledger-entry-cell') || null;
      drawTagPicker();
      placeTagPicker();
    }
    function setupTagPicker() {
      const pop = document.createElement('div');
      pop.className = 'tag-pop';
      pop.hidden = true;
      pop.innerHTML = '<p class="tag-pop-title"></p><div class="tag-pop-list"></div><input type="text" name="new-tag" placeholder="New tag, then Enter" aria-label="New tag" autocomplete="off" spellcheck="false" enterkeyhint="done"><p class="tag-pop-hint">Click a tag to add it · × to remove · Esc to close</p>';
      document.body.append(pop);
      tagPicker.pop = pop;
      const input = pop.querySelector('input');
      pop.addEventListener('click', event => {
        const chip = event.target.closest('[data-pick-tag]');
        if (chip) toggleRowTag(chip.dataset.pickTag, chip.getAttribute('aria-pressed') !== 'true');
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && input.value.trim()) {
          event.preventDefault();
          toggleRowTag(input.value, true);
          input.value = '';
        } else if (event.key === 'Escape') {
          event.preventDefault();
          closeTagPicker();
        }
      });
      document.addEventListener('pointerdown', event => {
        if (!pop.hidden && !pop.contains(event.target) && !event.target.closest?.('.ledger-entry-line time')) closeTagPicker();
      }, true);
      addEventListener('scroll', () => { if (!pop.hidden) placeTagPicker(); }, true);
    }
    // ---- Descriptions ---------------------------------------------------------------------------
    // Any section, subsection, entry or note can carry a longer description. It is kept off the row itself — the row
    // shows only a dot — and opens beside it, read-only. Editing needs the padlock: the ledger is worked by holding and
    // double-clicking rows, and a description is the one thing there that is prose rather than a figure, so it is the
    // easiest thing to overwrite by accident. Locked by default means a stray gesture can never cost you one.
    //
    // A line of the description that reads "=paid" also sets the row's status; the word shows as a capsule, coloured by what it
    // means (see ExpenseStore.readStatus), on the row and in the popover.
    const aboutPop = { pop: null, scope: null, row: null, unlocked: false };
    // Where a description lives, by the scope the mark carries.
    function aboutHome(scope) {
      if (!scope) return null;
      if (scope.kind === 'entry' || scope.kind === 'note') {
        const item = transactions.find(row => row.id === scope.id);
        return item ? { label: item.description, read: () => item.about || '', write: text => { if (text) item.about = text; else delete item.about; saveTransactions(); } } : null;
      }
      const scoped = panelScope(scope.mKey, scope.property);
      const section = scoped.own().find(item => item.name === scope.section);
      if (!section) return null;
      if (scope.kind === 'section') {
        return { label: section.name, read: () => section.about || '', write: text => { if (text) section.about = text; else delete section.about; scoped.save(); } };
      }
      return {
        label: scope.category,
        read: () => section.subAbout?.[scope.category] || '',
        write: text => {
          if (text) (section.subAbout ||= {})[scope.category] = text;
          else if (section.subAbout) delete section.subAbout[scope.category];
          scoped.save();
        }
      };
    }
    const ABOUT_KINDS = { section: 'Section', subsection: 'Subsection', entry: 'Entry', note: 'Note' };
    function aboutMoneyKind(scope) {
      if (scope?.kind === 'section' || scope?.kind === 'subsection') {
        return moneyKindForLedgerSection(scope.mKey, scope.property, scope.section);
      }
      if (scope?.kind === 'entry' || scope?.kind === 'note') return moneyKindForLedgerEntry(scope.id);
      return '';
    }
    function drawAboutPop() {
      const { pop, scope, unlocked } = aboutPop;
      const home = aboutHome(scope);
      if (!home) return closeAboutPop();
      const readOnlyMoney = Boolean(aboutMoneyKind(scope));
      const text = home.read();
      const status = ExpenseStore.readStatus(text);
      const body = ExpenseStore.statusless(text);
      pop.querySelector('.about-pop-kind').textContent = ABOUT_KINDS[scope.kind] || '';
      pop.querySelector('.about-pop-title').textContent = home.label || '';
      pop.querySelector('.about-pop-status').innerHTML = status
        ? `<small class="ledger-status is-${status.tone}" title="Set by the line “=${escapeHtml(status.word)}” in the description">${escapeHtml(status.word)}</small>` : '';
      const lock = pop.querySelector('[data-about-lock]');
      lock.setAttribute('aria-pressed', String(unlocked));
      lock.title = unlocked ? 'Lock it again, leaving it as it was' : 'Unlock to edit this description';
      lock.innerHTML = `<i class="ti ti-${unlocked ? 'lock-open' : 'lock'}" aria-hidden="true"></i><span>${unlocked ? 'Editing' : 'Locked'}</span>`;
      lock.hidden = isViewer || readOnlyMoney;
      pop.querySelector('.about-pop-read').innerHTML = body
        ? LedgerSearch.markTags(escapeHtml(body)).replace(/\n/g, '<br>')
        : '<em class="about-pop-empty">No description yet.</em>';
      pop.querySelector('.about-pop-read').hidden = unlocked;
      const edit = pop.querySelector('.about-pop-edit');
      edit.hidden = !unlocked;
      if (unlocked) {
        const field = edit.querySelector('textarea');
        if (document.activeElement !== field) field.value = text;
      }
      pop.querySelector('.about-pop-hint').textContent = unlocked
        ? 'A line of its own reading “=paid” (or done, pending, due…) sets the status · Esc to cancel'
        : readOnlyMoney ? 'Read-only here. Manage this item in the Money pane.' : 'Read-only. Press the padlock to edit.';
    }
    function placeAboutPop() {
      const { pop, row } = aboutPop;
      if (!row?.isConnected) return;
      const r = row.getBoundingClientRect();
      const below = innerHeight - r.bottom > pop.offsetHeight + 12 || r.top < pop.offsetHeight + 12;
      pop.style.top = `${below ? r.bottom + 4 : r.top - pop.offsetHeight - 4}px`;
      pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`;
    }
    // `startEditing` opens it straight into the editor: that is what "Add description" from the row menu does, since
    // there is nothing to read yet.
    function openAboutPop(scope, row, startEditing = false) {
      if (!aboutHome(scope)) return showToast('That row is no longer here. Refresh and try again.');
      if (startEditing && aboutMoneyKind(scope)) return showToast('Manage this item in the Money pane.');
      if (startEditing && isViewer) return viewOnly();
      Object.assign(aboutPop, { scope, row: row || aboutPop.row, unlocked: Boolean(startEditing) && !isViewer });
      aboutPop.pop.hidden = false;
      drawAboutPop();
      placeAboutPop();
      if (aboutPop.unlocked) {
        const field = aboutPop.pop.querySelector('textarea');
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      }
    }
    function closeAboutPop() {
      if (!aboutPop.pop || aboutPop.pop.hidden) return;
      aboutPop.pop.hidden = true;
      Object.assign(aboutPop, { scope: null, row: null, unlocked: false });
    }
    function saveAboutPop() {
      const { pop, scope } = aboutPop;
      if (aboutMoneyKind(scope)) {
        aboutPop.unlocked = false;
        drawAboutPop();
        return showToast('Manage this item in the Money pane.');
      }
      const home = aboutHome(scope);
      if (!home) return closeAboutPop();
      const text = pop.querySelector('textarea').value.trim();
      const had = home.read();
      home.write(text);
      aboutPop.unlocked = false;
      renderLedger();
      // The row was drawn again: find it so the popover stays put over it.
      aboutPop.row = aboutRowFor(scope);
      if (!aboutPop.row || !text) closeAboutPop();
      else { drawAboutPop(); placeAboutPop(); }
      showToast(text ? (had ? 'Description updated.' : 'Description added.') : 'Description removed.');
    }
    // The element a scope's popover sits over, after a redraw.
    function aboutRowFor(scope) {
      const mark = [...document.querySelectorAll('#ledger [data-about]')]
        .find(item => { try { return sameScope(JSON.parse(item.dataset.about), scope); } catch (error) { return false; } });
      return mark ? (mark.closest('.ledger-entry-cell, .ledger-cat, .ledger-type-section') || mark) : null;
    }
    const sameScope = (a, b) => a && b && a.kind === b.kind && (a.id ? a.id === b.id
      : a.mKey === b.mKey && a.property === b.property && a.section === b.section && a.category === b.category);
    function setupAboutPop() {
      const pop = document.createElement('div');
      pop.className = 'about-pop';
      pop.hidden = true;
      pop.innerHTML = `<div class="about-pop-head"><span class="about-pop-kind"></span><b class="about-pop-title"></b><span class="about-pop-status"></span>
          <button type="button" class="mini-btn about-pop-lock" data-about-lock aria-pressed="false"></button></div>
        <div class="about-pop-read"></div>
        <div class="about-pop-edit" hidden><textarea rows="4" aria-label="Description" placeholder="What this is about… then a line reading =paid to set a status" spellcheck="false"></textarea>
          <div class="about-pop-actions"><button type="button" class="quiet-button" data-about-cancel>Cancel</button><button type="button" class="primary-button" data-about-save>Save</button></div></div>
        <p class="about-pop-hint"></p>`;
      document.body.append(pop);
      aboutPop.pop = pop;
      pop.addEventListener('click', event => {
        if (event.target.closest('[data-about-lock]')) {
          if (isViewer) return viewOnly();
          if (aboutMoneyKind(aboutPop.scope)) return showToast('Manage this item in the Money pane.');
          aboutPop.unlocked = !aboutPop.unlocked;
          drawAboutPop();
          placeAboutPop();
          if (aboutPop.unlocked) pop.querySelector('textarea').focus();
          return;
        }
        if (event.target.closest('[data-about-save]')) return saveAboutPop();
        if (event.target.closest('[data-about-cancel]')) {
          aboutPop.unlocked = false;
          if (!aboutHome(aboutPop.scope)?.read()) return closeAboutPop();
          drawAboutPop();
          placeAboutPop();
        }
      });
      pop.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); closeAboutPop(); }
        // Ctrl/Cmd+Enter saves; plain Enter keeps writing, since a description is prose.
        else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); saveAboutPop(); }
      });
      document.addEventListener('pointerdown', event => {
        if (!pop.hidden && !pop.contains(event.target) && !event.target.closest?.('[data-about]')) closeAboutPop();
      }, true);
      // Esc closes it from anywhere: saving hands focus back to the ledger, so the popover rarely holds it.
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || pop.hidden) return;
        event.preventDefault();
        closeAboutPop();
      }, true);
      // The dot on a row opens its description, without opening, editing or toggling the row it sits in.
      document.querySelector('#ledger').addEventListener('click', event => {
        const mark = event.target.closest('[data-about]');
        if (!mark) return;
        event.preventDefault();
        event.stopPropagation();
        let scope;
        try { scope = JSON.parse(mark.dataset.about); } catch (error) { return; }
        const row = mark.closest('.ledger-entry-cell, .ledger-cat, .ledger-type-section') || mark;
        if (!pop.hidden && sameScope(aboutPop.scope, scope)) return closeAboutPop();
        openAboutPop(scope, row);
      }, true);
      addEventListener('scroll', () => { if (!pop.hidden) placeAboutPop(); }, true);
    }

    const todayKey = () => { const now = new Date(); return `${keyOf(now.getFullYear(), now.getMonth())}-${String(now.getDate()).padStart(2, '0')}`; };

    // ---- Special cards and hashtags, on one page (the ★ tab). A legend on the left lists every special card, by year,
    // and every hashtag; the right side holds the cards, grouped by year, then the hashtags. Each group, each card and each
    // tag folds open or closed. The cards are the special events' own ledgers, drawn and edited exactly as before.
    const HUB_FOLDS_KEY = `${STORAGE_KEY}-hub-folds`;
    const hubFolds = (() => {
      try { return JSON.parse(localStorage.getItem(HUB_FOLDS_KEY) || '{}') || {}; } catch (error) { return {}; }
    })();
    const hubOpenTags = new Set(JSON.parse(sessionStorage.getItem(`${STORAGE_KEY}-hub-tags`) || '[]'));
    let hubFilter = '';
    let hubLoading = false;
    // A group is open unless folded; the legend's groups start folded on a phone, where they sit above the cards.
    const hubOpen = key => hubFolds[key] ?? (key.endsWith(':closed') ? false : !(key.startsWith('legend:') && isPhone()));
    function setHubFold(key, open) {
      if (hubOpen(key) === open) return;
      hubFolds[key] = open;
      try { localStorage.setItem(HUB_FOLDS_KEY, JSON.stringify(hubFolds)); } catch (error) { /* Not remembered; still applies now. */ }
    }
    const saveHubTags = () => sessionStorage.setItem(`${STORAGE_KEY}-hub-tags`, JSON.stringify([...hubOpenTags]));
    const hubMoney = (minor, property) => `${minor < 0 ? '−' : ''}${formatMoney(Math.abs(minor), property)}`;
    const hubSums = rows => hashtagSums(rows).map(([property, sum]) => `<span class="hashtag-sum"><b>${escapeHtml(regions[property]?.code || property)}</b><span class="income">${hubMoney(sum.in, property)}</span><span class="expense">${hubMoney(sum.out, property)}</span><span class="balance">${hubMoney(sum.in - sum.out, property)}</span></span>`).join('');
    const hubFold = (key, cls, head, body) => `<details class="${cls}" data-hub-fold="${key}"${hubOpen(key) ? ' open' : ''}><summary>${head}</summary>${body}</details>`;
    const chevron = '<i class="ti ti-chevron-right hub-caret" aria-hidden="true"></i>';
    // A tag's heading: its name, how many entries over which months, and its sums per currency.
    function hubTagHead(entry) {
      const dates = entry.rows.map(row => row.date).sort();
      const span = dates.length ? [dates[0], dates[dates.length - 1]].map(date => monthLabel(new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, 1))) : [];
      const when = span.length ? ` · ${span[0] === span[1] ? span[0] : `${span[0]} – ${span[1]}`}` : '';
      return `${chevron}<b>#${escapeHtml(entry.tag)}</b><span class="pill-count">${entry.rows.length}</span><small>${entry.rows.length} ${entry.rows.length === 1 ? 'entry' : 'entries'}${when}</small><span class="hashtag-sums">${hubSums(entry.rows)}</span>`;
    }
    // A tag's entries: newest place first; within it, newest entry first. A row opens where it lives.
    function hubTagBody(entry) {
      const rows = [...entry.rows].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
      const jumpAttr = jump => `data-search-jump='${escapeHtml(JSON.stringify(jump))}'`;
      return [...new Set(rows.map(row => row.where))].map(place => {
        const own = rows.filter(row => row.where === place);
        return `<section class="search-group"><h3 class="search-group-head"><span>${escapeHtml(place)}</span><small>${own.length}</small><span class="search-sums">${hubSums(own)}</span></h3>${own.map(row =>
          `<button type="button" class="search-row${row.kind === 'note' ? ' is-note' : ''}" ${jumpAttr(row.jump)}><span class="search-when">${escapeHtml(dayLabel(row.date))}</span><span class="search-main"><span class="search-desc">${row.kind === 'note' ? '<i class="ti ti-corner-down-right" aria-hidden="true"></i>' : ''}${LedgerSearch.markTags(escapeHtml(row.description))}${row.comment ? `<span class="search-comment">${LedgerSearch.markTags(escapeHtml(row.comment))}</span>` : ''}</span><span class="search-crumbs">${LedgerSearch.markTags(escapeHtml(row.crumbs))}${row.kind === 'note' && row.parent ? ` · in ${escapeHtml(row.parent)}` : ''}</span></span><strong class="search-amount ${row.type === 'net' ? (row.amount < 0 ? 'expense' : 'income') : row.type}">${hubMoney(row.type === 'net' ? Math.abs(row.amount) : row.amount, row.property)}<small>${escapeHtml(regions[row.property]?.code || '')}</small></strong></button>`).join('')}</section>`;
      }).join('');
    }
    function renderHub() {
      const events = store.eventList();
      const years = [...new Set(events.map(event => event.year))].sort((a, b) => b - a);
      const tags = hashtagIndex();
      const state = renderState();
      const entriesIn = id => store.eventItems(id).filter(item => !item.parentId).length;
      const plural = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;
      // Legend: the cards by year (☆ marks one that also counts in its months), then the tags, each with its count.
      const cardLinks = years.map(year => `<p class="hub-legend-year">${year}</p>${events.filter(event => event.year === year).map(event =>
        `<button type="button" class="hub-link${expandedMonths.has(`ev:${event.id}`) ? ' is-open' : ''}" data-hub-card="${escapeHtml(event.id)}" title="Go to ${escapeHtml(event.name)}"><i class="ti ti-star-filled hub-link-icon" aria-hidden="true"></i><span>${escapeHtml(event.name)}</span>${event.include ? '<i class="ti ti-calendar-share hub-link-mark" title="Also counts in its months" aria-label="Also counts in its months"></i>' : ''}<small>${entriesIn(event.id)}</small></button>`).join('')}`).join('');
      const tagLinks = tags.map(entry => `<button type="button" class="hub-link tag-c${LedgerSearch.tagColour(entry.tag)}" data-hub-tag-link="${escapeHtml(entry.tag)}" title="Go to #${escapeHtml(entry.tag)}"><i class="ti ti-hash hub-link-icon" aria-hidden="true"></i><span>${escapeHtml(entry.tag)}</span><small>${entry.rows.length}</small></button>`).join('');
      const loading = hubLoading ? '<i class="ti ti-loader-2 search-spin hub-loading" aria-label="Loading every month"></i>' : '';
      const legend = `<aside class="hub-legend" aria-label="Special cards and hashtags">
        ${hubFold('legend:cards', 'hub-legend-group', `${chevron}<i class="ti ti-star-filled" aria-hidden="true"></i><span>Special cards</span><small>${events.length}</small>`, `<nav class="hub-links">${cardLinks || '<p class="hub-empty">None yet</p>'}</nav>`)}
        ${hubFold('legend:tags', 'hub-legend-group', `${chevron}<i class="ti ti-hash" aria-hidden="true"></i><span>Hashtags</span><small>${tags.length}</small>${loading}`, `<input class="hub-filter" type="search" name="hashtag-filter" data-hub-filter placeholder="Find a hashtag" aria-label="Find a hashtag" autocomplete="off" spellcheck="false" value="${escapeHtml(hubFilter)}"><nav class="hub-links">${tagLinks || `<p class="hub-empty">${hubLoading ? 'Loading…' : 'None yet'}</p>`}</nav>`)}
      </aside>`;
      const tools = events.length ? '<div class="hub-tools"><button type="button" class="quiet-button" data-hub-all="open" title="Open every card">Expand all</button><button type="button" class="quiet-button" data-hub-all="close" title="Close every card">Collapse all</button></div>' : '';
      const cards = hubFold('cards', 'hub-section', `${chevron}<h2><i class="ti ti-star-filled" aria-hidden="true"></i>Special cards</h2><small>${plural(events.length, 'card')}</small>`,
        `<div class="hub-section-body">${tools}${years.map(year => {
          const ofYear = events.filter(event => event.year === year);
          return hubFold(`year:${year}`, 'hub-year', `${chevron}<span>${year}</span><small>${plural(ofYear.length, 'card')}</small>`, `<div class="month-group">${ofYear.map(event => ledgerRenderer.eventBlock(event, year, state) + cardLinksHtml(event)).join('')}</div>`);
        }).join('') || '<p class="ledger-none">No special cards yet. Add one in Year settings.</p>'}</div>`);
      const tagBlocks = tags.map(entry => {
        const open = hubOpenTags.has(entry.tag);
        return `<details class="hub-tag tag-c${LedgerSearch.tagColour(entry.tag)}" data-hub-tag="${escapeHtml(entry.tag)}"${open ? ' open' : ''}><summary>${hubTagHead(entry)}</summary><div class="hub-tag-body">${open ? hubTagBody(entry) : ''}</div></details>`;
      }).join('');
      const tagSection = hubFold('tags', 'hub-section', `${chevron}<h2><i class="ti ti-hash" aria-hidden="true"></i>Hashtags</h2><small>${plural(tags.length, 'tag')}</small>${loading}`,
        `<div class="hub-section-body"><div class="pill-wrap">${tagBlocks}</div>${tagBlocks ? '' : `<p class="ledger-none">${hubLoading ? 'Loading every month…' : 'No hashtags yet. Add one like #gold to an entry’s description or comment, or to a subsection’s name.'}</p>`}</div>`);
      // Shared expenses: every shared entry, Active (money still open on it) and Closed (settled). Each row goes to its entry.
      const sharedAll = sharedRows().map(item => ({ item, owed: store.sharedOwed(item) }))
        .sort((x, y) => String(y.item.date).localeCompare(String(x.item.date)) || x.item.id.localeCompare(y.item.id));
      const sharedList = rows => rows.map(row => sharedRowLine(row.item, row.owed)).join('');
      const activeCount = sharedAll.filter(row => !row.owed?.settled).length;
      // One block per person and currency: the net between us, the open entries, and the settled ones folded away.
      const people = new Map();
      sharedAll.forEach(row => {
        const key = sharedKeyOf(row.item.property, row.item.shared.with);
        if (!people.has(key)) people.set(key, { key, property: row.item.property, name: row.item.shared.with, open: [], done: [] });
        people.get(key)[row.owed?.settled ? 'done' : 'open'].push(row);
      });
      // Two groups: Ongoing (entries with money still open) and Settled (everything settled, from every person). Inside each,
      // one capsule per person and currency.
      const groupBlocks = (kind) => [...people.values()]
        .filter(person => person[kind === 'ongoing' ? 'open' : 'done'].length)
        .sort((x, y) => x.name.localeCompare(y.name))
        .map(person => {
          const { pending } = sharedBundle(person.property, person.name);
          const money = minor => exactMoney(minor, person.property);
          const code = escapeHtml(regions[person.property]?.code || person.property);
          const rows = kind === 'ongoing' ? person.open : person.done;
          let head;
          let body;
          if (kind === 'ongoing') {
            const net = pending.overall;
            const netText = net === 0 ? 'All square' : net > 0 ? `Owes you ${money(net)}` : `You owe ${money(net)}`;
            const buffer = pending.buffer ? `<small class="shared-buffer" title="Paid ahead; used on the next payment">buffer ${pending.buffer > 0 ? '+' : '−'}${money(pending.buffer)}</small>` : '';
            head = `${chevron}<b class="shared-person">${escapeHtml(person.name)}</b><small>${code}</small><span class="pill-count" title="Open entries">${rows.length}</span><span class="shared-net ${net === 0 ? '' : net > 0 ? 'income' : 'expense'}">${netText}</span>${buffer}`;
            body = `<button type="button" class="shared-settle-btn" data-shared-settle="${escapeHtml(person.key)}"><i class="ti ti-arrows-exchange" aria-hidden="true"></i>Settle up…</button><div class="shared-rows">${sharedList(rows)}</div>`;
          } else {
            head = `${chevron}<b class="shared-person">${escapeHtml(person.name)}</b><small>${code}</small><span class="pill-count" title="Settled entries">${rows.length}</span>`;
            body = `<div class="shared-rows">${sharedList(rows)}</div>`;
          }
          return hubFold(`shared:${kind}:${person.key}`, 'shared-person-block', head, `<div class="shared-person-body">${body}</div>`);
        }).join('');
      const ongoingHtml = groupBlocks('ongoing');
      const settledHtml = groupBlocks('settled');
      const group = (kind, title, icon, count, html, empty) => hubFold(`shared:${kind}`, 'shared-group-block', `${chevron}<i class="ti ti-${icon}" aria-hidden="true"></i><span>${title}</span><small>${count}</small>`, html ? `<div class="pill-wrap">${html}</div>` : `<p class="ledger-none">${empty}</p>`);
      const settleSection = hubFold('settlements', 'hub-section', `${chevron}<h2><i class="ti ti-arrows-exchange" aria-hidden="true"></i>Shared expenses</h2><small>${activeCount} ongoing · ${sharedAll.length - activeCount} settled</small>${loading}`,
        `<div class="hub-section-body">${sharedAll.length
          ? group('ongoing', 'Ongoing', 'clock-hour-4', activeCount, ongoingHtml, 'Nothing is open.') + group('settled:closed', 'Settled', 'circle-check', sharedAll.length - activeCount, settledHtml, 'Nothing is settled yet.')
          : '<p class="ledger-none">Nothing shared yet. Right-click an expense and choose “Mark as shared…”.</p>'}</div>`);
      return `<div class="hub">${legend}<div class="hub-main">${cards}${settleSection}${tagSection}</div></div>`;
    }
    // The legend's filter hides the tags (in the legend and on the page) that do not match what is typed.
    function applyHubFilter(host) {
      const typed = hubFilter.trim().replace(/^#/, '').toLocaleLowerCase();
      host.querySelectorAll('[data-hub-tag-link]').forEach(link => { link.hidden = Boolean(typed) && !link.dataset.hubTagLink.includes(typed); });
      host.querySelectorAll('.hub-tag[data-hub-tag]').forEach(tag => { tag.hidden = Boolean(typed) && !tag.dataset.hubTag.includes(typed); });
    }
    // Every year's months are loaded once (reads only), so each tag shows all of its entries.
    function loadHubYears() {
      if (hubLoading) return;
      const missing = store.yearIds().map(Number).filter(year => store.year(year) && !store.isYearLoaded(year));
      if (!missing.length) return;
      hubLoading = true;
      Promise.all(missing.map(year => store.ensureYear(year)))
        .catch(() => showToast('Could not load every month from Firebase.'))
        .finally(() => {
          hubLoading = false;
          if (specialMode) renderLedger({ loadMissing: false });
        });
    }
    function hubReveal(element, mark = element) {
      if (!element) return;
      mark.classList.remove('is-search-hit');
      void mark.offsetWidth; // restart the glow when the same place is chosen twice
      mark.classList.add('is-search-hit');
      element.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    // Opens the page at a card (opened) or a tag (opened), unfolding the groups around it.
    function goToCard(id) {
      const key = `ev:${id}`;
      setSpecialMode(true);
      setHubFold('cards', true);
      setHubFold(`year:${store.events[id]?.year}`, true);
      expandedMonths.add(key);
      saveExpandedMonths();
      renderLedger();
      const block = document.querySelector(`.month-block[data-month-key="${CSS.escape(key)}"]`);
      hubReveal(block, block?.querySelector('.month-ledger-head'));
    }
    function goToTag(tag) {
      setSpecialMode(true);
      setHubFold('tags', true);
      hubOpenTags.add(tag);
      saveHubTags();
      if (hubFilter && !tag.includes(hubFilter.trim().replace(/^#/, '').toLocaleLowerCase())) hubFilter = '';
      renderLedger();
      const block = document.querySelector(`.hub-tag[data-hub-tag="${CSS.escape(tag)}"]`);
      if (!block) return showToast(hubLoading ? `Loading… #${tag} shows once every month is in.` : `No entries with #${tag}.`);
      hubReveal(block, block.querySelector(':scope > summary'));
    }
    function setupHub() {
      const ledgerMain = document.querySelector('#ledger');
      const host = document.querySelector('#month-ledger');
      // Folding is remembered; a tag's entries are drawn when it is opened.
      host.addEventListener('toggle', event => {
        const el = event.target;
        if (!(el instanceof HTMLDetailsElement)) return;
        if (el.dataset.hubFold) return setHubFold(el.dataset.hubFold, el.open);
        const tag = el.dataset.hubTag;
        if (tag === undefined) return;
        if (el.open) {
          hubOpenTags.add(tag);
          const body = el.querySelector('.hub-tag-body');
          const entry = hashtagIndex().find(item => item.tag === tag);
          if (body && entry && !body.childElementCount) body.innerHTML = hubTagBody(entry);
        } else hubOpenTags.delete(tag);
        saveHubTags();
      }, true);
      host.addEventListener('input', event => {
        if (!event.target.matches('[data-hub-filter]')) return;
        hubFilter = event.target.value;
        applyHubFilter(host);
      });
      host.addEventListener('click', event => {
        if (!specialMode) return;
        const all = event.target.closest('[data-hub-all]');
        if (all) {
          event.preventDefault();
          event.stopPropagation();
          store.eventList().forEach(item => (all.dataset.hubAll === 'open' ? expandedMonths.add(`ev:${item.id}`) : expandedMonths.delete(`ev:${item.id}`)));
          if (all.dataset.hubAll === 'open') store.eventList().forEach(item => setHubFold(`year:${item.year}`, true));
          saveExpandedMonths();
          return renderLedger();
        }
        const card = event.target.closest('[data-hub-card]');
        if (card) {
          event.stopPropagation();
          return goToCard(card.dataset.hubCard);
        }
        const tagLink = event.target.closest('[data-hub-tag-link]');
        if (tagLink) {
          event.stopPropagation();
          return goToTag(tagLink.dataset.hubTagLink);
        }
        const unlink = event.target.closest('[data-card-unlink]');
        if (unlink) {
          event.preventDefault();
          event.stopPropagation();
          return setCardLink(unlink.dataset.cardUnlink, '');
        }
        const settleUp = event.target.closest('[data-shared-settle]');
        if (settleUp) {
          event.preventDefault();
          event.stopPropagation();
          return openSharedPanel(settleUp.dataset.sharedSettle);
        }
        const sharedJumpRow = event.target.closest('[data-shared-jump]');
        if (sharedJumpRow) {
          event.stopPropagation();
          return openSearchResult(JSON.parse(sharedJumpRow.dataset.sharedJump));
        }
        const row = event.target.closest('.hub-tag [data-search-jump]');
        if (row) {
          event.stopPropagation();
          openSearchResult(JSON.parse(row.dataset.searchJump));
        }
      }, true);
      // A tag in any row opens the page at that tag.
      ledgerMain.addEventListener('click', event => {
        const tag = event.target.closest('[data-hashtag]');
        if (!tag) return;
        event.preventDefault();
        event.stopPropagation();
        goToTag(tag.dataset.hashtag);
      }, true);
      // Links to the former Hashtags page (months.html#tags, #tags/<tag>) open this page at the tag.
      if (/^#tags(\/|$)/.test(location.hash)) {
        const tag = decodeURIComponent(location.hash.slice(6));
        history.replaceState(null, '', location.pathname + location.search);
        setSpecialMode(true);
        // Once the ledger is set up.
        if (tag) setTimeout(() => goToTag(tag));
      }
    }
    function setupSearch() {
      const dialog = document.querySelector('#search-dialog');
      const input = document.querySelector('#search-input');
      const termsEl = document.querySelector('#search-terms');
      const list = document.querySelector('#search-results');
      if (!dialog || !window.LedgerSearch) return;
      let scope = 'year';
      let terms = [];
      let query = '';
      let loading = '';
      let active = -1;
      let timer = null;
      const dateWheelRowHeight = 21;
      const dateValues = { from: '', to: '' };
      const datePickers = [...dialog.querySelectorAll('[data-date-picker]')];
      const yearOf = () => currentMonth.getFullYear();
      const padDatePart = value => String(value).padStart(2, '0');
      const todayIso = () => {
        const now = new Date();
        return `${now.getFullYear()}-${padDatePart(now.getMonth() + 1)}-${padDatePart(now.getDate())}`;
      };
      const dateParts = value => {
        const [year, month, day] = value.split('-').map(Number);
        return { year, month, day };
      };
      const daysInMonth = (year, month) => new Date(year, month, 0).getDate();
      const formatWheelDate = value => {
        const { year, month, day } = dateParts(value);
        return `${padDatePart(day)}-${padDatePart(month)}-${String(year).slice(-2)}`;
      };
      const availableYears = () => [...new Set([...store.yearIds().map(Number), new Date().getFullYear()])].sort((a, b) => a - b);
      const currentPickerDate = picker => dateValues[picker.dataset.datePicker] || todayIso();
      const updatePickerLabel = picker => {
        const value = dateValues[picker.dataset.datePicker];
        picker.querySelector('[data-date-value]').textContent = value ? formatWheelDate(value) : 'DD-MM-YY';
        picker.querySelector('[data-date-clear]').hidden = !value;
      };
      const wheelMarkup = (wheel, values, selected, preview, format) => {
        wheel.replaceChildren();
        values.forEach(value => {
          const option = document.createElement('div');
          option.className = 'date-wheel-option';
          option.setAttribute('role', 'option');
          option.setAttribute('aria-selected', String(selected !== null && value === selected));
          option.setAttribute('aria-label', String(value));
          option.dataset.value = String(value);
          option.textContent = format(value);
          wheel.append(option);
        });
        const focusValue = selected ?? preview;
        if (selected === null) wheel.querySelector(`[data-value="${focusValue}"]`)?.setAttribute('data-preview', '');
      };
      const renderWheelPicker = picker => {
        const wheelBox = picker.querySelector('[data-date-wheel]');
        const { year, month, day } = dateParts(currentPickerDate(picker));
        const selectedDate = dateValues[picker.dataset.datePicker] ? { year, month, day } : null;
        const years = availableYears();
        if (!years.includes(year)) years.push(year);
        const columns = [
          { part: 'day', values: Array.from({ length: daysInMonth(year, month) }, (_, index) => index + 1), selected: selectedDate?.day ?? null, preview: day, label: 'Day', format: padDatePart },
          { part: 'month', values: Array.from({ length: 12 }, (_, index) => index + 1), selected: selectedDate?.month ?? null, preview: month, label: 'Month', format: padDatePart },
          { part: 'year', values: years.sort((a, b) => a - b), selected: selectedDate?.year ?? null, preview: year, label: 'Year', format: value => String(value).slice(-2) }
        ];
        wheelBox.replaceChildren();
        columns.forEach(({ part, values, selected, preview, label, format }) => {
          const column = document.createElement('div');
          column.className = 'date-wheel';
          column.dataset.datePart = part;
          column.dataset.dateLabel = label;
          column.tabIndex = 0;
          column.setAttribute('role', 'listbox');
          column.setAttribute('aria-label', label);
          wheelMarkup(column, values, selected, preview, format);
          wheelBox.append(column);
          const center = selected ?? preview;
          const centerScrollTop = Math.max(0, values.indexOf(center)) * dateWheelRowHeight + dateWheelRowHeight / 2;
          column.scrollTop = centerScrollTop;
          let scrollReady = false;
          requestAnimationFrame(() => {
            column.scrollTop = centerScrollTop;
            requestAnimationFrame(() => { scrollReady = true; });
          });
          column.addEventListener('click', event => {
            const option = event.target.closest('[data-value]');
            if (option) {
              const index = values.indexOf(Number(option.dataset.value));
              column.scrollTop = index * dateWheelRowHeight + dateWheelRowHeight / 2;
              setPickerPart(picker, part, Number(option.dataset.value), part !== 'day');
            }
          });
          let settleTimer = null;
          let previousScrollTop = column.scrollTop;
          column.addEventListener('scroll', () => {
            if (!scrollReady) return;
            if (column.scrollTop === previousScrollTop) return;
            previousScrollTop = column.scrollTop;
            clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
              const options = [...column.querySelectorAll('[data-value]')];
              const index = Math.max(0, Math.min(Math.round((column.scrollTop - dateWheelRowHeight / 2) / dateWheelRowHeight), options.length - 1));
              const option = options[index];
              if (option) setPickerPart(picker, part, Number(option.dataset.value), part !== 'day');
            }, 120);
          }, { passive: true });
          column.addEventListener('keydown', event => {
            if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp'].includes(event.key)) return;
            event.preventDefault();
            const options = [...column.querySelectorAll('[data-value]')];
            const index = Math.max(0, Math.min(Math.round((column.scrollTop - dateWheelRowHeight / 2) / dateWheelRowHeight) + (event.key === 'ArrowDown' || event.key === 'PageDown' ? 1 : -1), options.length - 1));
            column.scrollTo({ top: index * dateWheelRowHeight + dateWheelRowHeight / 2, behavior: 'smooth' });
          });
        });
      };
      function setPickerPart(picker, part, value, rebuild = false) {
        const key = picker.dataset.datePicker;
        const current = dateParts(currentPickerDate(picker));
        current[part] = value;
        current.day = Math.min(current.day, daysInMonth(current.year, current.month));
        const selectedDate = `${current.year}-${padDatePart(current.month)}-${padDatePart(current.day)}`;
        dateValues[key] = selectedDate;
        updatePickerLabel(picker);
        if (rebuild) renderWheelPicker(picker);
        else picker.querySelectorAll('.date-wheel').forEach(column => {
          const selected = current[column.dataset.datePart];
          column.querySelectorAll('[data-value]').forEach(option => {
            option.setAttribute('aria-selected', String(Number(option.dataset.value) === selected));
            option.removeAttribute('data-preview');
          });
        });
        run();
      }
      const showScope = () => dialog.querySelectorAll('[data-search-scope]').forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.searchScope === scope));
        const currentYearOnly = scope === 'year';
        button.setAttribute('aria-label', currentYearOnly ? 'Limit search to the current year' : 'Search all years');
        button.title = currentYearOnly ? 'Limit search to the current year' : 'Search all years';
      });
      const rowsEls = () => [...list.querySelectorAll('[data-search-jump]')];
      const setActive = index => {
        const rows = rowsEls();
        active = rows.length ? Math.max(0, Math.min(index, rows.length - 1)) : -1;
        rows.forEach((row, i) => row.classList.toggle('is-active', i === active));
        rows[active]?.scrollIntoView({ block: 'nearest' });
      };
      const draw = () => {
        const selectedFrom = dateValues.from;
        const selectedTo = dateValues.to;
        const from = selectedFrom || selectedTo;
        const to = selectedTo || selectedFrom;
        if (selectedFrom && selectedTo && from > to) {
          termsEl.innerHTML = '';
          list.innerHTML = '<p class="search-empty">The start date must be on or before the end date.</p>';
          return;
        }
        const hasDateFilter = Boolean(selectedFrom || selectedTo);
        if (query.length < 2 && !hasDateFilter) {
          termsEl.innerHTML = '';
          list.innerHTML = '<p class="search-empty">Search in Telugu or English, or choose a date or date range.</p>';
          return;
        }
        const found = LedgerSearch.results(searchRows(scope === 'year' ? yearOf() : null), terms, {
          from, to, includeAll: query.length < 2
        });
        termsEl.innerHTML = LedgerSearch.termsHtml(terms, found.counts, escapeHtml);
        list.innerHTML = (loading ? `<p class="search-empty"><i class="ti ti-loader-2 search-spin" aria-hidden="true"></i> Loading ${loading}…</p>` : '') + LedgerSearch.resultsHtml(found, terms, ledgerCtx);
        setActive(0);
      };
      // Months not fetched yet are loaded once (only reads), then the results are drawn again.
      const ensureLoaded = async () => {
        const years = scope === 'year' ? [yearOf()] : store.yearIds().map(Number);
        const missing = years.filter(year => store.year(year) && !store.isYearLoaded(year));
        if (!missing.length) return;
        loading = missing.length === 1 ? String(missing[0]) : `${missing.length} years`;
        draw();
        try { await Promise.all(missing.map(year => store.ensureYear(year))); } catch (error) { showToast('Could not load every month from Firebase.'); }
        loading = '';
        draw();
      };
      const run = () => {
        query = input.value.trim();
        const asked = query;
        const hasDateFilter = Boolean(dateValues.from || dateValues.to);
        if (dateValues.from && dateValues.to && dateValues.from > dateValues.to) {
          draw();
          return;
        }
        if (query.length < 2) {
          terms = [];
          draw();
          if (hasDateFilter) ensureLoaded();
          return;
        }
        LedgerSearch.expand(query, next => {
          if (asked !== query) return; // a newer query has started
          terms = next;
          draw();
        });
        ensureLoaded();
      };
      const open = () => {
        if (dialog.open) return input.focus();
        showScope();
        dialog.showModal();
        datePickers.forEach(renderWheelPicker);
        input.focus();
        input.select();
        run();
      };
      document.querySelector('#search-button')?.addEventListener('click', open);
      document.addEventListener('keydown', event => {
        const typing = event.target.closest?.('input, textarea, select, [contenteditable="true"]');
        if ((event.key === '/' && !typing && !event.ctrlKey && !event.metaKey) || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k')) {
          if (document.querySelector('dialog[open]:not(#search-dialog)')) return;
          event.preventDefault();
          open();
        }
      });
      input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(run, 220);
      });
      datePickers.forEach(picker => {
        const key = picker.dataset.datePicker;
        updatePickerLabel(picker);
        renderWheelPicker(picker);
        picker.querySelector('[data-date-clear]').addEventListener('click', () => {
          dateValues[key] = '';
          updatePickerLabel(picker);
          renderWheelPicker(picker);
          run();
        });
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setActive(active + (event.key === 'ArrowDown' ? 1 : -1));
        } else if (event.key === 'Enter') {
          event.preventDefault();
          clearTimeout(timer);
          if (input.value.trim() !== query) return run();
          rowsEls()[active]?.click();
        }
      });
      dialog.querySelectorAll('[data-search-scope]').forEach(button => button.addEventListener('click', () => {
        scope = scope === 'year' ? 'all' : 'year';
        showScope();
        run();
      }));
      list.addEventListener('click', event => {
        const row = event.target.closest('[data-search-jump]');
        if (!row) return;
        dialog.close();
        openSearchResult(JSON.parse(row.dataset.searchJump));
      });
      list.addEventListener('mousemove', event => {
        const row = event.target.closest('[data-search-jump]');
        if (row) setActive(rowsEls().indexOf(row));
      });
    }
    // ---- Sync markers and panel (see "This device and Firebase" below) ----
    // The card a Firebase path belongs to: a month, a special card, or the year card for a year's own node.
    function cardOf(path) {
      const month = /^months\/(\d{4})_(\w+)/.exec(path);
      if (month) return keyOf(Number(month[1]), ExpenseStore.MONTH_NAMES.indexOf(month[2]));
      const event = /^events\/([^/]+)/.exec(path);
      if (event) return `ev:${event[1]}`;
      const year = /^years\/(\d{4})/.exec(path);
      if (year) return `yr:${year[1]}`;
      return null;
    }
    // ↑ on cards changed here and still waiting; ↓ on cards Firebase has newer (both, when both).
    function syncMarks() {
      const marks = new Map();
      const add = (path, kind) => {
        const key = cardOf(path);
        if (!key) return;
        const set = marks.get(key) || new Set();
        set.add(kind);
        marks.set(key, set);
      };
      syncState.pending.forEach(path => add(path, 'local'));
      syncState.newer.forEach(path => add(path, 'remote'));
      return marks;
    }
    function applySyncMarks() {
      const marks = syncMarks();
      document.querySelectorAll('.month-block[data-month-key]').forEach(block => {
        const head = block.querySelector('.month-ledger-head h2');
        if (!head) return;
        head.querySelectorAll('.sync-mark').forEach(mark => mark.remove());
        const kinds = marks.get(block.dataset.monthKey);
        if (!kinds) return;
        [['local', 'arrow-up', 'Changed on this device; not in Firebase yet'], ['remote', 'arrow-down', 'Newer in Firebase; this device is updating']].filter(([kind]) => kinds.has(kind)).forEach(([kind, icon, title]) => {
          head.insertAdjacentHTML('beforeend', `<span class="sync-mark is-${kind}" title="${title}" role="img" aria-label="${title}"><i class="ti ti-${icon}" aria-hidden="true"></i></span>`);
        });
      });
    }
    // After a save, the outbox changes: the ↑ markers follow it at once, with no request to Firebase.
    let pendingTimer = null;
    function refreshPendingMarks() {
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(async () => {
        const queue = await store.sync.vault.pending();
        syncState.pending = [...new Set(queue.flatMap(item => Object.keys(item.update).filter(path => !path.startsWith('meta/'))))];
        applySyncMarks();
        drawSyncPanel();
      }, 150);
    }
    const when = at => (at ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'not yet');
    function drawSyncPanel() {
      const body = document.querySelector('#sync-body');
      if (!body) return;
      if (!store.sync) {
        body.innerHTML = '<p class="sync-note">This browser cannot keep a copy of the ledger (a private window, say), so it works online only.</p>';
        return;
      }
      const names = paths => [...new Set(paths.map(describePath))];
      const list = paths => `<ul class="sync-paths">${names(paths).slice(0, 12).map(name => `<li>${escapeHtml(name)}</li>`).join('')}${names(paths).length > 12 ? `<li>and ${names(paths).length - 12} more</li>` : ''}</ul>`;
      const rows = [];
      // Why nothing is leaving this device. Without this the panel can only say what is waiting, which reads as patience
      // when it is actually a refusal that will never clear on its own.
      if (syncState.error) rows.push(`<li class="is-error"><i class="ti ti-alert-triangle" aria-hidden="true"></i><div><b>Firebase refused the last send</b><span>${escapeHtml(syncState.error)}</span></div></li>`);
      if (syncState.offline) rows.push(`<li class="is-offline"><i class="ti ti-wifi-off" aria-hidden="true"></i><div><b>Offline</b><span>Working from this device; changes go out when the connection returns.</span></div></li>`);
      if (syncState.pending.length) rows.push(`<li class="is-local"><i class="ti ti-arrow-up" aria-hidden="true"></i><div><b>Changed here, not in Firebase yet</b>${list(syncState.pending)}</div></li>`);
      if (syncState.newer.length) rows.push(`<li class="is-remote"><i class="ti ti-arrow-down" aria-hidden="true"></i><div><b>Newer in Firebase</b>${list(syncState.newer)}</div></li>`);
      if (!rows.length) rows.push(`<li class="is-ok"><i class="ti ti-circle-check" aria-hidden="true"></i><div><b>This device and Firebase match</b><span>Last checked ${when(syncState.checkedAt)}.</span></div></li>`);
      const kb = syncState.bytes / 1024;
      const size = kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(kb))} KB`;
      const copy = isViewer ? 'what you have opened' : syncState.mirroredAt ? `the whole ledger (downloaded ${when(syncState.mirroredAt)})` : 'being downloaded…';
      body.innerHTML = `<ul class="sync-states">${rows.join('')}</ul><p class="sync-note">On this device: ${copy} · ${syncState.kept} parts · ${size}${syncState.busy ? ' · syncing…' : ''}</p>${syncState.needsRefresh ? '<p class="sync-note is-refresh">This page shows data Firebase has changed since; it refreshes once you finish editing.</p>' : ''}`;
      document.querySelector('[data-sync="download"]').hidden = isViewer;
    }
    function setupSyncPanel() {
      const dialog = document.querySelector('#sync-dialog');
      const button = document.querySelector('#sync-button');
      if (!dialog || !button) return;
      button.addEventListener('click', () => {
        drawSyncPanel();
        dialog.showModal();
      });
      dialog.addEventListener('click', async event => {
        const button = event.target.closest('[data-sync]');
        const action = button?.dataset.sync;
        if (!action) return;
        if (!store.sync) return showToast('This browser cannot keep a copy of the ledger.');
        button.disabled = true;
        drawSyncPanel();
        // Whatever the sync runs into, the button comes back: one that stayed disabled would leave no way to try again.
        try {
          await syncNow({ everything: action === 'download' });
        } catch (error) {
          console.error('Could not sync with Firebase.', error);
          showToast('Could not sync with Firebase. Check your connection and try again.');
        } finally {
          button.disabled = false;
          drawSyncPanel();
        }
        if (syncState.needsRefresh) {
          dialog.close();
          showToast('Showing the newer data from Firebase…');
          setTimeout(() => window.location.reload(), 800);
        }
      });
      dialog.addEventListener('close', () => { if (syncState.needsRefresh && store.sync) setTimeout(() => window.location.reload(), 300); });
    }
    ensureNextYear();
    setupYearConfig();
    setupMonthSettings();
    setupSectionSetup();
    setupAllocDialog();
    setupMergeDialog();
    setupSharedDialogs();
    setupMoneyPage();
    // A change made elsewhere (a month card edited, an entry added or deleted) rebuilds the stored report; when this page is open it
    // is redrawn from it, unless something is being typed here (it is drawn again as soon as that is done).
    store.onSharedReport = () => {
      if (!peoplePageOpen()) return;
      if (ppState.editing || ppState.adding || ppState.noteEdit || ppState.renaming || document.activeElement?.closest?.('#pp-settle-form, .pp-note-form')) return;
      renderSharedPanel();
    };
    store.resumeSharedReport();
    setupDayDialog();
    setupSettleItemDialog();
    setupCloseDialog();
    setupLegacyUnpackDialog();
    setupAboutPop();
    setupHub();
    setupTagPicker();
    setupRowMenu();
    setupLedger();
    setupSearch();
    document.querySelectorAll('[data-close-dialog]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
    // Light or dark: remembered per browser; dark is the default.
    const themeButton = document.querySelector('#theme-button');
    const showTheme = () => {
      const light = document.documentElement.dataset.theme === 'light';
      themeButton.innerHTML = `<i class="ti ti-${light ? 'moon' : 'sun'}" aria-hidden="true"></i>`;
      themeButton.setAttribute('aria-label', `Switch to ${light ? 'dark' : 'light'} theme`);
      themeButton.title = `Switch to ${light ? 'dark' : 'light'} theme`;
      document.querySelector('meta[name="theme-color"]').content = light ? '#f6f3ec' : '#121417';
    };
    themeButton.addEventListener('click', () => {
      const light = document.documentElement.dataset.theme !== 'light';
      if (light) document.documentElement.dataset.theme = 'light';
      else delete document.documentElement.dataset.theme;
      try { localStorage.setItem('kajanauday-theme', light ? 'light' : 'dark'); } catch (error) { /* Not remembered this time. */ }
      showTheme();
    });
    showTheme();
    document.querySelector('#logout-button').addEventListener('click', () => {
      sessionStorage.removeItem(`${STORAGE_KEY}-passkey-signed-in`);
      sessionStorage.removeItem(`${STORAGE_KEY}-signed-in`);
      sessionStorage.removeItem(`${STORAGE_KEY}-viewer`);
      FamilyAuth.signOut();
      window.location.href = LOGIN_PAGE;
    });
    if (isViewer) {
      setSaveStatus('viewer');
    }
    // ---- This device and Firebase, kept the same ----
    // With a copy on this device (store.sync), changes made here go out as soon as there is a connection, and parts that
    // another device changed are fetched again. An admin also keeps the whole ledger here: every month of every year and
    // the special cards, downloaded once in the background and kept up to date, so all of it opens and changes offline.
    // Months (and special cards, and the year card) that differ carry a marker: ↑ changed here, not in Firebase yet;
    // ↓ newer in Firebase. The dot in the top bar opens the Sync panel. Sync runs on opening, every three minutes, when the
    // connection returns and when the tab is shown again. Whatever this page shows that Firebase has changed since, it reads
    // again by reloading, once nothing is being edited.
    if (store.sync) {
      const SYNC_EVERY = 3 * 60 * 1000;
      const MIRRORED = 'mirroredAt';
      const fullCopy = !isViewer;
      // The nodes of a full copy: the shell, the special cards, and every month of every year.
      const allPaths = () => ['currencies', 'years', 'events', ...store.yearIds().flatMap(year => ExpenseStore.MONTH_NAMES.map(name => `months/${year}_${name}`))];
      // Whether the page shows a node: the shell always, a month once loaded.
      const onScreen = path => !path.startsWith('months/') || store.synced.has(path.slice(7));
      const idle = () => !hasDraft() && !document.querySelector('dialog[open]') && !document.activeElement?.matches?.('input, textarea, select');
      const reloadWhenIdle = () => {
        if (!syncState.needsRefresh || !idle() || document.hidden) return;
        showToast('Showing the newer data from Firebase…');
        setTimeout(() => window.location.reload(), 1000);
      };
      async function runSync({ everything = false } = {}) {
        if (syncState.busy) return syncState.busy;
        syncState.busy = (async () => {
          // 1. Changes made here go out first (a clash with another device asks which one stays).
          await store.sync.flush();
          if (store.sync.stale) syncState.needsRefresh = true;
          // 2. What differs now.
          let report = await store.sync.compare();
          const kept = new Set(report.kept);
          const missing = fullCopy ? allPaths().filter(path => !kept.has(path)) : [];
          const toPull = everything && fullCopy ? allPaths() : [...new Set([...report.outdated, ...missing])];
          // 3. Parts newer in Firebase, and parts not here yet, are fetched.
          if (toPull.length && !report.offline) {
            const big = toPull.length > 6;
            if (big) showToast(`Downloading the ledger to this device… 0 of ${toPull.length}`);
            const done = await store.sync.pull(toPull, (n, total) => { if (big && (n % 6 === 0 || n === total)) showToast(`Downloading the ledger to this device… ${n} of ${total}`); });
            if (done === toPull.length && (missing.length || everything)) {
              syncState.mirroredAt = Date.now();
              store.sync.vault.write(MIRRORED, syncState.mirroredAt);
              if (big) showToast('The whole ledger is on this device. It works offline too.');
            }
            if (report.outdated.some(onScreen)) syncState.needsRefresh = true;
            report = await store.sync.compare();
          }
          Object.assign(syncState, { pending: report.pending, outdated: report.outdated, newer: report.newer, kept: report.kept.length, bytes: report.bytes, offline: report.offline, error: report.error || null, checkedAt: report.offline ? syncState.checkedAt : Date.now() });
          setSyncStatus(report.offline ? 'offline' : report.queued ? 'pending' : 'synced');
          applySyncMarks();
          drawSyncPanel();
          reloadWhenIdle();
        })().catch(error => {
          console.error('Could not sync with Firebase.', error);
        }).finally(() => { syncState.busy = null; });
        return syncState.busy;
      }
      syncNow = runSync;
      store.sync.vault.read(MIRRORED).then(at => { syncState.mirroredAt = at || null; });
      window.addEventListener('online', () => runSync());
      window.addEventListener('offline', () => setSyncStatus('offline'));
      document.addEventListener('visibilitychange', () => { if (!document.hidden) runSync(); });
      setInterval(() => (syncState.needsRefresh ? reloadWhenIdle() : runSync()), SYNC_EVERY);
      setTimeout(() => runSync(), 1500);
    }
    setupSyncPanel();
    renderLedger();
    })();
