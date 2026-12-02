const repair = 'РЕМОНТ';
export const unknownReason = 'Причина не указана';

export function repairIntervals(rows, from, to) {
  const lines = new Map();
  for (const row of rows) {
    const at = Date.parse(row.created_at);
    if (row.event_type !== 'STATUS_CHANGE' || !row.line_status || !Number.isFinite(at) || at >= to) continue;
    const line = Number(row.line_number);
    if (!lines.has(line)) lines.set(line, new Map());
    lines.get(line).set(row.id, row);
  }
  const intervals = [];
  for (const [line, events] of lines) {
    const ordered = [...events.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || Number(a.id) - Number(b.id));
    let segment;
    let episode;
    const close = (until, endId) => {
      const start = Math.max(from, segment.start);
      const end = Math.min(to, until);
      if (end > start) intervals.push({
        line, episode, reason: segment.reason || unknownReason, sourceStart: segment.start,
        start, end, ms: end - start, ids: [...segment.ids], endId
      });
    };
    for (const row of ordered) {
      const start = Date.parse(row.created_at);
      if (row.line_status !== repair) {
        if (segment) close(start, row.id);
        segment = undefined;
        continue;
      }
      const reason = row.repair_reason?.trim() || '';
      if (!segment) {
        episode = row.id;
        segment = { start, reason, ids: [row.id] };
      } else if (reason && segment.reason && reason !== segment.reason) {
        close(start, row.id);
        segment = { start, reason, ids: [row.id] };
      } else {
        segment.reason ||= reason;
        segment.ids.push(row.id);
      }
    }
    if (segment) close(to, null);
  }
  return intervals;
}

export function lossGroups(intervals) {
  const byReason = new Map();
  for (const interval of intervals) {
    if (!byReason.has(interval.reason)) byReason.set(interval.reason, { reason: interval.reason, ms: 0, events: [] });
    const group = byReason.get(interval.reason);
    group.ms += interval.ms;
    group.events.push(interval);
  }
  const groups = [...byReason.values()].sort((a, b) => b.ms - a.ms || a.reason.localeCompare(b.reason, 'ru'));
  const total = groups.reduce((sum, group) => sum + group.ms, 0);
  let cumulative = 0;
  return groups.map(group => ({ ...group, cumulative: (cumulative += group.ms) / total * 100 }));
}

export const branches = ['Оборудование', 'Материал', 'Процесс', 'Обслуживание'];
export const hypothesisStatuses = ['На проверке', 'Подтверждена', 'Отклонена'];

export function researchKeys(line, range, reason) {
  const context = JSON.stringify([line, range.from, range.to, reason]);
  return { legacy: 'primatek-ishikawa:' + context, current: 'primatek-ishikawa-v2:' + context };
}

export function readResearch(storage, keys) {
  const current = storage.getItem(keys.current);
  if (current) return JSON.parse(current);
  return { id: null, hypotheses: [], legacy: JSON.parse(storage.getItem(keys.legacy) || '{}') || {} };
}

const hours = ms => ms / 3600000;
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' });

function node(tag, value = '') {
  const el = document.createElement(tag);
  el.textContent = value;
  return el;
}

function button(label, run) {
  const el = node('button', label);
  el.type = 'button';
  el.addEventListener('click', run);
  return el;
}

function observations(events, unit) {
  const list = node('ul');
  for (const event of events) {
    const ids = [...new Set([...event.ids, ...(event.endId == null ? [] : [event.endId])])];
    const bounds = date.format(event.start) + ' – ' + date.format(event.end) + ' МСК';
    const original = event.sourceStart < event.start ? ' · начало ' + date.format(event.sourceStart) + ' МСК' : '';
    list.append(node('li', 'Линия №' + event.line + ' · ' + bounds + ' · ' + decimal.format(hours(event.ms)) +
      ' ' + unit + (event.endId == null ? ' · окончание в периоде не зарегистрировано' : '') + original +
      ' · записи № ' + ids.join(', ')));
  }
  return list;
}

export function renderPareto(target, groups, line, onResearch) {
  if (!groups.length) {
    target.textContent = 'За выбранный период ремонты не зарегистрированы.';
    return;
  }
  const unit = line ? 'ч' : 'маш.-ч';
  const width = Math.max(580, 136 + groups.length * 52);
  const height = 265;
  const left = 65, right = width - 58, top = 36, bottom = 226;
  const step = (right - left) / groups.length;
  const max = hours(groups[0].ms);
  const x = i => left + step * (i + 0.5);
  const y = fraction => bottom - fraction * (bottom - top);
  const ns = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, value = '') {
    const el = document.createElementNS(ns, tag);
    for (const [key, val] of Object.entries(attrs)) el.setAttribute(key, val);
    el.textContent = value;
    return el;
  }
  const chart = svg('svg', { class: 'pareto-chart', width, height, role: 'img', 'aria-label': 'Время потерь и накопленная доля' });
  chart.append(svg('text', { x: left, y: 17 }, 'Потери, ' + unit),
    svg('text', { x: right, y: 17, 'text-anchor': 'end' }, 'Накоплено, %'));
  for (let i = 0; i <= 4; i++) {
    const yy = y(i / 4);
    chart.append(svg('line', { class: 'grid', x1: left, x2: right, y1: yy, y2: yy }),
      svg('text', { x: left - 6, y: yy + 4, 'text-anchor': 'end' }, decimal.format(max * i / 4)),
      svg('text', { x: right + 6, y: yy + 4 }, i * 25 + '%'));
  }
  groups.forEach((group, i) => {
    const yy = y(hours(group.ms) / max);
    const bar = svg('rect', { class: 'bar', x: x(i) - step * 0.25, y: yy, width: step * 0.5, height: bottom - yy });
    bar.append(svg('title', {}, group.reason + ' · ' + decimal.format(hours(group.ms)) + ' ' + unit +
      ' · накоплено ' + decimal.format(group.cumulative) + '%'));
    chart.append(bar, svg('text', { x: x(i), y: bottom + 20, 'text-anchor': 'middle' }, String(i + 1)));
  });
  chart.append(svg('polyline', { class: 'curve', points: [left + ',' + bottom,
    ...groups.map((group, i) => x(i) + ',' + y(group.cumulative / 100))].join(' ') }));
  groups.forEach((group, i) => chart.append(svg('circle', {
    class: 'vertex', cx: x(i), cy: y(group.cumulative / 100), r: 4
  })));
  const scroll = node('div');
  scroll.className = 'pareto-scroll';
  scroll.tabIndex = 0;
  scroll.append(chart);
  target.replaceChildren(scroll);
  groups.forEach((group, i) => {
    const details = node('details');
    details.append(node('summary', (i + 1) + '. ' + group.reason + ' · ' + decimal.format(hours(group.ms)) +
      ' ' + unit + ' · накоплено ' + decimal.format(group.cumulative) + '%'),
    observations(group.events, unit), button('Разобрать по Исикаве', () => onResearch(group)));
    target.append(details);
  });
}

export function renderResearch({ line, range, group, showPanel, panel, back }) {
  const keys = researchKeys(line, range, group.reason);
  showPanel('Диаграмма Исикавы', '<div class="board-stack" id="research"></div>');
  const root = panel.querySelector('#research');
  let research;
  try {
    research = readResearch(localStorage, keys);
  } catch {
    root.append(node('p', 'Не удалось прочитать сохранённое исследование.'), button('К Парето', back));
    return;
  }
  const scope = line ? 'Линия №' + line : 'Весь цех';
  root.append(node('h3', group.reason), node('p', scope + ' · ' + range.from + ' — ' + range.to + ' · с 08:00 МСК'));
  const diagram = node('div');
  diagram.className = 'pareto-scroll';
  diagram.innerHTML = '<svg class="research-bone" viewBox="0 0 640 220" aria-label="Ветви исследования">' +
    '<path d="M25 110H565 M565 75L625 110L565 145Z M220 110L155 43H40 M435 110L370 43H260 M220 110L155 182H40 M435 110L370 182H260"/>' +
    branches.map((branch, i) => '<a href="#research-branch-' + i + '" data-branch="' + i + '"><text x="' +
      (i % 2 ? 260 : 40) + '" y="' + (i < 2 ? 33 : 205) + '">' + branch + '</text></a>').join('') +
    '<text x="485" y="98">Проблема</text></svg>';
  root.append(diagram);
  const facts = node('details');
  facts.open = true;
  facts.append(node('summary', 'Зарегистрированные наблюдения'), observations(group.events, line ? 'ч' : 'маш.-ч'));
  root.append(facts, node('h3', 'Гипотезы о первопричинах'));
  const status = node('p');
  status.setAttribute('role', 'status');
  const form = node('form');
  form.className = 'board-stack research-form';
  const editors = [];
  function updateBranchCount(link) {
    const branch = branches[Number(link.dataset.branch)];
    const count = research.hypotheses.filter(item => item.branch === branch).length;
    link.querySelector('text').textContent = branch + ' (' + count + ')';
  }
  function save() {
    try {
      research.id ||= crypto.randomUUID();
      research.hypotheses = editors.map(({ branch, fields }) => ({
        branch, ...Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value.trim()]))
      }));
      localStorage.setItem(keys.current, JSON.stringify(research));
      diagram.querySelectorAll('[data-branch]').forEach(updateBranchCount);
      status.textContent = 'Исследование сохранено на этом устройстве.';
      return true;
    } catch {
      status.textContent = 'Не удалось сохранить исследование.';
      return false;
    }
  }
  function addHypothesis(parent, branch, hypothesis = {}) {
    const fieldset = node('fieldset');
    fieldset.append(node('legend', 'Гипотеза'));
    const fields = {};
    for (const [name, label, type] of [
      ['text', 'Предполагаемая причина', 'textarea'], ['status', 'Статус', 'select'],
      ['owner', 'Ответственный', 'input'], ['method', 'Способ проверки', 'textarea'], ['result', 'Результат проверки', 'textarea']
    ]) {
      const control = node(type);
      if (type === 'select') control.append(...hypothesisStatuses.map(value => new Option(value, value)));
      control.value = hypothesis[name] ?? (name === 'status' ? hypothesisStatuses[0] : '');
      const wrapper = node('label', label);
      wrapper.append(control);
      fieldset.append(wrapper);
      fields[name] = control;
    }
    const editor = { branch, fields };
    editors.push(editor);
    parent.before(fieldset);
    return fields.text;
  }
  branches.forEach((branch, index) => {
    const box = node('fieldset');
    box.id = 'research-branch-' + index;
    box.tabIndex = -1;
    box.append(node('legend', branch));
    if (research.legacy?.[branch]) {
      const legacy = node('details');
      legacy.append(node('summary', 'Прежняя заметка · статус не установлен'), node('p', research.legacy[branch]));
      box.append(legacy);
    }
    const add = button('Добавить гипотезу', () => addHypothesis(add, branch).focus());
    box.append(add);
    research.hypotheses.filter(item => item.branch === branch).forEach(item => addHypothesis(add, branch, item));
    form.append(box);
  });
  diagram.querySelectorAll('[data-branch]').forEach(link => {
    const index = Number(link.dataset.branch);
    updateBranchCount(link);
    link.addEventListener('click', event => {
      event.preventDefault();
      form.querySelector('#research-branch-' + index).focus();
    });
  });
  const controls = node('div');
  controls.className = 'board-actions';
  const saveButton = node('button', 'Сохранить исследование');
  controls.append(saveButton, button('К Парето', back), button('Создать мероприятие', () => {
    if (!save()) return;
    window.dispatchEvent(new CustomEvent('primatek-research-event', { detail: {
      id: research.id, reason: group.reason, line, from: range.from, to: range.to
    }}));
  }));
  form.append(controls, status);
  form.onsubmit = event => { event.preventDefault(); save(); };
  root.append(form);
}
