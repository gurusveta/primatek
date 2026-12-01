const assert = require('node:assert/strict');
const { test } = require('node:test');
const data = import('../docs/production-scoreboard-data.mjs');

const start = '2026-11-30T00:00:00+03:00';
const end = '2026-12-01T00:00:00+03:00';
const noon = '2026-11-30T12:00:00+03:00';
const window = { from: Date.parse(start), to: Date.parse(end) };

function report(overrides = {}) {
  return {
    created_at: noon, event_type: 'PRODUCTION', package_type: 'box', batch_id: 'box',
    unit_from: 1, unit_to: 2, delta_boxes_kg: 40, defect_kg: 0, total_good_kg: 40,
    ...overrides
  };
}

test('отсутствие отчётов отличается от подтверждённого нуля', async () => {
  const { createScoreboard, normalizeReports, percentage } = await data;
  const bareClose = report({ event_type: 'SHIFT_CLOSE', batch_id: null, package_type: null, total_good_kg: 0 });
  const calendar = [{ from: start, to: end, lines: [1] }];
  const missing = createScoreboard(normalizeReports([bareClose]), [], calendar)(window);
  assert.equal(missing.shop, null);
  assert.equal(missing.kg, null);
  assert.equal(missing.hours, 24);
  assert.equal(missing.equipment, null);
  const zero = createScoreboard([], [{ from: start, to: end, kg: 0 }], calendar)(window);
  assert.equal(zero.shop, 0);
  assert.equal(zero.kg, 0);
  assert.equal(zero.equipment, 0);
  assert.equal(zero.quality, 'verified');
  assert.equal(percentage(zero, zero, 'shop'), 0);
  assert.equal(percentage(zero, missing, 'shop'), null);
  const positive = createScoreboard([], [{ from: start, to: end, kg: 24 }], calendar)(window);
  assert.equal(percentage(positive, zero, 'shop'), null);
  assert.equal(percentage(zero, positive, 'shop'), -100);
  assert.equal(percentage(positive, { ...positive, shop: positive.shop / 2 }, 'shop'), 100);
});

test('приросты закрытия, повтор операции и повтор диапазона учитываются один раз', async () => {
  const { normalizeReports, createScoreboard } = await data;
  const entries = normalizeReports([
    report({ operation_id: 'first' }),
    report({ operation_id: 'first', created_at: end, delta_boxes_kg: '40' }),
    report({ event_type: 'SHIFT_CLOSE', created_at: end }),
    report({ event_type: 'SHIFT_CLOSE', delta_boxes_kg: 0, total_good_kg: 0, unit_from: null }),
    report({ event_type: 'PARTY_CLOSE', unit_from: 3, unit_to: 3, delta_boxes_kg: 5, total_good_kg: 5 })
  ]);
  assert.deepEqual(entries.map(row => row.kg), [40, 5]);
  const resultFor = createScoreboard(entries, [], []);
  assert.equal(resultFor(window).shop, 45 / 1000 / 24);
  assert.equal(resultFor(window).equipment, null);
  assert.equal(resultFor({ from: Date.parse(end), to: Date.parse(end) + 3600000 }).shop, null);
});

test('конфликт операции исключает все версии и учитывается в каждом затронутом периоде', async () => {
  const { normalizeReports, createScoreboard } = await data;
  for (const change of [
    { unit_from: 10, unit_to: 11 }, { batch_id: 'other' }, { delta_boxes_kg: 50 },
    { defect_kg: 20 }, { event_type: 'SHIFT_CLOSE' }, { line_number: 5 },
    { shift_key: '2026-11-29|НОЧЬ' }, { delta_comp1_kg: 20 }
  ]) {
    const rows = [
      report({ operation_id: 'same' }),
      report({ operation_id: 'same' }),
      report({ operation_id: 'same', created_at: end, ...change }),
      report({ batch_id: 'independent' })
    ];
    for (const order of [rows, [...rows].reverse()]) {
      const resultFor = createScoreboard(normalizeReports(order), [], []);
      const first = resultFor(window);
      assert.equal(first.operationConflicts, 2);
      assert.equal(first.excluded, 2);
      assert.equal(first.shop, 40 / 1000 / 24);
      const later = resultFor({ from: window.to, to: window.to + 3600000 });
      assert.equal(later.operationConflicts, 1);
      assert.equal(later.shop, null);
    }
  }
});

test('полукомпоненты исключаются, а неоднозначные записи отмечаются', async () => {
  const { normalizeReports, createScoreboard } = await data;
  const mix = { package_type: 'mix', batch_id: 'mix', finished_to: 2, chips_kg: 100 };
  const entries = normalizeReports([
    report({ ...mix, delta_finished_kg: 0, total_good_kg: 100 }),
    report({ ...mix, delta_finished_kg: 40, total_good_kg: 140 }),
    report({ package_type: 'chip', batch_id: null }),
    report({ package_type: 'bag', batch_id: null }),
    report({ ...mix, delta_finished_kg: 20, finished_to: 3, defect_kg: 20, total_good_kg: 100 }),
    report({ unit_from: null }),
    report(),
    report({ unit_from: 2, unit_to: 3 })
  ]);
  const result = createScoreboard(entries, [], [])(window);
  assert.equal(result.excluded, 5);
  assert.equal(result.shop, 40 / 1000 / 24);
  assert.equal(result.quality, 'recorded');
});

test('календарь учитывает ввод линии, пересечение границ и пропуски', async () => {
  const { createScoreboard } = await data;
  const output = [{ from: start, to: end, kg: 3600 }];
  const calendar = [
    { from: '2026-11-29T12:00:00+03:00', to: noon, lines: [1] },
    { from: noon, to: end, lines: [1, 5] }
  ];
  const score = createScoreboard([], output, calendar)(window);
  assert.equal(score.shop, 0.15);
  assert.equal(score.machineHours, 36);
  assert.equal(score.equipment, 100);
  assert.equal(createScoreboard([], output, calendar.slice(1))(window).equipment, null);
  assert.equal(createScoreboard([], output, [{ from: start, to: end, lines: [] }])(window).equipment, null);
  assert.equal(createScoreboard([], output, [...calendar, calendar[0]])(window).machineHours, null);
});

test('незавершённый период сравнивается по одинаковой длительности в Москве', async () => {
  const { periodWindows, createScoreboard } = await data;
  const day = periodWindows('day', Date.parse('2026-11-29T23:15:00Z'));
  assert.equal(day.current.from, Date.parse(start));
  assert.equal(day.comparison[1].to, Date.parse('2026-11-29T02:15:00+03:00'));
  const hour = 3600000;
  const result = createScoreboard([{ at: day.current.from, kg: 450 }], [], [])(day.current);
  assert.equal(result.shop, 0.2);
  assert.equal(day.current.to - day.current.from, 2.25 * hour);
  const week = periodWindows('week', day.current.to);
  assert.equal(week.current.from, Date.parse(start));
  const month = periodWindows('month', Date.parse('2026-03-30T12:00:00+03:00'));
  assert.equal(month.current.to - month.current.from, 29.5 * 24 * hour);
  assert.equal(month.comparison[0].to - month.comparison[0].from, 28 * 24 * hour);
  assert.equal(month.comparison[1].to - month.comparison[1].from, 28 * 24 * hour);
  const partial = { from: Date.parse(start), to: Date.parse(noon) };
  assert.equal(createScoreboard([], [{ from: start, to: end, kg: 10 }], [])(partial).shop, null);
});

test('журнал читается до верхней границы с пагинацией даже при серверном лимите', async () => {
  const { fetchReports } = await data;
  const rows = [1, 4, 9].map(id => ({ id }));
  const client = {
    from: table => {
      assert.equal(table, 'shift_reports');
      let ascending, ids, cursor = 0, max = Infinity;
      return {
        select() { return this; },
        in(key, values) { if (key === 'id') ids = values; return this; },
        abortSignal() { return this; }, limit() { return this; },
        order(_, options) { ascending = options.ascending; return this; },
        lte(_, id) { max = id; return this; },
        gt(_, id) { cursor = id; return this; },
        then(done) {
          if (ids) return Promise.resolve({ data: rows.filter(r => ids.includes(r.id)) }).then(done);
          const visible = rows.filter(r => r.id > cursor && r.id <= max);
          return Promise.resolve({ data: ascending ? visible.slice(0, 1) : visible.slice(-1) }).then(done);
        }
      };
    }
  };
  assert.deepEqual(await fetchReports(client), { rows, lastId: 9, changedRows: [] });
  assert.deepEqual(await fetchReports(client, { after: 4, changedIds: [1, 2] }),
    { rows: [rows[2]], lastId: 9, changedRows: [rows[0]] });
  assert.deepEqual(await fetchReports(client, { after: 9 }),
    { rows: [], lastId: 9, changedRows: [] });
});

test('смена по Москве начинается в 08:00 или 20:00 и сравнивается по прошедшим часам', async () => {
  const { periodWindows } = await data;
  for (const [now, start, previousEnd] of [
    ['2026-12-01T04:30:00+03:00', '2026-11-30T20:00:00+03:00', '2026-11-30T16:30:00+03:00'],
    ['2026-12-01T08:00:00+03:00', '2026-12-01T08:00:00+03:00', '2026-11-30T20:00:00+03:00'],
    ['2026-12-01T20:00:00+03:00', '2026-12-01T20:00:00+03:00', '2026-12-01T08:00:00+03:00']
  ]) {
    const { current, comparison, history } = periodWindows('shift', Date.parse(now));
    assert.deepEqual(current, { from: Date.parse(start), to: Date.parse(now) });
    assert.equal(comparison[1].to, Date.parse(previousEnd));
    assert.equal(history.at(-2).to - history.at(-2).from, 12 * 3600000);
  }
});
