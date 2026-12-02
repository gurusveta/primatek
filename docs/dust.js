// Each bag has its own storage key, so saving a bag or acknowledging a
// request cannot overwrite the production drafts or another bag.
const dustStoragePrefix = 'primatek_dust_bag_v1:';
const dustLocales = { ru: 'ru-RU', uz: 'uz-UZ', tg: 'tg-TJ' };
let dustSync;
let closingShiftDust = false;
let renderedDustRows;

function readDustBag(id) {
  return JSON.parse(localStorage.getItem(dustStoragePrefix + id));
}

function writeDustBag(bag, pending) {
  localStorage.setItem(dustStoragePrefix + bag.id, JSON.stringify({ bag, pending }));
}

function storedDustBags() {
  return Object.keys(localStorage).filter(key => key.startsWith(dustStoragePrefix))
    .map(key => readDustBag(key.slice(dustStoragePrefix.length))).filter(Boolean);
}

function shiftDustBags() {
  if (!local.shiftAccepted || !local.sessionId) return [];
  return storedDustBags().filter(({ bag }) => bag.operator_session_id === local.sessionId &&
    bag.line_number === local.line && bag.shift_key === local.shiftKey)
    .sort((a, b) => Date.parse(a.bag.weighed_at) - Date.parse(b.bag.weighed_at) || a.bag.id.localeCompare(b.bag.id));
}

function dustGrams(value) {
  const decimal = String(value).trim().replace(',', '.');
  if (!/^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(decimal)) return 0;
  const grams = Math.round(Number(decimal) * 1000);
  return grams > 0 && grams <= 2147483647 ? grams : 0;
}

function formatDust(grams) {
  return (grams / 1000).toLocaleString(dustLocales[getPrimatekLanguage()], {
    minimumFractionDigits: 1, maximumFractionDigits: 3
  }) + (getPrimatekLanguage() === 'uz' ? ' kg' : ' кг');
}

function shiftDustGrams() {
  return shiftDustBags().reduce((sum, { bag }) => sum + bag.weight_grams, 0);
}

function makeDustBag(weight, batchId = batch?.id ?? null) {
  return {
    id: crypto.randomUUID(), mutation_id: crypto.randomUUID(), revision: 1,
    weight_grams: weight, weighed_at: new Date().toISOString(),
    line_number: local.line, operator_session_id: local.sessionId,
    shift_key: local.shiftKey, batch_id: batchId
  };
}

function importLegacyDust() {
  if (!local.shiftAccepted) return;
  if (!local.sessionId) {
    // Legacy production recovery still needs to find reports without a session ID.
    local.dustLegacySession = true;
    local.sessionId = crypto.randomUUID();
    saveLocal();
  }

  if (local.pendingProduction) return;

  const drafts = Object.entries(local.closeDrafts || {}).filter(([, draft]) => draft.closeDust);
  if (!local.dustImport && !local.dust?.length && !drafts.length) return;
  if (!local.dustImport) {
    const legacyGrams = weight => dustGrams(Number(weight).toFixed(3));
    const bags = (local.dust || []).map(weight =>
      ({ ...makeDustBag(legacyGrams(weight), local.adjustmentsBatchId ?? batch?.id ?? null), imported: true }));
    for (const [batchId, draft] of drafts) {
      bags.push({ ...makeDustBag(legacyGrams(draft.closeDust), batchId), imported: true });
    }
    local.dustImport = bags.filter(bag => bag.weight_grams);
    if (local.dustImport.length) saveLocal();
  }

  // The IDs survive a reload even if it interrupts the import.
  for (const bag of local.dustImport) {
    if (!readDustBag(bag.id)) writeDustBag(bag, true);
  }
  local.dust = [];
  for (const draft of Object.values(local.closeDrafts || {})) delete draft.closeDust;
  delete local.dustImport;
  saveLocal();
}

function saveDustWeight(input, prior = null) {
  if (!local.shiftAccepted || !local.sessionId || closingShiftDust ||
    local.pendingProduction?.report.event_type === 'SHIFT_CLOSE') return false;
  const weight = dustGrams(input.value);
  if (!weight) {
    showNotice('Укажите положительный вес с точностью до 0,001 кг.', 'warning');
    return false;
  }
  try {
    const bag = prior ? {
      ...prior, weight_grams: weight, revision: prior.revision + 1, mutation_id: crypto.randomUUID()
    } : makeDustBag(weight);
    writeDustBag(bag, true);
    return true;
  } catch (error) {
    console.error(error);
    showNotice('Не удалось сохранить мешок на устройстве.', 'error');
    return false;
  }
}

function addDust() {
  const input = document.getElementById('dustInput');
  if (!saveDustWeight(input)) return;
  input.value = '';
  renderDust();
  syncDustChange();
}

function syncDustChange() {
  // Submit a change made during a request as soon as that request completes.
  if (dustSync) void dustSync.then(syncDust);
  else void syncDust();
}

function renderDust() {
  const rows = shiftDustBags();
  const total = formatDust(shiftDustGrams());
  document.getElementById('badgeDust').innerText = total;
  document.getElementById('dustTotal').textContent = total;
  const summary = document.getElementById('summaryDustTotal');
  const submittedDust = local.pendingProduction?.report.handover_summary?.dust_kg;
  if (summary && local.shiftAccepted) {
    summary.textContent = submittedDust == null ? total : formatDust(submittedDust * 1000);
  }
  document.getElementById('dustCount').textContent = rows.length;
  document.getElementById('dustPending').classList.toggle('hidden', !rows.some(row => row.pending));
  const rowsKey = JSON.stringify([getPrimatekLanguage(), rows.map(({ bag }) => [bag.id, bag.mutation_id])]);
  if (renderedDustRows === rowsKey) return;
  renderedDustRows = rowsKey;
  document.getElementById('dustList').replaceChildren(...rows.map(({ bag }) => {
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between gap-2 text-[#cbd5e1]';
    const info = document.createElement('span');
    const time = new Date(bag.weighed_at).toLocaleTimeString(dustLocales[getPrimatekLanguage()], {
      hour: '2-digit', minute: '2-digit'
    });
    info.append(formatDust(bag.weight_grams) + ' · ');
    const label = document.createElement('span');
    label.textContent = bag.imported ? 'Время взвешивания не записано' : time;
    info.append(label);

    const edit = document.createElement('button');
    edit.className = 'p-2 text-[#38bdf8] font-bold';
    edit.textContent = 'Исправить';
    edit.onclick = () => {
      const form = document.createElement('form');
      form.className = 'flex items-center gap-2';
      const input = document.createElement('input');
      input.className = 'w-24 bg-[#080d1a] border border-[#29385c] rounded-lg p-1 text-base text-white';
      input.inputMode = 'decimal';
      input.setAttribute('aria-label', document.getElementById('dustInput').placeholder);
      input.value = bag.weight_grams / 1000;
      const save = document.createElement('button');
      save.textContent = 'Сохранить';
      save.className = edit.className;
      form.append(input, save);
      edit.replaceWith(form);
      input.focus();
      form.onsubmit = event => {
        event.preventDefault();
        const current = readDustBag(bag.id)?.bag;
        if (!current || !saveDustWeight(input, current)) return;
        renderDust();
        syncDustChange();
      };
    };
    row.append(info, edit);
    return row;
  }));
}

function newerDustBag(a, b) {
  return a.revision > b.revision || (a.revision === b.revision && a.mutation_id > b.mutation_id);
}

function cacheDustBag(bag) {
  const cached = readDustBag(bag.id);
  if (!cached || !newerDustBag(cached.bag, bag)) writeDustBag(bag, false);
}

function syncDust() {
  if (!navigator.onLine) return Promise.resolve(false);
  if (dustSync) return dustSync;
  dustSync = (async () => {
    let currentSessionRead = true;
    for (const { bag, pending } of storedDustBags()) {
      if (!pending) continue;
      try {
        const { data, error } = await client.rpc('save_operator_dust_bag', { p_bag: bag })
          .abortSignal(AbortSignal.timeout(8000));
        if (error) throw error;
        cacheDustBag(data);
      } catch (error) {
        console.error('Не удалось синхронизировать мешок:', error);
      }
    }
    if (local.shiftAccepted && local.sessionId) {
      const session = local.sessionId;
      try {
        for (let offset = 0;; offset += 500) {
          const { data, error } = await client.from('operator_dust_bags').select('*')
            .eq('operator_session_id', session).eq('line_number', local.line).eq('shift_key', local.shiftKey)
            .order('id').range(offset, offset + 499).abortSignal(AbortSignal.timeout(8000));
          if (error) throw error;
          data.forEach(cacheDustBag);
          if (data.length < 500) break;
        }
      } catch (error) {
        console.error('Не удалось загрузить мешки смены:', error);
        currentSessionRead = false;
      }
    }
    return currentSessionRead;
  })().catch(error => {
    console.error('Не удалось прочитать очередь мешков:', error);
    return false;
  }).finally(() => {
    dustSync = null;
    renderDust();
  });
  return dustSync;
}

async function confirmShiftDust() {
  // A background sync can already be running with an older queue snapshot.
  if (dustSync) await dustSync;
  return await syncDust() && !shiftDustBags().some(row => row.pending);
}

function startDustSync() {
  const resume = () => { void syncDust(); };
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(dustStoragePrefix)) renderDust();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) resume(); });
  setInterval(() => { if (!document.hidden) resume(); }, 15000);
  resume();
}
