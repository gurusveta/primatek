import { verifiedOutput, lineCalendar, improvements } from './production-scoreboard-config.mjs';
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
let pending = false;
let failed = false;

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
  void refresh();
  setInterval(() => {
    if (!document.hidden) void refresh();
  }, 30000);
});

async function refresh() {
  if (pending) return;
  pending = true;
  const now = Date.now();
  try {
    snapshot = { now, entries: normalizeReports(await fetchReports(client, now)) };
    failed = false;
  } catch (error) {
    console.error('Ошибка загрузки производственного табло', error);
    failed = true;
  } finally {
    pending = false;
    period.disabled = false;
    render();
  }
}

function make(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function renderChart(metric, points) {
  const fig = make('figure', 'scoreboard-chart');
  fig.append(make('figcaption', '', metric.label + ', ' + metric.unit));
  const plotted = points.map(p => p.result[metric.key]);
  const max = Math.max(...plotted, 0);
  const plot = make('ol', 'scoreboard-plot');
  const reading = make('p', 'scoreboard-note');
  points.forEach(({ window, result, markers }, i) => {
    const value = plotted[i];
    const label = date.format(window.from) + ' · ' + (value === null ? 'нет данных' :
      formatAmount(value) + ' ' + metric.unit + (result.quality === 'recorded' ? ' по журналу' : ' подтверждено'));
    const point = make('li', 'scoreboard-point');
    point.title = [label, ...markers.map(m => m.label)].join('\n');
    point.setAttribute('aria-label', point.title);
    point.tabIndex = 0;
    const showReading = () => { reading.textContent = point.title.replaceAll('\n', ' · '); };
    point.addEventListener('focus', showReading);
    point.addEventListener('click', showReading);
    if (i === points.length - 1) showReading();
    if (value === null) {
      point.append(make('span', 'scoreboard-gap', '–'));
    } else {
      const bar = make('span', 'scoreboard-bar ' + result.quality);
      bar.style.height = (max > 0 ? value / max * 100 : 0) + '%';
      point.append(bar);
    }
    if (markers.length) point.append(make('span', 'scoreboard-marker', '◆'));
    plot.append(point);
  });
  const axis = make('div', 'scoreboard-axis scoreboard-note');
  axis.append(make('span', '', date.format(points[0].window.from)), make('span', '', date.format(points.at(-1).window.from)));
  fig.append(plot, axis, reading);
  if (plotted.every(v => v === null)) fig.append(make('p', 'scoreboard-note', 'За эти периоды данных нет.'));
  return fig;
}

function render() {
  if (!snapshot) {
    element('quality').textContent = 'Не удалось загрузить журнал выпуска. Данные недоступны.';
    return;
  }
  const { current, comparison, history: windows } = periodWindows(period.value, snapshot.now);
  const resultFor = createScoreboard(snapshot.entries, verifiedOutput, lineCalendar);
  const currentResult = resultFor(current);
  const [comparisonNow, comparisonBefore] = comparison.map(resultFor);
  for (const { key } of metrics) {
    const value = currentResult[key];
    element(key).textContent = value === null ? '—' : formatAmount(value);
    const delta = percentage(comparisonNow, comparisonBefore, key);
    const node = element(key + '-change');
    node.className = 'scoreboard-note';
    node.removeAttribute('title');
    if (delta !== null) {
      if (delta > 0) node.classList.add('scoreboard-up');
      if (delta < 0) node.classList.add('scoreboard-down');
      node.textContent = change.format(delta / 100) + ' к сопоставимому периоду' +
        (comparisonNow.quality === 'recorded' ? ' · по журналу' : '');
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
    currentResult.quality !== 'verified' && currentResult.excluded ? 'Неоднозначных записей исключено: ' + currentResult.excluded + '.' : ''
  ].filter(Boolean).join(' ');

  const markers = improvements.map(m => ({ ...m, at: Date.parse(m.date + 'T00:00:00+03:00') }))
    .filter(m => m.at >= windows[0].from && m.at <= snapshot.now)
    .sort((a, b) => a.at - b.at);
  const points = windows.map(window => ({
    window,
    result: resultFor(window),
    markers: markers.filter(m => m.at >= window.from && m.at < window.to)
  }));
  element('charts').replaceChildren(...metrics.map(m => renderChart(m, points)));
  const list = element('improvements');
  list.hidden = markers.length === 0;
  list.replaceChildren(...markers.map(m => make('li', '', date.format(m.at) + ' · ' + m.label)));
}
