const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { chromium, webkit } = require('playwright-core');

const sdkURL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const cssURL = 'https://cdn.tailwindcss.com';
const stateKey = 'primatek_local_v2';
const mockSDK = `
  async function request(method, table, args, signal) {
    const response = await fetch('/test-api', {
      method: 'POST', body: JSON.stringify({ method, table, args }), signal
    });
    return response.json();
  }
  class Query {
    constructor(table) { this.table = table; this.filters = {}; }
    select(columns) { this.lossTimeline = columns?.startsWith('id,line_number,created_at,event_type'); this.publicEvents = this.table === 'production_events' && columns !== '*'; this.scoreboard = this.table === 'shift_reports' && (columns === 'id' || columns?.startsWith('id,created_at,operation_id')); return this; }
    eq(key, value) { this.filters[key] = value; return this; }
    is(key, value) { return this.eq(key, value); }
    or(expression) { this.alternatives = expression; return this; }
    not(key, operator, value) { return this.neq(key, value); }
    neq(key, value) { (this.excluded ||= []).push([key, value]); return this; }
    in(key, values) { this.filters[key] = values; return this; }
    gte(key, value) { (this.bounds ||= []).push([key, 'gte', value]); return this; }
    lte(key, value) { (this.bounds ||= []).push([key, 'lte', value]); return this; }
    gt(key, value) { (this.bounds ||= []).push([key, 'gt', value]); return this; }
    lt(key, value) { (this.bounds ||= []).push([key, 'lt', value]); return this; }
    order(key, options) { if (this.scoreboard || this.lossTimeline) this.sort = options?.ascending === false ? -1 : 1; return this; }
    abortSignal(signal) { this.signal = signal; return this; }
    limit(size) { if (this.scoreboard || this.lossTimeline) this.size = size; return this; }
    range(start, end) { this.window = [start, end + 1]; return this; }
    single() { this.one = true; return this; }
    maybeSingle() { return this.single(); }
    insert(rows) { this.rows = rows; return this; }
    update(row) { this.updateRow = row; return this; }
    then(resolve, reject) {
      return request(this.rows ? 'insert' : this.updateRow ? 'update' : 'select',
        this.table, { filters: this.filters, rows: this.rows, update: this.updateRow, one: this.one, bounds: this.bounds, excluded: this.excluded, alternatives: this.alternatives, window: this.window, sort: this.sort, size: this.size, scoreboard: this.scoreboard, publicEvents: this.publicEvents }, this.signal).then(resolve, reject);
    }
  }
  window.supabase = { createClient: (_, __, options) => {
    const key = options?.auth?.storageKey;
    let callback;
    const session = () => key && localStorage.getItem(key) ? {user: {id: localStorage.getItem(key)}} : null;
    return {
    auth: {
      onAuthStateChange(fn) {
        callback = fn;
        queueMicrotask(() => fn('INITIAL_SESSION', session()));
      },
      async signInWithPassword({email}) {
        localStorage.setItem(key, email);
        callback('SIGNED_IN', session());
        return {};
      },
      async signOut() {
        localStorage.removeItem(key);
        callback('SIGNED_OUT', null);
        return {};
      }
    },
    from: table => new Query(table),
    rpc: (name, args) => {
      const result = request('rpc', name, args);
      result.abortSignal = () => result;
      return result;
    },
    channel() {
      return {
        on(_, filter, callback) {
          if (filter.table === 'shift_reports') window.emitReportChange = callback;
          return this;
        },
        subscribe(callback) {
          if (callback) window.emitRealtimeStatus = callback;
          return this;
        }
      };
    }
    };
  } };
`;

let browser;
let server;
let url;
let database;

function fixture(pack = 'box') {
  return {
    batch: {
      id: 1, line_number: 6, status: 'open', batch_number: 'TEST', package_type: pack,
      opened_at: '2026-11-27T12:00:00Z', active_component: 'comp1',
      last_unit: pack === 'box' ? 359 : 0, last_comp1: pack === 'mix' ? 3 : 0,
      last_comp2: pack === 'mix' ? 5 : 0, last_finished: pack === 'mix' ? 2 : 0
    },
    events: [], eventHistory: [], journalRoles: {}, reports: [], dustBags: new Map(), requests: [], applied: new Set(), loseResponse: false
  };
}

function handleRequest({ method, table, args }) {
  database.requests.push({ method, table, args });
  if (table === 'production_event_members') {
    const role = database.journalRoles[args.filters.user_id];
    return { data: role ? { role } : null };
  }
  if (table === 'production_event_history') {
    return { data: database.eventHistory.filter(version => version.event_id === args.filters.event_id)
      .sort((a, b) => b.revision - a.revision) };
  }
  if (table === 'production_events') {
    if (database.failEventRead && method === 'select') return { error: { message: 'offline' } };
    if (database.failEventWrite && method !== 'select') return { error: { message: 'offline' } };
    if (method === 'select') return { data: database.events.filter(row => !args.publicEvents || !row.archived).sort((a, b) => b.event_date.localeCompare(a.event_date)) };
    const now = '2026-11-30T09:00:00Z';
    const old = database.events.find(row => row.id === args.filters.id && row.revision === args.filters.revision);
    if (method === 'update' && !old) return { data: null };
    const row = { archived: false, created_at: now, created_by_name: 'Тестовый редактор',
      updated_at: now, updated_by_name: 'Тестовый редактор', ...old,
      ...(method === 'insert' ? args.rows : args.update), revision: (old?.revision ?? 0) + 1 };
    database.events = [row, ...database.events.filter(event => event.id !== row.id)];
    database.eventHistory.push({ event_id: row.id, revision: row.revision,
      action: !old ? 'create' : row.archived ? 'archive' : 'edit', changed_by_name: 'Тестовый редактор',
      changed_at: now, snapshot: row });
    return { data: row };
  }
  if (method === 'insert') {
    if (table === 'batches') {
      database.batch = { id: randomUUID(), opened_at: '2026-11-27T16:00:00Z', ...args.rows[0] };
      return { data: [database.batch] };
    }
    if (args.rows.some(row => row.operation_id &&
        database.reports.some(report => report.operation_id === row.operation_id))) {
      return { error: { code: '23505' } };
    }
    const rows = args.rows.map(row => ({
      id: database.reports.length + 1, created_at: '2026-11-27T16:32:00Z', ...row
    }));
    database.reports.unshift(...rows);
    return { data: args.one ? rows[0] : rows };
  }
  if (method === 'update') {
    if (table === 'shift_reports') {
      const row = database.reports.find(row => Object.entries(args.filters)
        .every(([key, value]) => row[key] === value));
      if (row) Object.assign(row, args.update);
      return { data: row || null };
    }
    Object.assign(database.batch, args.update);
    return {};
  }
  if (method === 'rpc' && table === 'save_operator_dust_bag') {
    const row = args.p_bag;
    const old = database.dustBags.get(row.id);
    if (!old || row.revision > old.revision || (row.revision === old.revision && row.mutation_id > old.mutation_id)) {
      database.dustBags.set(row.id, row);
    }
    if (database.loseDustResponse) {
      database.loseDustResponse = false;
      return { error: { message: 'simulated lost dust response' } };
    }
    return { data: database.dustBags.get(row.id) };
  }
  if (method === 'rpc') {
    const { p_operation_id: id, p_report: report, p_update: update } = args;
    if (!database.applied.has(id)) {
      database.applied.add(id);
      if (report.event_type === 'SHIFT_CLOSE') {
        report.dust_bags_kg = [...database.dustBags.values()]
          .filter(bag => bag.operator_session_id === report.operator_session_id)
          .reduce((sum, bag) => sum + bag.weight_grams, 0) / 1000;
      }
      report.created_at = new Date().toISOString();
      database.reports.unshift(report);
      if (update) Object.assign([database.batch, ...(database.additionalBatches || [])]
        .find(batch => batch.id === report.batch_id) || database.batch, update);
      if (database.loseResponse) {
        database.loseResponse = false;
        return { error: { message: 'simulated lost response' } };
      }
    }
    return {};
  }
  if (table === 'batches' && database.failBatchRead) return { error: { message: 'connection unavailable' } };
  if (args.scoreboard && database.failScoreboardRead) return { error: { message: 'connection unavailable' } };
  const bags = [...database.dustBags.values()];
  const dustTotals = new Map();
  for (const bag of bags) {
    const key = bag.operator_session_id;
    const total = dustTotals.get(key) || { ...bag, dust_kg: 0 };
    total.dust_kg += bag.weight_grams / 1000;
    dustTotals.set(key, total);
  }
  const rows = {
    operator_dust_bags: bags, operator_dust_shift_totals: [...dustTotals.values()],
    operator_dust_batch_totals: [], line_pace_measurements: [], supervisor_shift_reports: [],
    batches: [database.batch, ...(database.additionalBatches || [])], shift_reports: database.reports,
    shift_plans: database.plans || []
  }[table];
  const matchesAlternative = row => !args.alternatives || Array.from(args.alternatives.matchAll(/and\(([^)]+)\)/g)).some(([, group]) =>
    group.split(',').every(condition => {
      const [, column, operator, value] = /^(\w+)\.(\w+)\.(.*)$/.exec(condition);
      if (operator === 'is') return row[column] == null && value === 'null';
      if (operator === 'gte') return row[column] >= value;
      if (operator === 'lte') return row[column] <= value;
      return row[column] < value;
    }));
  let selected = rows.filter(row => Object.entries(args.filters)
    .every(([key, value]) => Array.isArray(value) ? value.includes(row[key]) : row[key] === value) &&
    matchesAlternative(row) &&
    (args.excluded || []).every(([key, value]) => (row[key] ?? null) !== value) &&
    (args.bounds || []).every(([key, op, value]) => {
      if (op === 'gte') return row[key] >= value;
      if (op === 'gt') return row[key] > value;
      if (op === 'lt') return row[key] < value;
      return row[key] <= value;
    }));
  if (args.sort) selected.sort((a, b) => args.sort * (a.id - b.id));
  if (args.size) selected = selected.slice(0, args.size);
  if (args.window) selected = selected.slice(...args.window);
  return { data: args.one ? selected[0] || null : selected };
}

before(async () => {
  server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname === '/test-api') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const call = JSON.parse(body);
      if (database.loseHandoverResponse && call.table === 'shift_reports' &&
          call.method === 'insert' && call.args.rows[0].operation_id) {
        const loss = database.loseHandoverResponse;
        if (loss.commit && !loss.committed) {
          handleRequest(call);
          loss.committed = true;
        }
        // Cut the body after the headers so the browser cannot transparently replay the POST.
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"data":');
        setTimeout(() => response.destroy(), 30);
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(handleRequest(call)));
    } else if (pathname === '/mock-sdk.js' || pathname === '/mock-css.js') {
      response.setHeader('content-type', 'text/javascript');
      response.end(pathname === '/mock-sdk.js' ? mockSDK : '');
    } else if (/^\/assets\/mascot-[a-z-]+\.png$/.test(pathname)) {
      response.setHeader('content-type', 'image/png');
      response.end(readFileSync('.' + pathname));
    } else if (/^\/docs\/production-scoreboard(?:-data|-config|-chart)?\.mjs$/.test(pathname) ||
        ['/docs/production-scoreboard.css', '/docs/production-events.mjs',
          '/docs/production-losses.mjs', '/docs/production-improvement.css'].includes(pathname)) {
      response.setHeader('content-type', pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
      response.end(readFileSync('.' + pathname));
    } else if (['/', '/index.html', '/sw.js', '/docs/', '/docs/index.html', '/docs/sw.js', '/docs/shift-period.js', '/docs/dust.js', '/docs/dashboard-workspace.js', '/docs/dashboard.html', '/dashboard.html'].includes(pathname)) {
      const file = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
      response.setHeader('content-type', file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript');
      const origin = 'http://' + request.headers.host;
      if (pathname === '/docs/' && database?.holdNavigation) await database.holdNavigation;
      const version = file === '/docs/index.html' && database?.previousOperatorFile
        ? database.previousOperatorFile : '.' + file;
      response.end(readFileSync(version, 'utf8')
        .replaceAll(sdkURL, origin + '/mock-sdk.js')
        .replace('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js', origin + '/mock-css.js')
        .replaceAll(cssURL + '/', origin + '/mock-css.js')
        .replaceAll(cssURL, origin + '/mock-css.js')
        .replaceAll('https://raw.githubusercontent.com/gurusveta/primatek/main/assets/', '/assets/'));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
  browser = process.env.PRIMATEK_TEST_WEBKIT ? await webkit.launch({ executablePath: webkit.executablePath() }) : await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox']
  });
});

after(async () => {
  await browser?.close();
  server?.close();
});

async function openApp(t, time, { legacy, path = '/docs/', pack = 'box', previousOperatorFile, mobile = false, timezoneId = 'Europe/Moscow' } = {}) {
  database = fixture(pack);
  database.previousOperatorFile = previousOperatorFile;
  const context = await browser.newContext({
    timezoneId,
    ...(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {})
  });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(({ legacy, stateKey }) => {
    localStorage.setItem('primatek_pin_verified_v1', '1');
    if (legacy && !localStorage.getItem(stateKey)) localStorage.setItem(stateKey, JSON.stringify(legacy));
  }, { legacy, stateKey });
  await page.clock.install({ time: new Date(time) });
  await page.goto(url + path);
  if (previousOperatorFile) {
    await page.waitForFunction(() => document.getElementById('workArea').classList.contains('hidden') === false);
  } else {
    await page.waitForFunction(() => typeof batchVerified !== 'undefined' && batchVerified && !refreshingWork);
  }
  return { page, context };
}

async function accept(page, key) {
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  await page.selectOption('#handoverShift', key);
  await page.evaluate(() => selectHandoverStatus('В РАБОТЕ', document.querySelector('.hand-btn')));
  await page.locator('#operatorName').fill('Тест Оператор');
  await page.waitForFunction(() => !document.getElementById('btnAcceptHandover').disabled);
  await page.evaluate(() => acceptHandover());
  assert.equal((await localState(page)).shiftAccepted, true);
}

function localState(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('primatek_line_shift_v1:' + local.line)) || local);
}

test('early night handover survives offline cold reload at 23:41 and keeps box, dust and defects', async t => {
  const { page, context } = await openApp(t, '2026-11-27T19:30:00+03:00');
  const key = '2026-11-27|НОЧЬ';
  await page.evaluate(() => setPrimatekLanguage('uz'));
  await page.waitForFunction(() => document.getElementById('handoverShift').options[1].textContent.startsWith('TUN'));
  await page.evaluate(() => setPrimatekLanguage('tg'));
  await page.waitForFunction(() => document.getElementById('handoverShift').options[1].textContent.startsWith('ШАБ'));
  await page.evaluate(() => setPrimatekLanguage('ru'));
  await accept(page, key);
  await page.locator('#boxUnitInput').fill('362');
  await page.evaluate(() => {
    document.getElementById('dustInput').value = '3.5';
    addDust();
    document.getElementById('defStart').value = '361';
    document.getElementById('defEnd').value = '361';
    addDefect();
  });
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    }
  });

  await page.clock.setSystemTime(new Date('2026-11-27T23:41:00+03:00'));
  await context.setOffline(true);
  await page.reload({ waitUntil: 'load' });
  assert.equal(await page.locator('#boxUnitInput').inputValue(), '362');
  assert.equal(await page.locator('#badgeDust').innerText(), '3,5 кг');
  assert.equal(await page.locator('#badgeDefect').innerText(), '20 кг');
  assert.equal((await localState(page)).shiftKey, key);
  assert.equal(await page.locator('#handoverSection').evaluate(node => node.classList.contains('hidden')), true);
  await page.evaluate(() => sendCheckpoint());
  assert.equal(database.reports.length, 1);

  await context.setOffline(false);
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  await page.evaluate(() => sendCheckpoint());
  assert.equal(database.reports[0].shift_key, key);
  assert.equal(database.reports[0].delta_boxes_kg, 60);
  assert.equal(database.reports[0].total_good_kg, 40);
  assert.equal(database.reports[0].dust_kg, 0);
  assert.equal(await page.locator('#badgeDust').innerText(), '3,5 кг');
  assert.equal([...database.dustBags.values()][0].weight_grams, 3500);
  assert.equal(database.batch.last_unit, 362);
  const state = await localState(page);
  assert.deepEqual(state.dust, []);
  assert.deepEqual(state.defects, []);
  assert.deepEqual(state.unitDrafts, {});
});

test('early day handover retains three separate mix drafts across 08:00', async t => {
  const { page, context } = await openApp(t, '2026-11-28T07:45:00+03:00', { pack: 'mix', path: '/' });
  const key = '2026-11-28|ДЕНЬ';
  await accept(page, key);
  await context.setOffline(true);
  await page.locator('#mixUnitInput').fill('5');
  await page.evaluate(() => setComponent('comp2'));
  await page.locator('#mixUnitInput').fill('8');
  await page.evaluate(() => setComponent('finished'));
  await page.locator('#mixUnitInput').fill('6');
  await page.clock.setSystemTime(new Date('2026-11-28T08:10:00+03:00'));
  await context.setOffline(false);
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  await page.reload();
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  assert.equal(await page.locator('#mixUnitInput').inputValue(), '6');
  assert.equal(await page.evaluate(() => myKgForDisplay()), 180);

  await page.evaluate(() => openClosePartyModal());
  assert.equal(await page.locator('#closeComp1').inputValue(), '5');
  assert.equal(await page.locator('#closeComp2').inputValue(), '8');
  await page.locator('#closeFinished').fill('7');
  await page.reload();
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  await page.evaluate(() => openClosePartyModal());
  assert.equal(await page.locator('#closeFinished').inputValue(), '7');
  await page.evaluate(() => closeBatch());
  assert.equal(database.reports[0].event_type, 'PARTY_CLOSE');
  assert.equal(database.reports[0].delta_comp1_kg, 40);
  assert.equal(database.reports[0].delta_comp2_kg, 60);
  assert.equal(database.reports[0].delta_finished_kg, 100);
  assert.equal(database.batch.status, 'closed');
  assert.equal((await localState(page)).shiftAccepted, true);
});

test('legacy session keeps its original key across the boundary and SHIFT_CLOSE leaves the party open', async t => {
  const legacy = {
    line: 6, operator: 'ТЕСТ', shiftAccepted: true, shiftKey: '2026-11-27|ДЕНЬ',
    lineStatus: 'В РАБОТЕ', defects: [{ from: 360, to: 360, count: 1, kg: 20 }], dust: [2]
  };
  const { page } = await openApp(t, '2026-11-27T23:41:00+03:00', { legacy });
  assert.equal((await localState(page)).shiftAccepted, true);
  assert.equal(await page.locator('#badgeDust').innerText(), '2,0 кг');
  await page.locator('#boxUnitInput').fill('361');

  database.loseResponse = true;
  await page.evaluate(() => submitFinalShift());
  const awaiting = await localState(page);
  assert.equal(awaiting.shiftAccepted, true);
  assert.equal(awaiting.pendingProduction.report.shift_key, legacy.shiftKey);
  assert.deepEqual(awaiting.dust, []);
  assert.equal([...database.dustBags.values()][0].weight_grams, 2000);
  assert.equal(database.reports[0].dust_bags_kg, 2);

  await page.reload();
  await page.waitForFunction(() => !JSON.parse(localStorage.getItem('primatek_line_shift_v1:' + local.line)).shiftAccepted);
  assert.equal(database.reports.length, 1);
  assert.equal(database.reports[0].event_type, 'SHIFT_CLOSE');
  assert.equal(database.reports[0].shift_key, legacy.shiftKey);
  assert.equal(database.batch.status, 'open');
  assert.equal(database.batch.last_unit, 361);
  const ids = database.requests.filter(request => request.table === 'record_operator_production').map(request => request.args.p_operation_id);
  assert.deepEqual(ids, [awaiting.pendingProduction.id, awaiting.pendingProduction.id]);
});

test('when another device replaces the party, the previous draft is kept apart from its successor', async t => {
  const { page } = await openApp(t, '2026-11-27T19:30:00+03:00');
  await accept(page, '2026-11-27|НОЧЬ');
  await page.locator('#boxUnitInput').fill('362');
  await page.evaluate(() => {
    document.getElementById('dustInput').value = '3';
    addDust();
  });
  database.batch = { ...database.batch, id: 2, batch_number: 'NEW', last_unit: 1 };
  await page.evaluate(() => refreshWorkSession());
  const state = await localState(page);
  assert.equal(state.detachedDrafts[0].numbers.unit, 362);
  assert.equal(await page.locator('#badgeDust').innerText(), '3,0 кг');
  assert.equal(await page.locator('#boxUnitInput').inputValue(), '1');
  await page.locator('#boxUnitInput').fill('2');
  await page.evaluate(() => sendCheckpoint());
  assert.equal(database.reports[0].batch_id, 2);
  assert.equal(database.reports[0].delta_boxes_kg, 20);
  assert.equal(database.reports[0].dust_kg, 0);
});


test('a failed party read while the browser is online keeps the cached party and its draft', async t => {
  const { page } = await openApp(t, '2026-11-27T19:30:00+03:00');
  await accept(page, '2026-11-27|НОЧЬ');
  await page.locator('#boxUnitInput').fill('361');
  database.failBatchRead = true;
  await page.reload();
  await page.waitForFunction(() => typeof refreshingWork !== 'undefined' && !refreshingWork && !batchVerified);
  assert.equal(await page.locator('#boxUnitInput').inputValue(), '361');
  assert.equal((await localState(page)).shiftAccepted, true);
  await page.evaluate(() => sendCheckpoint());
  assert.equal(database.reports.length, 1);
  database.failBatchRead = false;
  await page.evaluate(() => refreshWorkSession());
  await page.evaluate(() => sendCheckpoint());
  assert.equal(database.reports[0].unit_to, 361);
});

for (const [time, oldKey, nextKey] of [
  ['2026-11-26T19:50:00+03:00', '2026-11-26|ДЕНЬ', '2026-11-26|НОЧЬ'],
  ['2026-11-27T07:50:00+03:00', '2026-11-26|НОЧЬ', '2026-11-27|ДЕНЬ']
]) {
  test('early handover uses the selected period for plan and fact: ' + nextKey, async t => {
    const { page } = await openApp(t, time);
    assert.equal(await page.locator('#handoverShift').inputValue(), nextKey);
    const work = { line_number: 6, event_type: 'PRODUCTION', batch_id: 1, operator_name: 'ДРУГОЙ ОПЕРАТОР' };
    database.reports = [
      { ...work, shift_key: oldKey, total_good_kg: 160 },
      { ...work, shift_key: oldKey, total_good_kg: 20 },
      { ...work, shift_key: nextKey, total_good_kg: 40 }
    ];
    const [plan_date, shift] = nextKey.split('|');
    database.plans = [{ plan_date, shift, line_number: 6, plan_kg: 200 }];
    await accept(page, nextKey);
    await page.waitForFunction(() => document.getElementById('linePlanPercent').innerText === '20%');
    assert.equal(await page.locator('#linePlanFact').innerText(), '40 кг');
    assert.equal(await page.locator('#statDonePlan').innerText(), '0 кг');
    await page.reload();
    await page.waitForFunction(() => document.getElementById('linePlanFact').innerText === '40 кг');
    assert.equal(await page.locator('#statDonePlan').innerText(), '0 кг');
  });
}

test('day line fact retains genuine 180 kg while the new operator starts at zero', async t => {
  const { page } = await openApp(t, '2026-11-26T19:50:00+03:00');
  const shift_key = '2026-11-26|ДЕНЬ';
  database.reports = [
    { line_number: 6, event_type: 'PARTY_CLOSE', shift_key, total_good_kg: 160 },
    { line_number: 6, event_type: 'PRODUCTION', shift_key, total_good_kg: 20 }
  ];
  await accept(page, shift_key);
  await page.waitForFunction(() => document.getElementById('linePlanFact').innerText === '180 кг');
  assert.equal(await page.locator('#statDonePlan').innerText(), '0 кг');
  assert.equal(await page.locator('#linePlanPercent').innerText(), '—');
});

test('operator sees shift totals and counters, dashboard sees contributors to the current party', async t => {
  const { page } = await openApp(t, '2026-11-27T19:30:00+03:00', { pack: 'mix' });
  await accept(page, '2026-11-27|НОЧЬ');
  await page.locator('#mixUnitInput').fill('5');
  await page.evaluate(() => { openClosePartyModal(); });
  await page.evaluate(() => closeBatch());
  assert.equal(await page.locator('#statDonePlan').innerText(), '40 кг');

  await page.evaluate(() => {
    openNewBatchModal();
    setNewBatchPack('mix', document.querySelector('.new-pack-btn'));
    document.getElementById('newBatchNum').value = 'SECOND';
    document.getElementById('newProductCode').value = 'TEST';
    document.getElementById('newRal').value = '9005';
  });
  await page.evaluate(() => confirmOpenBatch());
  assert.equal(await page.locator('#statDonePlan').innerText(), '40 кг');
  assert.doesNotMatch(await page.locator('#mixTotals').innerText(), /кг|вы:|%/);

  await page.locator('#mixUnitInput').fill('2');
  await page.evaluate(() => sendCheckpoint());
  const session = (await localState(page)).sessionId;
  const batch = database.batch;
  database.reports.unshift({
    line_number: 6, event_type: 'PRODUCTION', operator_name: 'ДРУГОЙ ОПЕРАТОР', shift_key: '2026-11-27|НОЧЬ',
    operator_session_id: session + '-other', batch_id: batch.id, total_good_kg: 60, delta_comp1_kg: 60
  });
  batch.last_comp1 = 5;
  await page.reload();
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  assert.equal(await page.locator('#statDonePlan').innerText(), '80 кг');
  const counters = await page.locator('#mixTotals').innerText();
  assert.match(counters, /№5/);
  assert.doesNotMatch(counters, /кг|вы:|%/);
  assert.equal(await page.locator('#statMoney').innerText(), '40 ₽');
  assert.equal(await page.locator('#linePlanFact').innerText(), '140 кг');
  await page.goto(url + '/docs/dashboard.html');
  const line = page.locator('[data-line="6"]');
  await line.getByText('Подробности партии').click();
  await line.getByRole('button', { name: 'Вклад операторов' }).click();
  const list = page.locator('#batchContributionList');
  await list.getByText('ТЕСТ ОПЕРАТОР · годное: 40 кг · 1 п/ф: 40 кг', { exact: false }).waitFor();
  assert.match(await list.innerText(), /ДРУГОЙ ОПЕРАТОР · годное: 60 кг/);
  assert.doesNotMatch(await list.innerText(), /80 кг/);
});

test('updating in the existing mobile browser profile preserves an accepted shift, PIN, language and adjustments', async t => {
  const legacy = {
    line: 6, operator: 'ТЕСТ', shiftAccepted: true, shiftKey: '2026-11-26|ДЕНЬ',
    lineStatus: 'В РАБОТЕ', defects: [{ from: 360, to: 360, count: 1, kg: 20 }], dust: [2]
  };
  const previousOperatorFile = process.env.PRIMATEK_UPGRADE_FROM;
  const { page } = await openApp(t, '2026-11-26T19:55:00+03:00', { legacy, previousOperatorFile, mobile: true });
  await page.evaluate(() => {
    localStorage.setItem('primatek_language_v1', 'uz');
    localStorage.setItem('primatek_pin_verified_v1', '1');
  });
  await page.locator('#boxUnitInput').fill('362');
  assert.equal(await page.locator('#boxUnitInput').inputValue(), '362');

  const persistedNumber = await page.evaluate(() => local.unitDrafts?.[batch.id]?.unit || batch.last_unit);
  database.previousOperatorFile = undefined;
  await page.clock.setSystemTime(new Date('2026-11-26T20:04:00+03:00'));
  await page.reload();
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  assert.equal((await localState(page)).shiftKey, '2026-11-26|ДЕНЬ');
  assert.equal(await page.locator('#operatorName').inputValue(), 'ТЕСТ');
  assert.equal(await page.locator('#pinGate').evaluate(node => node.classList.contains('hidden')), true);
  assert.equal(await page.locator('#languageSelect').inputValue(), 'uz');
  assert.equal(await page.locator('#badgeDust').innerText(), '2.0 kg');
  assert.equal(await page.locator('#badgeDefect').innerText(), '20 кг');
  assert.equal(await page.locator('#boxUnitInput').inputValue(), String(persistedNumber));
});

test('repair reasons stay distinct in RU, UZ, TJ, on dashboard and in export without altering the historical reason', async t => {
  const { page } = await openApp(t, '2026-11-27T19:30:00+03:00');
  const planned = 'Плановая замена сита';
  const rupture = 'Разрыв сита';
  const historical = 'Замена сита';
  database.reports = [{
    id: 1, line_number: 6, event_type: 'STATUS_CHANGE', line_status: 'РЕМОНТ',
    repair_reason: historical, created_at: '2026-11-27T16:15:00Z'
  }];
  for (const [lang, labels] of [
    ['ru', [planned, rupture]],
    ['uz', ['Elakni rejali almashtirish', 'Elakning yirtilishi']],
    ['tg', ['Ивазкунии нақшавии элак', 'Канда шудани элак']]
  ]) {
    await page.evaluate(lang => setPrimatekLanguage(lang), lang);
    for (const id of ['handoverRepairReason', 'repairReasonSelect']) {
      const options = await page.locator('#' + id + ' option').evaluateAll(rows =>
        rows.slice(1, 3).map(option => [option.value, option.textContent]));
      assert.deepEqual(options, [[planned, labels[0]], [rupture, labels[1]]]);
    }
  }

  await page.locator('#operatorName').fill('Тест Оператор');
  await page.selectOption('#handoverShift', '2026-11-27|НОЧЬ');
  await page.evaluate(() => selectHandoverStatus('РЕМОНТ', document.querySelector('.hand-btn.st-repair')));
  await page.selectOption('#handoverRepairReason', planned);
  await page.evaluate(() => acceptHandover());
  assert.equal(database.reports[0].repair_reason, planned);
  assert.equal(database.reports[1].repair_reason, historical);

  await page.selectOption('#repairReasonSelect', rupture);
  await page.waitForFunction(reason => local.repairReason === reason, rupture);
  assert.deepEqual(database.reports.map(row => row.repair_reason), [rupture, planned, historical]);

  await page.goto(url + '/docs/dashboard.html');
  await page.getByText(rupture, { exact: true }).waitFor();
  await page.goto(url + '/dashboard.html');
  await page.waitForFunction(() => rawReports.some(row => row.repair_reason === 'Разрыв сита'));
  const exported = await page.evaluate(() => {
    let rows;
    window.XLSX = {
      utils: { json_to_sheet(data) { rows = data; }, book_new() {}, book_append_sheet() {} },
      writeFile() {}
    };
    exportToExcel();
    return rows.map(row => row['Причина ремонта']);
  });
  assert.deepEqual(exported, [rupture, planned, historical]);
});

test('dust bags survive lock/resume, offline restart, checkpoint, party changes and handover', async t => {
  const { page, context } = await openApp(t, '2026-11-29T17:00:00+03:00', { mobile: true });
  const key = '2026-11-29|ДЕНЬ';
  await accept(page, key);
  const session = (await localState(page)).sessionId;
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));

  await page.evaluate(() => openModal('modalDust'));
  await page.locator('#dustInput').fill('18,125');
  await page.getByRole('button', { name: 'Добавить мешок' }).click();
  await page.waitForFunction(() => !shiftDustBags().some(row => row.pending));

  await context.setOffline(true);
  await page.locator('#dustInput').fill('12.75');
  await page.getByRole('button', { name: 'Добавить мешок' }).click();
  await page.getByRole('button', { name: 'Исправить' }).first().click();
  await page.locator('#dustList form input').fill('18,25');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  assert.equal(await page.locator('#dustCount').textContent(), '2');
  assert.equal(await page.locator('#dustTotal').textContent(), '31,0 кг');

  await page.close();
  const resumed = await context.newPage();
  await resumed.clock.install({ time: new Date('2026-11-29T17:20:00+03:00') });
  await resumed.goto(url + '/docs/');
  assert.equal(await resumed.locator('#badgeDust').innerText(), '31,0 кг');
  assert.equal(await resumed.locator('#dustCount').textContent(), '2');
  assert.equal(await resumed.locator('#dustList > div').count(), 2);
  database.loseDustResponse = true;
  await context.setOffline(false);
  // Exercise the resume hook used after mobile backgrounding.
  await resumed.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await resumed.evaluate(() => syncDust());
  await resumed.evaluate(() => syncDust());
  await resumed.waitForFunction(() => !shiftDustBags().some(row => row.pending));
  assert.equal(database.dustBags.size, 2);
  assert.deepEqual([...database.dustBags.values()].map(row => row.weight_grams).sort(), [12750, 18250]);
  assert.ok([...database.dustBags.values()].every(row => row.operator_session_id === session && row.shift_key === key));

  await resumed.waitForFunction(() => batchVerified && !refreshingWork);
  await resumed.locator('#boxUnitInput').fill('360');
  await resumed.evaluate(() => sendCheckpoint());
  await resumed.evaluate(() => setLineStatus('ЧИСТКА'));
  await resumed.evaluate(() => openClosePartyModal());
  await resumed.evaluate(() => closeBatch());
  await resumed.evaluate(() => {
    openNewBatchModal();
    document.getElementById('newBatchNum').value = 'SECOND';
    document.getElementById('newProductCode').value = 'TEST';
    document.getElementById('newRal').value = '9005';
  });
  await resumed.evaluate(() => confirmOpenBatch());
  assert.equal(await resumed.locator('#badgeDust').innerText(), '31,0 кг');

  await resumed.evaluate(() => openSummary());
  assert.equal(await resumed.locator('#summaryDustTotal').innerText(), '31,0 кг');
  await resumed.evaluate(() => submitFinalShift());
  const close = database.reports.find(row => row.event_type === 'SHIFT_CLOSE');
  assert.equal(close.dust_bags_kg, 31);
  assert.equal(close.dust_kg, 0);
  await resumed.locator('#handoverSection').waitFor();
  await accept(resumed, key);
  assert.notEqual((await localState(resumed)).sessionId, session);
  assert.equal(await resumed.locator('#badgeDust').innerText(), '0,0 кг');
  assert.equal(database.dustBags.size, 2);

  const board = await context.newPage();
  await board.clock.install({ time: new Date('2026-11-29T17:20:00+03:00') });
  await board.goto(url + '/docs/dashboard.html');
  await board.locator('[data-line="6"]').getByText('Пыль за смену: 31 кг').waitFor();
});

function useServerJournal(page) {
  return page.route('**/production-scoreboard-config.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: "export const verifiedOutput = []; export const lineCalendar = []; export const productionEventStorage = 'supabase';"
  }));
}

test('production scoreboard renders register estimates, period controls and fullscreen across viewports', async t => {
  database = fixture();
  const base = {
    event_type: 'PRODUCTION', batch_id: database.batch.id, package_type: 'box',
    line_number: 6, defect_kg: 0, unit_from: 1, unit_to: 30, delta_boxes_kg: 600, total_good_kg: 600
  };
  database.reports = [
    { ...base, id: 0, batch_id: 'older', created_at: '2026-11-27T04:00:00Z' },
    { ...base, id: 1, created_at: '2026-11-29T04:00:00Z' },
    { ...base, id: 2, created_at: '2026-11-30T04:00:00Z',
      unit_from: 31, unit_to: 90, delta_boxes_kg: 1200, total_good_kg: 1200 },
    { ...base, id: 3, created_at: '2026-11-30T05:30:00Z', event_type: 'SHIFT_CLOSE',
      delta_boxes_kg: 0, total_good_kg: 0 }
  ];
  const context = await browser.newContext({ timezoneId: 'America/Los_Angeles' });
  t.after(() => context.close());
  const page = await context.newPage();
  await useServerJournal(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  database.journalRoles['reader@example.test'] = 'reader';
  database.events = [{
    id: 'existing', event_date: '2026-11-29', title: 'Тестовая отметка',
    lines: [], description: 'Проверка отметки', category: 'other', archived: false
  }];
  await page.addInitScript(() => localStorage.setItem('primatek-production-events-auth', 'reader@example.test'));
  await page.clock.install({ time: new Date('2026-11-30T09:00:00Z') });
  await page.goto(url + '/docs/dashboard.html');
  await page.waitForFunction(() => document.getElementById('scoreboard-shop').textContent === '0,1');
  assert.match(await page.locator('#scoreboard-shop-change').innerText(), /\+100/);
  assert.equal(await page.locator('#scoreboard-shop-change .scoreboard-arrow').innerText(), '↑');
  assert.equal(await page.locator('#scoreboard-shop-previous').innerText(), '0,05 т/ч');
  assert.equal(await page.locator('#scoreboard-output').innerText(), '1,2');
  assert.equal(await page.locator('#scoreboard-hours').innerText(), '12');
  assert.equal(await page.locator('#scoreboard-fund').innerText(), '—');
  assert.match(await page.locator('#scoreboard-equipment-change').innerText(), /Нет подтверждённого/);
  assert.equal(await page.locator('#scoreboard-history').isVisible(), false);
  assert.equal(await page.locator('#production-scoreboard-slot + #linesGrid').count(), 1);
  await page.locator('#scoreboard-expand').click();
  assert.equal(await page.locator('#scoreboard-charts figure').count(), 2);
  await page.locator('#scoreboard-improvements').getByText(/Тестовая отметка/).waitFor();
  assert.match(await page.locator('#scoreboard-improvements').innerText(), /Тестовая отметка/);
  assert.equal(await page.locator('.scoreboard-marker').count(), 2);
  const shop = page.locator('#scoreboard-charts figure').first();
  const equipment = page.locator('#scoreboard-charts figure').last();
  assert.equal(await shop.locator('.scoreboard-point.recorded').count(), 3);
  assert.equal(await shop.locator('.scoreboard-line.recorded').count(), 1);
  assert.equal(await shop.locator('.scoreboard-area').count(), 1);
  assert.equal(await shop.locator('.scoreboard-point.latest').count(), 1);
  assert.equal(await equipment.locator('.scoreboard-point').count(), 0);
  await shop.locator('.scoreboard-point').first().hover();
  assert.match(await shop.locator('.scoreboard-chart-reading').innerText(), /27 нояб.*оценка по журналу/);
  await shop.locator('.scoreboard-point.latest').click();
  assert.match(await shop.locator('.scoreboard-chart-reading').innerText(), /30 нояб.*т\/ч/);
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('#production-scoreboard').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
  await page.locator('#scoreboard-fullscreen').click();
  assert.equal(await page.locator('#scoreboard-dialog').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.locator('#production-scoreboard-slot #production-scoreboard').waitFor();
  assert.equal(await page.locator('#scoreboard-history').isVisible(), true);
  await page.selectOption('#scoreboard-period', 'month');
  assert.equal(await page.locator('#scoreboard-shop').innerText(), '< 0,01');
  assert.equal(await shop.locator('.scoreboard-point').count(), 1);
  assert.equal(await shop.locator('.scoreboard-line').count(), 0);
  database.failScoreboardRead = true;
  await page.locator('#refreshDashboardButton').click();
  await page.waitForFunction(() => document.getElementById('scoreboard-quality').textContent.includes('Ошибка обновления'));
  assert.deepEqual(errors, []);
});

test('scoreboard polls new IDs, reconciles late commits and edits, and recovers after a failed refresh', async t => {
  database = fixture();
  const base = {
    created_at: '2026-11-30T04:00:00Z', event_type: 'PRODUCTION',
    batch_id: database.batch.id, package_type: 'box', line_number: 6, defect_kg: 0,
    unit_from: 1, unit_to: 60, delta_boxes_kg: 1200, total_good_kg: 1200
  };
  database.reports = [{ ...base, id: 2, operation_id: 'first' }];
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const now = new Date('2026-11-30T09:00:00Z');
  await page.clock.install({ time: now });
  await page.goto(url + '/docs/dashboard.html');
  const expectShop = value => page.waitForFunction(value =>
    document.getElementById('scoreboard-shop').textContent === value, value);
  const emit = change => page.evaluate(change => window.emitReportChange(change), change);
  const tick = () => page.clock.fastForward(30000);
  await expectShop('0,1');

  database.requests.length = 0;
  database.reports.push({
    ...base, id: 4, created_at: '2026-11-30T02:00:00Z', unit_from: 61, unit_to: 120
  });
  await tick();
  await expectShop('0,2');
  const polls = database.requests.filter(request => request.args.scoreboard);
  assert.ok(polls.length >= 2 && polls.every(({ args }) =>
    args.bounds.some(([key, op, id]) => key === 'id' && op === 'gt' && id === 2)));

  database.reports.push({ ...base, id: 1, batch_id: 'late' });
  await emit({ eventType: 'INSERT', new: { id: 1 }, old: {} });
  await tick();
  await expectShop('0,3');

  database.requests.length = 0;
  database.reports[1].operation_id = 'first';
  await emit({ eventType: 'UPDATE', new: { id: 4 }, old: { id: 4 } });
  await tick();
  await expectShop('0,1');
  assert.match(await page.locator('#scoreboard-quality').innerText(), /конфликтом идентификатора операции: 2/);
  const correctionReads = database.requests.filter(request => request.args.scoreboard);
  assert.ok(correctionReads.some(({ args }) => args.filters.id?.[0] === 4));
  assert.ok(correctionReads.every(({ args }) => args.filters.id ||
    args.bounds.some(([key, op, id]) => key === 'id' && op === 'gt' && id === 4)));

  database.reports = database.reports.filter(row => row.id !== 4);
  await emit({ eventType: 'DELETE', new: {}, old: { id: 4 } });
  await tick();
  await expectShop('0,2');
  assert.doesNotMatch(await page.locator('#scoreboard-quality').innerText(), /конфликтом/);

  database.failScoreboardRead = true;
  await tick();
  await page.waitForFunction(() => document.getElementById('scoreboard-quality').textContent.includes('Ошибка обновления'));
  assert.equal(await page.locator('#scoreboard-shop').innerText(), '0,2');

  database.reports = database.reports.filter(row => row.id !== 1);
  database.failScoreboardRead = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expectShop('0,1');
  assert.doesNotMatch(await page.locator('#scoreboard-quality').innerText(), /Ошибка обновления/);

  database.reports.push({ ...base, id: 1, batch_id: 'late' });
  await page.evaluate(() => window.emitRealtimeStatus('SUBSCRIBED'));
  await expectShop('0,2');

  database.reports = database.reports.filter(row => row.id !== 1);
  await page.clock.fastForward(15 * 60 * 1000);
  await expectShop('0,1');
});

test('production changes journal creates, filters, edits and archives with isolated accounts', async t => {
  database = fixture();
  database.journalRoles['editor@example.test'] = 'editor';
  database.journalRoles['reader@example.test'] = 'reader';
  database.reports = [26, 27, 28, 29, 30].map((day, i) => ({
    id: i + 1, created_at: '2026-11-' + day + 'T04:00:00Z', event_type: 'PRODUCTION',
    batch_id: 'demo-' + i, package_type: 'box', line_number: 6, defect_kg: 0,
    unit_from: 1, unit_to: 500 + i * 50, delta_boxes_kg: 10000 + i * 1000, total_good_kg: 10000 + i * 1000
  }));
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  await useServerJournal(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.clock.install({ time: new Date('2026-11-30T09:00:00Z') });
  await page.goto(url + '/docs/dashboard.html');
  await page.locator('#scoreboard-period').waitFor();
  await page.locator('#production-event-add').click();
  const login = page.locator('#production-event-login');
  const dialog = page.locator('#production-event-dialog');
  const form = page.locator('#production-event-form');
  const list = page.locator('#production-event-list');
  async function signIn(email) {
    await login.getByLabel('Рабочий email').fill(email);
    await login.getByLabel('Пароль').fill('isolated-test-password');
    await login.getByRole('button').click();
  }
  await signIn('editor@example.test');
  await form.waitFor();
  await form.getByLabel('Дата внедрения').fill('2026-11-29');
  await form.getByLabel('Категория').selectOption('organization');
  await form.getByLabel('Название').fill('Cleaning Team');
  await form.getByLabel('Выбранные линии').check();
  await form.getByLabel('№ 5', { exact: true }).check();
  await form.getByLabel('№ 6', { exact: true }).check();
  await form.getByLabel('Описание').fill('Демонстрационное событие. Выделенная команда выполняет чистку линий.');
  await form.getByLabel('Ожидаемый результат').fill('Сократить время подготовки линий.');
  const capture = process.env.PRIMATEK_EVENTS_SCREENSHOTS;
  if (capture) await dialog.screenshot({path: capture + '/production-events-form.png'});
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await list.getByRole('heading', { name: 'Cleaning Team' }).waitFor();
  assert.deepEqual(database.events[0].lines, [5, 6]);

  await page.locator('#production-event-list-add').click();
  await form.getByLabel('Дата внедрения').fill('2026-11-29');
  await form.getByLabel('Категория').selectOption('technology');
  await form.getByLabel('Название').fill('Демонстрационная настройка');
  await form.getByLabel('Описание').fill('Проверка второго события за одну дату.');
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await list.getByRole('heading', { name: 'Демонстрационная настройка' }).waitFor();
  await page.locator('#production-event-category').selectOption('organization');
  assert.equal(await list.locator('article').count(), 1);
  await page.locator('#production-event-line').selectOption('13');
  assert.equal(await list.locator('article').count(), 0);
  await page.locator('#production-event-line').selectOption('6');
  assert.equal(await list.locator('article').count(), 1);
  await page.locator('#production-event-from').fill('2026-11-30');
  assert.equal(await list.locator('article').count(), 0);
  await page.locator('#production-event-from').fill('');

  await list.getByRole('button', {name: 'Редактировать'}).click();
  await form.getByLabel('Название').fill('Cleaning Team · линии 5 и 6');
  database.failEventWrite = true;
  await form.getByRole('button', {name: 'Сохранить'}).click();
  await dialog.getByText('Не удалось подтвердить сохранение.', {exact: false}).waitFor();
  assert.equal(await form.getByLabel('Название').inputValue(), 'Cleaning Team · линии 5 и 6');
  database.failEventWrite = false;
  await form.getByRole('button', {name: 'Сохранить'}).click();
  await list.getByRole('heading', {name: /Cleaning Team/}).waitFor();

  await page.locator('#production-event-close').click();
  await page.reload();
  await page.locator('#scoreboard-fullscreen').click();
  await page.locator('#scoreboard-dialog[open]').waitFor();
  const markers = page.locator('.scoreboard-event-button');
  for (const period of ['day', 'week', 'month']) {
    await page.locator('#scoreboard-period').selectOption(period);
    await markers.first().waitFor();
    assert.equal(await markers.count(), 2);
    assert.equal(await markers.first().innerText(), '1–2');
  }
  await page.locator('#scoreboard-period').selectOption('day');
  await markers.first().hover();
  await page.getByText('Демонстрационное событие.', {exact: false}).first().waitFor();
  await markers.last().click();
  assert.match(await page.locator('.scoreboard-event-detail').last().innerText(), /Линии № 5, 6/);
  assert.ok(await page.locator('#scoreboard-charts .scoreboard-line.recorded').count());
  if (capture) await page.screenshot({path: capture + '/production-events-charts.png'});
  await page.locator('.scoreboard-event-detail').last().locator('article').filter({ hasText: 'Cleaning Team' })
    .getByRole('button', { name: 'Открыть в журнале' }).click();
  await list.getByRole('heading', { name: /Cleaning Team/ }).waitFor();
  assert.equal(await list.locator('article').count(), 1);
  await page.locator('#production-event-close').click();
  database.failEventRead = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('#production-event-status').waitFor();
  assert.equal(await markers.count(), 2);
  database.failEventRead = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('#production-event-status').waitFor({state: 'hidden'});
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#production-event-journal').click();
  await list.getByRole('heading', {name: /Cleaning Team/}).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  const cleaning = list.locator('article').filter({ hasText: 'Cleaning Team' });
  await cleaning.getByRole('button', {name: 'Архивировать'}).click();
  await page.getByRole('button', {name: 'Подтвердить архивирование'}).click();
  await cleaning.getByText('В архиве', {exact: false}).waitFor();
  await cleaning.getByText('История изменений').click();
  await cleaning.getByText('Архивировано', {exact: false}).waitFor();
  if (capture) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.screenshot({path: capture + '/production-events-journal.png'});
  }
  await page.locator('#production-event-close').click();
  assert.match(await markers.first().getAttribute('aria-label'), /Демонстрационная настройка/);
  assert.doesNotMatch(await markers.first().getAttribute('aria-label'), /Cleaning Team/);

  await page.locator('#production-event-journal').click();
  await page.locator('#production-event-signout').click();
  await list.getByRole('heading', {name: 'Демонстрационная настройка'}).waitFor();
  assert.equal(await list.getByRole('heading', {name: /Cleaning Team/}).count(), 0);
  assert.equal(await list.getByText('История изменений').count(), 0);
  assert.equal(await list.getByRole('button', {name: 'Редактировать'}).count(), 0);
  assert.equal(await login.isVisible(), false);
  await page.locator('#production-event-signin').click();
  await signIn('reader@example.test');
  await list.getByRole('heading', {name: 'Демонстрационная настройка'}).waitFor();
  assert.equal(await list.getByRole('button', {name: 'Редактировать'}).count(), 0);
  assert.equal(await list.getByRole('button', {name: 'Архивировать'}).count(), 0);
  await page.locator('#production-event-close').click();
  await page.locator('#production-event-add').click();
  await dialog.getByText('У вас есть доступ только для просмотра.').waitFor();
  assert.deepEqual(errors, []);
});

test('integrated local journal persists beside production indicators without event API calls', async t => {
  database = fixture();
  database.reports = [{
    id: 1, created_at: '2026-11-30T04:00:00Z', event_type: 'PRODUCTION',
    batch_id: 'production-fixture', package_type: 'box', line_number: 6, defect_kg: 0,
    unit_from: 1, unit_to: 60, delta_boxes_kg: 1200, total_good_kg: 1200
  }];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const requests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/test-api') requests.push(request.postDataJSON());
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.clock.install({ time: new Date('2026-11-30T09:00:00Z') });
  await page.goto(url + '/docs/dashboard.html');
  await page.waitForFunction(() => document.getElementById('scoreboard-shop').textContent === '0,1');
  assert.equal(await page.getByText('Демо журнала', { exact: true }).count(), 0);
  await page.locator('#linesGrid .line-card').first().waitFor();
  await page.locator('#scoreboard-expand').click();
  await page.locator('#production-event-add').click();
  const form = page.locator('#production-event-form');
  const login = page.locator('#production-event-login');
  assert.equal(await login.isVisible(), false);
  await form.getByLabel('Дата внедрения').fill('2026-11-30');
  await form.getByLabel('Название').fill('Новая схема подготовки');
  await form.getByLabel('Описание').fill('Событие хранится на этом устройстве.');
  await form.getByRole('button', { name: 'Сохранить' }).click();
  const list = page.locator('#production-event-list');
  await list.getByRole('heading', { name: 'Новая схема подготовки' }).waitFor();
  await page.locator('#production-event-close').click();
  const markers = page.locator('.scoreboard-event-button');
  assert.equal(await markers.count(), 2);
  assert.equal(await page.locator('#scoreboard-shop').innerText(), '0,1');

  await page.reload();
  await page.locator('#scoreboard-fullscreen').click();
  await page.locator('#scoreboard-dialog[open]').waitFor();
  await markers.first().waitFor();
  await page.locator('#production-event-journal').click();
  await list.getByRole('heading', { name: 'Новая схема подготовки' }).waitFor();
  await list.getByRole('button', { name: 'Редактировать' }).click();
  await form.getByLabel('Название').fill('Уточнённая схема подготовки');
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await list.getByRole('heading', { name: 'Уточнённая схема подготовки' }).waitFor();
  await list.getByRole('button', { name: 'Удалить', exact: true }).click();
  await page.locator('#production-event-confirm').getByRole('button', {name: 'Отмена'}).click();
  assert.equal(await markers.count(), 2);
  await list.getByRole('button', { name: 'Архивировать' }).click();
  await page.getByRole('button', {name: 'Подтвердить архивирование'}).click();
  await list.getByText('В архиве', { exact: false }).waitFor();
  await list.getByText('История изменений').click();
  await list.getByText('Архивировано', { exact: false }).waitFor();
  await page.locator('#production-event-close').click();
  assert.equal(await markers.count(), 0);
  assert.equal(await page.locator('#scoreboard-shop').innerText(), '0,1');
  assert.ok(requests.some(request => request.table === 'shift_reports' && request.method === 'select'));
  assert.ok(requests.every(request => !request.table.startsWith('production_event') && request.method === 'select'));
  await page.locator('#production-event-journal').click();
  await list.getByRole('button', { name: 'Удалить', exact: true }).click();
  await page.getByRole('button', {name: 'Удалить окончательно'}).click();
  await list.getByText('События за выбранный период не найдены.').waitFor();
  await page.reload();
  await page.locator('#production-event-journal').click();
  await list.getByText('События за выбранный период не найдены.').waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('primatek-production-events-local-v1'))),
    { events: [], history: [] });
  await page.locator('#production-event-list-add').click();
  await form.getByLabel('Дата внедрения').fill('2026-11-30');
  await form.getByLabel('Название').fill('Ошибочное событие');
  await form.getByLabel('Описание').fill('Проверка прямого удаления.');
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await list.getByRole('heading', { name: 'Ошибочное событие' }).waitFor();
  await page.locator('#production-event-close').click();
  await page.locator('#scoreboard-expand').click();
  await markers.last().waitFor();
  assert.equal(await markers.count(), 2);
  await page.locator('#production-event-journal').click();
  await list.getByRole('button', { name: 'Удалить', exact: true }).click();
  await page.getByRole('button', { name: 'Удалить окончательно' }).click();
  await list.getByText('События за выбранный период не найдены.').waitFor();
  await page.locator('#production-event-close').click();
  assert.equal(await markers.count(), 0);
  assert.deepEqual(errors, []);
});

test('operator keeps independent shifts, parties and dust on lines 2 and 4 and counts one actual shift', async t => {
  const { page } = await openApp(t, '2026-11-27T18:00:00+03:00');
  const key = '2026-11-27|ДЕНЬ';
  database.batch.line_number = 2;
  database.additionalBatches = [{ ...fixture('mix').batch, id: 2, line_number: 4, batch_number: 'MIX' }];
  async function switchTo(line) {
    await Promise.all([
      page.waitForURL(target => target.searchParams.get('line') === String(line)),
      page.evaluate(line => selectLine(line), line)
    ]);
    await page.waitForFunction(() => batchVerified && !refreshingWork);
  }
  await switchTo(2);
  await accept(page, key);
  const two = (await localState(page)).sessionId;
  await page.locator('#boxUnitInput').fill('361');
  await page.evaluate(() => {
    document.getElementById('dustInput').value = '2';
    addDust();
  });
  await switchTo(4);
  await accept(page, key);
  const four = (await localState(page)).sessionId;
  assert.notEqual(two, four);
  await page.locator('#mixUnitInput').fill('5');
  await page.evaluate(() => setComponent('comp2'));
  await page.locator('#mixUnitInput').fill('8');
  await page.evaluate(() => setComponent('finished'));
  await page.locator('#mixUnitInput').fill('6');
  assert.equal(await page.locator('#badgeDust').innerText(), '0,0 кг');

  await switchTo(2);
  assert.equal(await page.locator('#boxUnitInput').inputValue(), '361');
  assert.equal(await page.locator('#badgeDust').innerText(), '2,0 кг');
  await page.evaluate(() => openSummary());
  const boxSummary = await page.locator('#summaryRows').innerText();
  assert.match(boxSummary, /Готовая краска\s*40 кг/);
  assert.match(boxSummary, /Стимулирующие выплаты:\s*60,00 ₽/);
  assert.doesNotMatch(boxSummary, /Компонент №/);
  await page.evaluate(() => submitFinalShift());
  assert.equal((await localState(page)).shiftAccepted, false);
  assert.equal(database.batch.last_unit, 361);
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  await switchTo(4);
  assert.equal(await page.locator('#mixUnitInput').inputValue(), '6');
  assert.equal((await localState(page)).sessionId, four);
  await page.evaluate(() => openSummary());
  const summary = page.locator('#summaryRows');
  for (const [language, label] of [['uz', '1-komponent'], ['tg', 'Ҷузъи №1'], ['ru', 'Компонент №1']]) {
    await page.evaluate(lang => setPrimatekLanguage(lang), language);
    assert.ok((await summary.innerText()).includes(label));
  }
  assert.match(await summary.innerText(), /Компонент №1\s*40 кг[\s\S]+Компонент №2\s*60 кг[\s\S]+Готовая краска\s*80 кг/);
  assert.match(await summary.innerText(), /Ваша выработка:\s*180 кг[\s\S]+1,50 ₽\/кг[\s\S]+270,00 ₽/);
  await page.evaluate(() => submitFinalShift());
  assert.equal((await localState(page)).shiftAccepted, false);
  assert.deepEqual(database.reports.filter(row => row.event_type === 'SHIFT_CLOSE')
    .map(row => [row.line_number, row.total_good_kg, row.dust_bags_kg]).sort((a,b) => a[0]-b[0]), [[2,40,2],[4,80,0]]);
  assert.equal(database.reports.filter(row => row.line_number === 4).reduce((sum, row) => sum + (row.total_good_kg || 0), 0), 180);
  assert.ok([database.batch, ...database.additionalBatches].every(batch => batch.status === 'open'));
  const closes = database.reports.filter(row => row.event_type === 'SHIFT_CLOSE');
  assert.deepEqual(closes.find(row => row.line_number === 4).handover_summary, {
    comp1_kg:40, comp2_kg:60, finished_kg:80, personal_kg:180,
    rate_rub_per_kg:1.5, payment_rub:270, dust_kg:0
  });
  assert.deepEqual(closes.find(row => row.line_number === 2).handover_summary, {
    finished_kg:40, personal_kg:40, rate_rub_per_kg:1.5, payment_rub:60, dust_kg:2
  });
  database.reports.push(
    { id:101, event_type:'SHIFT_CLOSE', shift_key:key, line_number:6, operator_name:'ТЕСТ ОПЕРАТОР',
      operator_session_id:'line-6', total_good_kg:60, earning_rate:0.5 },
    { id:102, event_type:'SHIFT_CLOSE', shift_key:key, line_number:2, operator_name:'ТЕСТ ОПЕРАТОР',
      delta_boxes_kg:20, total_good_kg:20 }
  );
  await page.locator('#statsOperatorName').evaluate(el => { el.value = 'Тест Оператор'; });
  await page.locator('#customDateFrom').evaluate(el => { el.value = '2026-11-27'; });
  await page.locator('#customDateTo').evaluate(el => { el.value = '2026-11-27'; });
  await page.evaluate(() => loadStats());
  assert.equal(await page.locator('#stDayShifts').textContent(), '1');
  assert.equal(await page.locator('#stPaintKg').textContent(), '300 кг');
  assert.equal(await page.locator('#stEarnedRub').textContent(), '370 ₽');

  const dashboard = await page.context().newPage();
  await dashboard.goto(url + '/docs/dashboard.html');
  await dashboard.evaluate(() => openSupervisorReport('2026-11-27|ДЕНЬ'));
  const boxLine = dashboard.locator('.report-table tr').filter({ has: dashboard.getByRole('cell', { name: '№2', exact: true }) });
  await boxLine.getByText('Итог оператора').click();
  assert.match(await boxLine.innerText(), /Готовая краска · 40 кг[\s\S]+60,00 ₽/);
  const line = dashboard.locator('.report-table tr').filter({ has: dashboard.getByRole('cell', { name: '№4', exact: true }) });
  assert.match(await line.innerText(), /80 кг\s+100 кг\s+40 кг\s+60 кг/);
  await line.getByText('Итог оператора').click();
  assert.match(await line.innerText(), /Личная выработка · 180 кг[\s\S]+1,50 ₽\/кг[\s\S]+270,00 ₽/);
  await dashboard.evaluate(async () => {
    document.getElementById('historyFrom').value = '2026-11-27';
    document.getElementById('historyTo').value = '2026-11-27';
    document.getElementById('historyLine').value = '4';
    await searchHistory();
  });
  assert.match(await dashboard.locator('#historyResults').textContent(), /Готовая краскаКомпонент №1Компонент №2/);
  assert.match(await dashboard.locator('#historyResults').textContent(), /Личная выработка · 180 кг/);
  await dashboard.evaluate(() => openAnalytics(4, {from:'2026-11-01', to:'2026-11-30'}));
  await dashboard.waitForFunction(() => analyticsState?.line === 4);
  assert.equal(await dashboard.evaluate(() => analyticsState.points.reduce((sum, point) => sum + point.paint, 0)), 80);
});

test('Парето, Исикава и контрольная точка связаны с записью мероприятия', async t => {
  database = fixture();
  database.reports = [
    { id: 1, event_type: 'STATUS_CHANGE', line_number: 6, created_at: '2026-11-30T04:30:00Z', line_status: 'РЕМОНТ' },
    { id: 2, event_type: 'SHIFT_CLOSE', line_number: 6, created_at: '2026-11-30T05:10:00Z', line_status: 'РЕМОНТ' },
    { id: 3, event_type: 'STATUS_CHANGE', line_number: 6, created_at: '2026-11-30T05:30:00Z', line_status: 'РЕМОНТ', repair_reason: 'Обрыв' },
    { id: 4, event_type: 'STATUS_CHANGE', line_number: 6, created_at: '2026-11-30T07:00:00Z', line_status: 'В РАБОТЕ' },
    { id: 5, event_type: 'STATUS_CHANGE', line_number: 14, created_at: '2026-11-30T05:00:00Z', line_status: 'РЕМОНТ' },
    { id: 6, event_type: 'STATUS_CHANGE', line_number: 14, created_at: '2026-11-30T06:00:00Z', line_status: 'В РАБОТЕ' }
  ];
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: new Date('2026-11-30T09:00:00Z') });
  await page.goto(url + '/docs/dashboard.html');
  await page.evaluate(() => localStorage.setItem('primatek-ishikawa:' + JSON.stringify([
    6, '2026-11-30', '2026-11-30', 'Обрыв'
  ]), '{"Оборудование":"Старый осмотр"}'));
  await page.locator('#nav-analytics').click();
  await page.getByRole('button', { name: /Время по статусам/ }).click();
  await page.getByRole('button', { name: 'Парето по ремонту' }).click();
  const results = page.locator('#paretoResults');
  await results.locator('.curve').waitFor();
  assert.equal(await results.locator('.bar').count(), 2);
  assert.match(await results.innerText(), /Причина не указана · 1 маш.-ч/);
  const filters = page.locator('#paretoFilters');
  await filters.getByLabel('Линия').selectOption('6');
  await filters.getByLabel('С даты').fill('2026-12-01');
  await filters.getByLabel('По дату').fill('2026-12-01');
  await filters.getByRole('button', { name: 'Показать' }).click();
  await results.getByText('За выбранный период ремонты не зарегистрированы.').waitFor();
  await filters.getByLabel('С даты').fill('2026-11-30');
  await filters.getByLabel('По дату').fill('2026-11-30');
  await filters.getByRole('button', { name: 'Показать' }).click();
  await results.locator('summary').filter({ hasText: /Обрыв · 2 ч/ }).click();
  assert.match(await results.innerText(), /записи № 1, 3, 4/);
  await results.getByRole('button', { name: 'Разобрать по Исикаве' }).click();
  const research = page.locator('#research');
  await research.getByText(/Линия №6 · 2026-11-30/).waitFor();
  await research.getByText('Прежняя заметка · статус не установлен').click();
  await research.getByText('Старый осмотр').waitFor();
  await research.getByRole('button', { name: 'Добавить гипотезу' }).first().click();
  await research.getByLabel('Предполагаемая причина').fill('Износ');
  await research.getByLabel('Статус').selectOption('Подтверждена');
  await research.getByLabel('Ответственный').fill('Мастер');
  await research.getByLabel('Способ проверки').fill('Осмотр');
  await research.getByLabel('Результат проверки').fill('Выработка на детали');
  await research.getByRole('button', { name: 'Сохранить исследование' }).click();
  await research.getByRole('button', { name: 'К Парето' }).click();
  await results.locator('summary').filter({ hasText: /Обрыв · 2 ч/ }).click();
  await results.getByRole('button', { name: 'Разобрать по Исикаве' }).click();
  assert.equal(await research.getByLabel('Статус').inputValue(), 'Подтверждена');
  assert.equal(await research.getByLabel('Результат проверки').inputValue(), 'Выработка на детали');
  await research.getByRole('button', { name: 'Создать мероприятие' }).click();
  const eventForm = page.locator('#production-event-form');
  assert.match(await eventForm.getByLabel('Описание').inputValue(), /Исследование № .*Линии № 6/);
  await eventForm.getByRole('button', { name: 'Сохранить' }).click();
  await page.locator('#production-event-list h3').getByText('Решение по проблеме: Обрыв').waitFor();
  const download = page.waitForEvent('download');
  await page.locator('#production-event-backup').click();
  const backup = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
  assert.equal(backup.events.length, 1);
  assert.equal(backup.history.length, 1);
  await page.locator('#production-event-close').click();
  await page.locator('#dashboardDialog').getByRole('button', { name: 'Закрыть' }).click();
  await page.locator('#nav-live').click();
  await page.locator('#scoreboard-expand').click();
  await page.locator('.scoreboard-event-button').first().click();
  await page.getByRole('button', { name: 'Открыть в журнале' }).first().click();
  await page.locator('#production-event-list h3').getByText('Решение по проблеме: Обрыв').waitFor();
  assert.equal(await page.locator('#production-event-list article details').first().getAttribute('open'), '');
  assert.deepEqual(errors, []);
});

for (const [date, times, previous, incoming] of [
  ['2026-12-01', ['19:40', '19:59', '20:00', '20:01'], '2026-12-01|ДЕНЬ', '2026-12-01|НОЧЬ'],
  ['2026-12-02', ['07:40', '07:59', '08:00', '08:01'], '2026-12-01|НОЧЬ', '2026-12-02|ДЕНЬ']
]) {
  for (const [index, time] of times.entries()) {
    test('Moscow handover boundary ' + time + ' on a device in a different timezone', async t => {
      const { page } = await openApp(t, date + 'T' + time + ':00+03:00', {
        timezoneId: index % 2 ? 'Asia/Vladivostok' : 'UTC'
      });
      const shift = page.locator('#handoverShift');
      assert.equal(await shift.inputValue(), incoming);
      assert.match(await shift.locator('option:checked').innerText(), /\d{4}-\d{2}-\d{2} \(МСК\)/);
      if (index < 2) assert.equal(await shift.locator('option').first().getAttribute('value'), previous);
      const [plan_date, type] = incoming.split('|');
      database.plans = [{ plan_date, shift: type, line_number: 6, plan_kg: 3600 }];
      database.reports = [{ line_number: 6, event_type: 'PRODUCTION', shift_key: previous, total_good_kg: 3100 }];
      await accept(page, incoming);
      const accepted = await localState(page);
      await page.waitForFunction(() => document.getElementById('linePlanPercent').innerText === '0%');
      await page.reload();
      await page.waitForFunction(() => local.shiftAccepted && !refreshingWork && planRequests.size === 0 && !dustSync);
      if (index < 2) await page.clock.fastForward((index ? 1 : 20) * 60000 + 1000);
      await page.reload();
      await page.waitForFunction(() => document.getElementById('linePlanPercent').innerText === '0%');
      await page.waitForFunction(() => !refreshingWork && planRequests.size === 0 && !dustSync);
      assert.equal((await localState(page)).shiftKey, incoming);
      assert.equal((await localState(page)).sessionId, accepted.sessionId);
      assert.equal(await page.locator('#statDonePlan').innerText(), '0 кг');
    });
  }
}

test('open handover form requires confirmation again when the outgoing selection expires during a request', async t => {
  const { page } = await openApp(t, '2026-12-01T19:59:49+03:00');
  let release, started;
  const startedRead = new Promise(resolve => { started = resolve; });
  const blockedRead = new Promise(resolve => { release = resolve; });
  await page.route('**/test-api', async route => {
    if (route.request().postDataJSON().table === 'batches') { started(); await blockedRead; }
    await route.continue();
  });
  await page.selectOption('#handoverShift', '2026-12-01|ДЕНЬ');
  await page.evaluate(() => selectHandoverStatus('В РАБОТЕ', document.querySelector('.hand-btn')));
  await page.locator('#operatorName').fill('Тест Оператор');
  const attempt = page.evaluate(() => acceptHandover());
  try {
    await startedRead;
    await page.clock.setSystemTime(new Date('2026-12-01T20:00:00+03:00'));
  } finally { release(); }
  await attempt;
  assert.equal(database.reports.length, 0);
  assert.equal(await page.locator('#handoverShift').inputValue(), '2026-12-01|НОЧЬ');
  await accept(page, '2026-12-01|НОЧЬ');
});

for (const committed of [false, true]) {
  test('uncertain handover survives restart with original session, committed=' + committed, async t => {
    const { page } = await openApp(t, '2026-12-01T19:40:00+03:00');
    database.loseHandoverResponse = { commit: committed };
    await page.evaluate(() => selectHandoverStatus('В РАБОТЕ', document.querySelector('.hand-btn')));
    await page.locator('#operatorName').fill('Тест Оператор');
    await page.waitForFunction(() => !document.getElementById('btnAcceptHandover').disabled);
    await page.evaluate(() => acceptHandover());
    const pending = (await localState(page)).pendingHandover;
    assert.ok(pending, await page.locator('#primatekNoticeText').innerText());
    assert.equal(database.reports.length, Number(committed));
    database.loseHandoverResponse = null;
    await page.clock.setSystemTime(new Date('2026-12-01T20:01:00+03:00'));
    await page.reload();
    await page.waitForFunction(() => local.shiftAccepted && batchVerified && !refreshingWork);
    assert.equal((await localState(page)).sessionId, pending.report.operator_session_id);
    assert.equal(database.reports.length, 1);
    assert.equal(database.reports[0].operation_id, pending.report.operation_id);
    assert.equal(database.requests.filter(r => r.method === 'insert' && r.table === 'shift_reports').length, 1);
  });
}

test('parallel tabs restore the same accepted session and drafts from history', async t => {
  const { page, context } = await openApp(t, '2026-12-01T19:40:00+03:00');
  const second = await context.newPage();
  await second.clock.install({ time: new Date('2026-12-01T19:40:00+03:00') });
  await second.goto(url + '/docs/');
  await second.waitForFunction(() => batchVerified && !refreshingWork);
  for (const tab of [page, second]) {
    await tab.locator('#operatorName').fill('Тест Оператор');
    await tab.evaluate(() => {
      local.handoverStatus = 'В РАБОТЕ';
      checkHandoverReady();
    });
  }
  await Promise.allSettled([page, second].map(tab => tab.evaluate(() => acceptHandover())));
  await Promise.all([page, second].map(tab => tab.waitForFunction(() => local.shiftAccepted && !refreshingWork)));
  assert.equal(database.reports.length, 1);
  assert.equal((await localState(second)).sessionId, (await localState(page)).sessionId);
  await second.goto(url + '/docs/dashboard.html');
  await page.locator('#boxUnitInput').fill('362');
  await second.goBack();
  await second.waitForFunction(() => local.shiftAccepted && document.getElementById('boxUnitInput').value === '362');
  const diagnostics = await second.evaluate(() => JSON.parse(localStorage.getItem('primatek_operator_navigation_v1')));
  assert.ok(diagnostics.some(entry => entry.reason === 'shared_state_changed'));
  assert.ok(diagnostics.every(entry => Object.keys(entry).sort().join(',') === 'at,line,reason,version'));
});

test('warm Service Worker restores the operator screen when navigation hangs', async t => {
  const { page } = await openApp(t, '2026-12-01T19:40:00+03:00');
  await accept(page, '2026-12-01|НОЧЬ');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  let release;
  database.holdNavigation = new Promise(resolve => { release = resolve; });
  try {
    await page.reload({ timeout: 6000 });
    assert.equal((await localState(page)).shiftAccepted, true);
    assert.equal(await page.locator('#workArea').evaluate(node => node.classList.contains('hidden')), false);
  } finally { release(); }
});

test('active shift opens during a stalled batch request and concurrent plan requests coalesce', async t => {
  const { page } = await openApp(t, '2026-12-01T19:40:00+03:00');
  await accept(page, '2026-12-01|НОЧЬ');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/test-api', async route => {
    if (route.request().postDataJSON().table === 'batches') await held;
    await route.continue().catch(() => {});
  });
  try {
    await page.reload();
    await page.waitForFunction(() => refreshingWork && !batchVerified);
    assert.equal(await page.locator('#workArea').evaluate(node => node.classList.contains('hidden')), false);
    await page.locator('#boxUnitInput').fill('360');
    await page.evaluate(() => sendCheckpoint());
    assert.equal(database.reports.length, 1);
    assert.match(await page.locator('#connectionStatus').innerText(), /Синхронизация/);
  } finally { release(); }
  await page.waitForFunction(() => batchVerified && !refreshingWork && planRequests.size === 0);
  const plans = () => database.requests.filter(request => request.table === 'shift_plans').length;
  const count = plans();
  assert.equal(await page.evaluate(async () => {
    const previous = loadPlanFromCloud();
    const competing = loadPlanFromCloud();
    await Promise.all([previous, competing]);
    return previous === competing;
  }), true);
  assert.equal(plans() - count, 1);
});

test('a late successful insert is recovered after a duplicate response', async t => {
  const { page } = await openApp(t, '2026-12-01T19:40:00+03:00');
  let original;
  await page.route('**/test-api', async route => {
    const { method, table, args } = route.request().postDataJSON();
    if (table !== 'shift_reports' || method !== 'insert') return route.continue();
    if (!original) {
      original = args.rows[0];
      return route.abort('failed');
    }
    handleRequest({ method, table, args: { ...args, rows: [original] } });
    return route.continue();
  });
  await page.evaluate(() => selectHandoverStatus('В РАБОТЕ', document.querySelector('.hand-btn')));
  await page.locator('#operatorName').fill('Тест Оператор');
  await page.evaluate(() => acceptHandover());
  assert.equal(database.reports.length, 0);
  await page.evaluate(() => acceptHandover());
  assert.equal(database.reports.length, 1);
  assert.equal((await localState(page)).sessionId, original.operator_session_id);
});

test('the first half-hour option updates before an untouched form can submit its old default', async t => {
  const { page } = await openApp(t, '2026-12-01T19:29:55+03:00');
  assert.equal(await page.locator('#handoverShift').inputValue(), '2026-12-01|ДЕНЬ');
  await page.evaluate(() => selectHandoverStatus('В РАБОТЕ', document.querySelector('.hand-btn')));
  await page.locator('#operatorName').fill('Тест Оператор');
  await page.clock.setSystemTime(new Date('2026-12-01T19:30:00+03:00'));
  await page.evaluate(() => acceptHandover());
  assert.equal(database.reports.length, 0);
  assert.equal(await page.locator('#handoverShift').inputValue(), '2026-12-01|НОЧЬ');
  await accept(page, '2026-12-01|НОЧЬ');
});

test('batch timeout keeps local state and schedules a bounded recovery', async t => {
  const { page } = await openApp(t, '2026-12-01T19:40:00+03:00');
  await accept(page, '2026-12-01|НОЧЬ');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let blocked = true;
  await page.route('**/test-api', async route => {
    if (blocked && route.request().postDataJSON().table === 'batches') await held;
    await route.continue().catch(() => {});
  });
  try {
    await page.reload();
    await page.waitForFunction(() => refreshingWork && !batchVerified);
    await page.locator('#boxUnitInput').fill('362');
    await page.waitForFunction(() => !refreshingWork && !batchVerified, null, { timeout: 12000 });
    assert.equal((await localState(page)).shiftAccepted, true);
    assert.equal(await page.locator('#boxUnitInput').inputValue(), '362');
    assert.match(await page.locator('#connectionStatus').innerText(), /не подтверждена/);
  } finally { blocked = false; release(); }
  await page.clock.fastForward(31000);
  await page.waitForFunction(() => batchVerified && !refreshingWork);
  assert.equal(await page.locator('#boxUnitInput').inputValue(), '362');
});
