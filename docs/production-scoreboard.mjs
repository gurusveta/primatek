import { setupProductionEvents } from './production-events.mjs';
import { renderChart } from './production-scoreboard-chart.mjs';
import { verifiedOutput, lineCalendar } from './production-scoreboard-config.mjs';
import { periodWindows, normalizeReports, createScoreboard, percentage, fetchReports } from './production-scoreboard-data.mjs';

const element = id => document.getElementById('scoreboard-' + id);
const board = document.getElementById('production-scoreboard');
const dialog = element('dialog');
const period = element('period');
const expand = element('expand');
const fullscreen = element('fullscreen');
const history = element('history');
const amount = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const formatAmount = value => value > 0 && value < 0.01 ? '< 0,01' : amount.format(value);
const change = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1, signDisplay: 'exceptZero', style: 'percent' });
const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric' });
const time = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const metrics = [
  { key: 'shop', label: 'Отдача цеха', unit: 'т/ч' },
  { key: 'equipment', label: 'Удельная отдача оборудования', unit: 'кг/машино-час' }
];
let snapshot;
let improvements = [];
let pending = false;
let failed = false;
let rows = new Map();
let lastId = null;
let lastFull = null;
let fullRequested = false;
let subscribed = false;
let changedIds = new Set();
const refreshInterval = 30000;
const reconciliationInterval = 15 * 60 * 1000;

function syncMode() {
  const expanded = expand.getAttribute('aria-expanded') === 'true';
  history.hidden = !expanded && !dialog.open;
  expand.hidden = dialog.open;
  fullscreen.textContent = dialog.open ? 'Выйти из полноэкранного режима' : 'На весь экран';
}

expand.addEventListener('click', () => {
  const expanded = expand.getAttribute('aria-expanded') !== 'true';
  expand.setAttribute('aria-expanded', expanded);
  expand.textContent = expanded ? 'Свернуть' : 'Развернуть';
  syncMode();
});
fullscreen.addEventListener('click', () => {
  if (dialog.open) {
    dialog.close();
    return;
  }
  dialog.append(board);
  dialog.showModal();
  syncMode();
  fullscreen.focus();
});
dialog.addEventListener('close', () => {
  document.getElementById('production-scoreboard-slot').append(board);
  syncMode();
  fullscreen.focus();
});
period.addEventListener('change', render);
element('period').disabled = true;
document.getElementById('refreshDashboardButton').addEventListener('click', refresh);
window.addEventListener('load', () => {
  if (eventsDemoMode) {
    snapshot = { now: Date.now(), entries: [] };
    period.disabled = false;
    expand.click();
    render();
    return;
  }
  void refresh();
  setInterval(() => {
    if (!document.hidden) void refresh();
  }, refreshInterval);
});
window.addEventListener('online', reconcile);
window.addEventListener('primatek-reports-subscribed', () => {
  if (subscribed || snapshot) reconcile();
  subscribed = true;
});
window.addEventListener('primatek-report-change', ({ detail }) => {
  for (const id of [detail.old?.id, detail.new?.id]) {
    if (id != null) changedIds.add(id);
  }
});

function reconcile() {
  fullRequested = true;
  void refresh();
}

async function refresh() {
  if (eventsDemoMode || pending) return;
  pending = true;
  const now = Date.now();
  const full = fullRequested || lastFull === null || now - lastFull >= reconciliationInterval;
  fullRequested = false;
  const changed = [...changedIds];
  changedIds = new Set();
  try {
    const update = await fetchReports(client, { after: full ? null : lastId, changedIds: changed });
    const next = full ? new Map() : new Map(rows);
    for (const row of update.rows) next.set(String(row.id), row);
    for (const id of changed) next.delete(String(id));
    for (const row of update.changedRows) next.set(String(row.id), row);
    const visibleReports = [...next.values()]
      .filter(row => Date.parse(row.created_at) < now)
      .sort((a, b) => a.id - b.id);
    snapshot = { now, entries: normalizeReports(visibleReports) };
    rows = next;
    lastId = update.lastId;
    if (full) lastFull = now;
    failed = false;
  } catch (error) {
    for (const id of changed) changedIds.add(id);
    lastFull = null;
    console.error('Ошибка загрузки производственного табло', error);
    failed = true;
  } finally {
    pending = false;
    period.disabled = false;
    render();
    if (fullRequested) void refresh();
  }
}

function make(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function render() {
  if (!snapshot) {
    element('quality').textContent = 'Не удалось загрузить журнал выпуска. Данные недоступны.';
    return;
  }
  const { current, comparison, history: windows } = periodWindows(period.value, snapshot.now);
  const resultFor = createScoreboard(snapshot.entries, eventsDemoMode ? [] : verifiedOutput, eventsDemoMode ? [] : lineCalendar);
  const currentResult = resultFor(current);
  const [comparisonNow, comparisonBefore] = comparison.map(resultFor);
  const display = (id, value) => { element(id).textContent = value === null ? '—' : formatAmount(value); };
  display('output', currentResult.kg === null ? null : currentResult.kg / 1000);
  display('hours', currentResult.hours);
  display('fund', currentResult.machineHours);
  for (const { key, unit } of metrics) {
    const value = currentResult[key];
    display(key, value);
    const previous = element(key + '-previous');
    const before = comparisonBefore[key];
    previous.textContent = before === null ? '—' : formatAmount(before) + ' ' + unit;
    previous.title = time.formatRange(comparison[1].from, comparison[1].to) + ' МСК' +
      (before !== null && comparisonBefore.quality === 'recorded' ? ' · оценка по журналу' : '');
    const delta = percentage(comparisonNow, comparisonBefore, key);
    const node = element(key + '-change');
    node.className = 'scoreboard-change';
    node.removeAttribute('title');
    if (delta !== null) {
      if (delta > 0) node.classList.add('scoreboard-up');
      if (delta < 0) node.classList.add('scoreboard-down');
      const direction = delta > 0 ? '↑' : delta < 0 ? '↓' : '→';
      const arrow = make('span', 'scoreboard-arrow', direction);
      arrow.setAttribute('aria-hidden', 'true');
      const magnitude = Math.abs(delta);
      const formatted = magnitude && magnitude < 0.1
        ? (delta > 0 ? '+' : '−') + '< 0,1 %'
        : change.format(delta / 100);
      node.replaceChildren(arrow, make('strong', '', formatted));
      if (comparisonNow.quality === 'recorded') node.append(make('small', '', 'по журналу'));
      node.title = time.formatRange(comparison[1].from, comparison[1].to) + ' МСК';
    } else if (key === 'equipment' && currentResult.machineHours === null) {
      node.textContent = 'Нет подтверждённого планового фонда линий';
    } else if (key === 'equipment' && currentResult.machineHours === 0) {
      node.textContent = 'Плановый фонд линий равен нулю';
    } else if (comparisonBefore[key] === 0 && comparisonNow[key] > 0) {
      node.textContent = 'Предыдущий показатель равен нулю';
    } else {
      node.textContent = 'Недостаточно сопоставимых данных';
    }
  }

  element('window').textContent = time.formatRange(current.from, current.to) + ' МСК' +
    (current.to !== comparison[0].to ? ' · Для сравнения текущий период ограничен ' + time.format(comparison[0].to) + ' МСК' : '');
  const notes = {
    verified: 'Выпуск подтверждён за весь интервал.',
    recorded: 'Оценка по времени регистрации отчётов. Полнота выпуска не подтверждена.',
    missing: 'Недостаточно данных о выпуске готовой продукции.'
  };
  element('quality').textContent = [
    failed ? 'Ошибка обновления. Показаны данные последней успешной загрузки.' : '',
    notes[currentResult.quality],
    currentResult.quality !== 'verified' && currentResult.excluded ? 'Неоднозначных записей исключено: ' + currentResult.excluded + '.' : '',
    currentResult.operationConflicts ? 'Записей с конфликтом идентификатора операции: ' + currentResult.operationConflicts + '.' : ''
  ].filter(Boolean).join(' ');

  const markers = improvements.map(m => ({ ...m, at: Date.parse(m.date + 'T00:00:00+03:00') }))
    .filter(m => m.at >= windows[0].from && m.at < snapshot.now)
    .sort((a, b) => a.at - b.at);
  const points = windows.map(window => ({
    window,
    result: resultFor(window)
  }));
  element('charts').replaceChildren(...metrics.map(m => renderChart(m, points, markers, period.value)));
  const list = element('improvements');
  list.hidden = markers.length === 0;
  list.replaceChildren(...markers.map((m, i) => make('li', '', (i + 1) + ' · ' + date.format(m.at) + ' · ' + m.label)));
}

// Keep the journal session separate from the operational dashboard and the operator PIN.
const journalClient = eventsDemoMode ? null : supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { storageKey: 'primatek-production-events-auth', detectSessionInUrl: false }
});
const journalReader = eventsDemoMode ? null : supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  accessToken: async () => null
});
setupProductionEvents({ client: journalClient, publicClient: journalReader, demo: eventsDemoMode }, PRIMATEK_LINES, events => {
  improvements = events;
  if (snapshot) render();
});
