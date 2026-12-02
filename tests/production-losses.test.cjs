const assert = require('node:assert/strict');
const { test } = require('node:test');
const modules = import('../docs/production-losses.mjs');
const hour = 3600000;
const start = Date.parse('2026-11-30T08:00:00+03:00');
const row = (id, offset, status, reason = null, line = 6, type = 'STATUS_CHANGE') => ({
  id, created_at: new Date(start + offset * hour).toISOString(),
  line_number: line, event_type: type, line_status: status, repair_reason: reason
});

test('ремонт пересекает начало окна и сдачу смены, повторы сохраняют один эпизод', async () => {
  const { repairIntervals } = await modules;
  const rows = [
    row(5, 3, 'В РАБОТЕ'), row(1, -3, 'РЕМОНТ'), row(2, 0, 'РЕМОНТ', null, 6, 'SHIFT_CLOSE'),
    row(3, 0.5, 'РЕМОНТ', 'Обрыв'), row(4, 1, 'РЕМОНТ', 'Обрыв'),
    row(4, 1, 'РЕМОНТ', 'Обрыв'), row(6, 2, 'РЕМОНТ')
  ];
  assert.deepEqual(repairIntervals(rows, start, start + 5 * hour), [{
    line: 6, episode: 1, reason: 'Обрыв', start, end: start + 3 * hour, ms: 3 * hour,
    sourceStart: start - 3 * hour, ids: [1, 3, 4, 6], endId: 5
  }]);
});

test('смена причины разбивает время, параллельные ремонты суммируются, неизвестная причина остаётся', async () => {
  const { repairIntervals, lossGroups, unknownReason } = await modules;
  const rows = [
    row(1, 0, 'РЕМОНТ', 'Износ'), row(2, 1, 'РЕМОНТ', 'Обрыв'),
    row(3, 4, 'ЧИСТКА'), row(4, 1, 'РЕМОНТ', null, 14), row(5, 4, 'В РАБОТЕ', null, 14)
  ];
  const intervals = repairIntervals(rows, start, start + 3 * hour);
  const known = intervals.filter(event => event.line === 6);
  assert.deepEqual(known.map(event => [event.reason, event.episode, event.ms]), [
    ['Износ', 1, hour], ['Обрыв', 1, 2 * hour]
  ]);
  assert.equal(intervals.find(event => event.line === 14).end, start + 3 * hour);
  const groups = lossGroups(intervals);
  assert.equal(groups.reduce((sum, group) => sum + group.ms, 0), 5 * hour);
  assert.equal(groups.at(-1).cumulative, 100);
  assert.equal(groups.find(group => group.reason === unknownReason).ms, 2 * hour);
  assert.deepEqual(groups.map(group => group.ms), [2 * hour, 2 * hour, hour]);
});

test('пустое окно и события на правой границе не создают потерь', async () => {
  const { repairIntervals, lossGroups } = await modules;
  assert.deepEqual(lossGroups([]), []);
  assert.deepEqual(repairIntervals([row(1, 1, 'РЕМОНТ')], start, start + hour), []);
  assert.deepEqual(repairIntervals([row(1, 0, 'РЕМОНТ')], start, start), []);
  assert.deepEqual(repairIntervals([row(1, -1, 'РЕМОНТ'), row(2, 0, 'В РАБОТЕ')], start, start + hour), []);
});

test('Исикава читает прежние заметки и хранит гипотезы в контексте области и периода', async () => {
  const { researchKeys, readResearch } = await modules;
  const storage = new Map();
  storage.getItem = storage.get.bind(storage);
  const range = { from: '2026-11-29', to: '2026-11-30' };
  const keys = researchKeys(6, range, 'Обрыв');
  storage.set(keys.legacy, '{"Оборудование":"Старая заметка"}');
  const legacy = readResearch(storage, keys);
  assert.deepEqual(legacy, { id: null, hypotheses: [], legacy: { 'Оборудование': 'Старая заметка' } });
  assert.notEqual(keys.current, researchKeys(null, range, 'Обрыв').current);
  assert.notEqual(keys.current, researchKeys(6, { ...range, to: '2026-12-01' }, 'Обрыв').current);
  legacy.hypotheses.push({ status: 'Отклонена', owner: 'Мастер', method: 'Осмотр', result: 'Износ не обнаружен' });
  storage.set(keys.current, JSON.stringify(legacy));
  assert.deepEqual(readResearch(storage, keys), legacy);
});
