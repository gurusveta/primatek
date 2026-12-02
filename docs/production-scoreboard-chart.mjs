import { eventScope } from './production-events.mjs';

const width = 560, height = 220;
const left = 57, right = 544, top = 36, bottom = 187;
const svgNS = 'http://www.w3.org/2000/svg';
const tickFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const valueFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const dateOptions = { timeZone: 'Europe/Moscow', month: 'short' };
const shortDate = new Intl.DateTimeFormat('ru-RU', { ...dateOptions, day: 'numeric' });
const shortShift = new Intl.DateTimeFormat('ru-RU', { ...dateOptions, day: 'numeric', hour: '2-digit', minute: '2-digit' });
const shortMonth = new Intl.DateTimeFormat('ru-RU', { ...dateOptions, year: '2-digit' });
const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'medium' });

function html(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function svg(tag, attributes, content) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

function axisStep(max) {
  if (!max) return 1;
  const raw = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 2.5, 5, 10].find(n => n * magnitude >= raw)) * magnitude;
}

export function renderChart(metric, points, markers, period, openEvent) {
  const figure = html('figure', 'scoreboard-chart');
  figure.append(html('figcaption', '', metric.label + ', ' + metric.unit));
  const values = points.map(p => p.result[metric.key]);
  const hasData = values.some(value => value !== null);
  const step = Math.max(0.01, axisStep(Math.max(...values, 0)));
  const stage = html('div', 'scoreboard-stage');
  const plot = svg('svg', { viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
  stage.append(plot);
  const reading = html('p', 'scoreboard-chart-reading', 'За эти периоды данных нет.');
  reading.setAttribute('aria-live', 'polite');

  const spacing = (right - left) / points.length;
  const x = index => left + index * spacing;
  const y = value => bottom - value / (step * 4) * (bottom - top);
  for (let i = 0; i <= 4; i++) {
    const yy = y(i * step);
    plot.append(svg('line', { class: 'scoreboard-grid', x1: left, x2: right, y1: yy, y2: yy }));
    if (hasData) plot.append(svg('text', { x: left - 8, y: yy + 4, 'text-anchor': 'end' }, tickFormat.format(i * step)));
  }

  const format = period === 'month' ? shortMonth : period === 'shift' ? shortShift : shortDate;
  for (const i of [0, 2, 4, 6, 8, points.length - 1]) {
    const xx = x(i);
    plot.append(svg('line', { class: 'scoreboard-grid vertical', x1: xx, x2: xx, y1: top, y2: bottom }));
    plot.append(svg('text', { class: (i === 2 || i === 6 || (period === 'shift' && i === 8)) ? 'scoreboard-minor-date' : '',
      x: xx, y: bottom + 21, 'text-anchor': 'middle' }, format.format(points[i].window.from)));
  }

  for (let i = 1; i < points.length; i++) {
    if (values[i - 1] === null || values[i] === null) continue;
    const quality = points[i - 1].result.quality === 'verified' && points[i].result.quality === 'verified'
      ? 'verified' : 'recorded';
    const segment = `M ${x(i - 1)} ${y(values[i - 1])} L ${x(i)} ${y(values[i])}`;
    plot.append(
      svg('path', { class: 'scoreboard-area ' + quality, d: `${segment} V ${bottom} H ${x(i - 1)} Z` }),
      svg('path', { class: 'scoreboard-line ' + quality, d: segment })
    );
  }

  const markerDetails = html('div', 'scoreboard-event-detail');
  markerDetails.setAttribute('aria-live', 'polite');
  const byDay = new Map();
  markers.forEach((marker, index) => {
    if (!byDay.has(marker.at)) byDay.set(marker.at, []);
    byDay.get(marker.at).push({ ...marker, number: index + 1 });
  });
  for (const [at, dayMarkers] of byDay) {
    const i = points.findIndex(({ window }) => at >= window.from && at < window.to);
    if (i < 0) continue;
    const { from, to } = points[i].window;
    const xx = x(i) + (at - from) / (to - from) * spacing;
    const group = svg('g', { class: 'scoreboard-marker' });
    group.append(svg('line', { x1: xx, x2: xx, y1: top - 8, y2: bottom }));
    plot.append(group);
    const numbers = dayMarkers.map(marker => marker.number);
    const mark = html('button', 'scoreboard-event-button',
      numbers.length > 1 ? numbers[0] + '–' + numbers.at(-1) : numbers[0]);
    mark.type = 'button';
    mark.style.left = (xx / width * 100) + '%';
    mark.style.top = '9%';
    mark.setAttribute('aria-label', date.format(at) + ' · ' + dayMarkers.map(marker => marker.label).join(', '));
    const show = () => {
      markerDetails.replaceChildren(...dayMarkers.map(marker => {
        const card = html('article', '');
        card.append(html('strong', '', marker.number + ' · ' + marker.label),
          html('p', '', date.format(at) + ' · ' + eventScope(marker.lines)),
          html('p', '', marker.description));
        const link = html('button', '', 'Открыть в журнале');
      link.type = 'button';
      link.addEventListener('click', () => openEvent(marker.id));
      card.append(link);
      return card;
      }));
    };
    for (const event of ['pointerenter', 'focus', 'click']) mark.addEventListener(event, show);
    stage.append(mark);
  }

  const last = values.findLastIndex(value => value !== null);
  points.forEach(({ window, result }, i) => {
    const value = values[i];
    if (value === null) return;
    const label = `${(period === 'shift' ? shortShift : date).format(window.from)} · ${value > 0 && value < 0.01 ? '< 0,01' : valueFormat.format(value)} ${metric.unit} · ${result.quality === 'verified' ? 'подтверждено' : 'оценка по журналу'}`;
    const point = html('button', 'scoreboard-point ' + result.quality + (i === last ? ' latest' : ''));
    point.type = 'button';
    point.setAttribute('aria-label', label);
    point.title = label;
    point.style.left = (x(i) / width * 100) + '%';
    point.style.top = (y(value) / height * 100) + '%';
    const show = () => { reading.textContent = label; };
    for (const event of ['pointerenter', 'focus', 'click']) point.addEventListener(event, show);
    stage.append(point);
    if (i === last) show();
  });
  figure.append(stage, reading, markerDetails);
  return figure;
}
