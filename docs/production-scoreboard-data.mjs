const HOUR = 3600000;
const DAY = 24 * HOUR;
const MSK = 3 * HOUR; // Для периода эксплуатации системы Москва постоянно UTC+3.
const UNIT_KG = 20;
export const eventTypes = ['PRODUCTION', 'PARTY_CLOSE', 'SHIFT_CLOSE'];

export function periodWindows(period, now, count = 12) {
  const local = new Date(now + MSK);
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
  const midnight = Date.UTC(y, m, d) - MSK;
  const monday = midnight - ((local.getUTCDay() + 6) % 7) * DAY;
  const hour = local.getUTCHours();
  const shift = midnight + (hour < 8 ? -4 : hour < 20 ? 8 : 20) * HOUR;
  const start = offset => {
    if (period === 'shift') return shift + offset * 12 * HOUR;
    if (period === 'month') return Date.UTC(y, m + offset, 1) - MSK;
    if (period === 'week') return monday + offset * 7 * DAY;
    return midnight + offset * DAY;
  };
  const make = offset => ({ from: start(offset), to: offset === 0 ? now : start(offset + 1) });
  const current = make(0);
  const previous = make(-1);
  const duration = Math.min(current.to - current.from, previous.to - previous.from);
  return {
    current,
    comparison: [{ from: current.from, to: current.from + duration },
      { from: previous.from, to: previous.from + duration }],
    history: Array.from({ length: count }, (_, i) => make(i - count + 1))
  };
}

function number(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

const operationFields = ['event_type', 'batch_id', 'line_number', 'shift_key', 'package_type'];
const quantities = [
  'delta_boxes_kg', 'delta_finished_kg', 'delta_comp1_kg', 'delta_comp2_kg',
  'unit_from', 'unit_to', 'finished_to', 'comp1_to', 'comp2_to', 'defect_kg',
  'defect_boxes', 'total_good_kg', 'chips_kg'
];

function operationSignature(row) {
  return JSON.stringify([
    ...operationFields.map(field => row[field] ?? null),
    ...quantities.map(field => number(row[field]) ?? row[field] ?? null)
  ]);
}

// Нормализуем журнал целиком, чтобы повторы на границе выбранного периода
// не превратились в новый выпуск. Массу пересекающихся, но разных диапазонов
// нельзя вычислить однозначно: оба исключаются из оценки.
export function normalizeReports(reports) {
  const entries = [];
  const byBatch = new Map();
  const operations = new Map();
  for (const row of reports) {
    if (!row.operation_id || !eventTypes.includes(row.event_type)) continue;
    const signature = operationSignature(row);
    const operation = operations.get(row.operation_id);
    if (!operation) operations.set(row.operation_id, { signature, conflict: false, counted: false });
    else if (operation.signature !== signature) operation.conflict = true;
  }
  for (const row of reports) {
    if (!eventTypes.includes(row.event_type)) continue;
    const at = Date.parse(row.created_at);
    if (!Number.isFinite(at)) continue;
    const operation = operations.get(row.operation_id);
    if (operation?.conflict) {
      entries.push({ at, kg: null, operationConflict: true });
      continue;
    }
    if (operation?.counted) continue;
    if (operation) operation.counted = true;

    if (row.package_type === 'chip') continue;
    const mix = row.package_type === 'mix';
    const box = row.package_type === 'box';
    const mass = number(mix ? row.delta_finished_kg : row.delta_boxes_kg);
    const defect = number(row.defect_kg);
    const total = number(row.total_good_kg);
    const chips = number(row.chips_kg);
    const issue = { at, kg: null };
    if ((mix || box) && mass === 0 && defect === 0 && total !== null &&
        (total === 0 || (mix && total === chips))) continue;
    if (row.package_type == null && total === 0 && (defect ?? 0) === 0) continue;

    const to = number(mix ? row.finished_to : row.unit_to);
    const count = Math.ceil(mass / UNIT_KG);
    const from = mix ? to - count + 1 : number(row.unit_from);
    if ((!mix && !box) || !row.batch_id || !mass ||
        !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
        from < 1 || to - from + 1 !== count) {
      entries.push(issue);
      continue;
    }

    const key = row.batch_id;
    const ranges = byBatch.get(key) || [];
    const validMass = defect === 0 && (!mix || chips !== null) && total === mass + (mix ? chips : 0);
    const repeated = ranges.find(r => r.from === from && r.to === to &&
      r.mass === mass && r.defect === defect && r.mix === mix && r.validMass === validMass);
    if (repeated) continue;
    const entry = { at, kg: validMass ? mass : null };
    for (const prior of ranges) {
      if (from <= prior.to && prior.from <= to) {
        prior.entry.kg = null;
        entry.kg = null;
      }
    }
    ranges.push({ from, to, mass, defect, mix, validMass, entry });
    byBatch.set(key, ranges);
    entries.push(entry);
  }
  return entries;
}

function intervals(records) {
  return records.map(r => ({ ...r, from: Date.parse(r.from), to: Date.parse(r.to) }))
    .filter(r => r.from < r.to)
    .sort((a, b) => a.from - b.from);
}

// Требуем непрерывное покрытие без пересечений. Вес готовой продукции
// берётся только целыми интервалами, а плановые часы обрезаются по окну.
function aggregate(records, window, value, clip) {
  let cursor = window.from;
  let sum = 0;
  if (window.to <= cursor) return null;
  for (const record of records) {
    if (record.to <= window.from || record.from >= window.to) continue;
    const from = clip ? Math.max(record.from, window.from) : record.from;
    const to = clip ? Math.min(record.to, window.to) : record.to;
    const amount = value(record, to - from);
    if (from !== cursor || to > window.to || amount == null) return null;
    cursor = to;
    sum += amount;
  }
  return cursor === window.to ? sum : null;
}

export function createScoreboard(entries, verifiedOutput, lineCalendar) {
  const output = intervals(verifiedOutput);
  const calendar = intervals(lineCalendar);
  return window => {
    const confirmed = aggregate(output, window, r => number(r.kg), false);
    const recorded = entries.filter(r => r.at >= window.from && r.at < window.to);
    const accepted = recorded.filter(r => r.kg !== null);
    const kg = confirmed ?? (accepted.length ? accepted.reduce((sum, r) => sum + r.kg, 0) : null);
    const machineHours = aggregate(calendar, window, (r, duration) => {
      if (!Array.isArray(r.lines) || !r.lines.every(line => Number.isSafeInteger(line) && line > 0) ||
          new Set(r.lines).size !== r.lines.length) return null;
      return r.lines.length * duration / HOUR;
    }, true);
    const hours = (window.to - window.from) / HOUR;
    return {
      shop: kg !== null && hours > 0 ? kg / 1000 / hours : null,
      equipment: kg !== null && machineHours > 0 ? kg / machineHours : null,
      kg,
      hours,
      machineHours,
      quality: confirmed !== null ? 'verified' : kg !== null ? 'recorded' : 'missing',
      excluded: recorded.length - accepted.length,
      operationConflicts: recorded.filter(r => r.operationConflict).length
    };
  };
}

export function percentage(current, previous, metric) {
  const a = current[metric], b = previous[metric];
  if (a === null || b === null || current.quality !== previous.quality) return null;
  if (b === 0) return a === 0 ? 0 : null;
  return (a - b) / b * 100;
}

const columns = ['id', 'created_at', 'operation_id', ...operationFields, ...quantities].join(',');

export async function fetchReports(client, { after = null, changedIds = [], pageSize = 500 } = {}) {
  const signal = AbortSignal.timeout(12000);
  const base = (fields = columns) => client.from('shift_reports').select(fields)
    .in('event_type', eventTypes).abortSignal(signal);
  let latest = base('id').order('id', { ascending: false }).limit(1);
  if (after !== null) latest = latest.gt('id', after);
  const { data: last, error: lastError } = await latest;
  if (lastError) throw lastError;
  const lastId = last[0]?.id ?? after;
  const rows = [];
  if (last.length) {
    let cursor = after;
    while (true) {
      let query = base().lte('id', lastId).order('id', { ascending: true }).limit(pageSize);
      if (cursor !== null) query = query.gt('id', cursor);
      const { data, error } = await query;
      if (error) throw error;
      if (!data.length) break;
      rows.push(...data);
      cursor = data.at(-1).id;
      if (cursor === lastId) break;
    }
  }

  // Realtime сообщает ключ. Перечитываем запись с теми же правами, что и при опросе.
  // Отсутствие ключа в результате означает удаление или выход из списка событий.
  const changedRows = [];
  for (let offset = 0; offset < changedIds.length; offset += 100) {
    const ids = changedIds.slice(offset, offset + 100);
    const { data, error } = await base().in('id', ids);
    if (error) throw error;
    changedRows.push(...data);
  }
  return { rows, lastId, changedRows };
}
