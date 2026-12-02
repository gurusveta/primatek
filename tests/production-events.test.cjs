const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');

const editor = '11111111-1111-4111-8111-111111111111';
const reader = '22222222-2222-4222-8222-222222222222';
const outsider = '33333333-3333-4333-8333-333333333333';
const insert = `insert into public.production_events (event_date, category, title, lines, description)
  values ('2026-11-30', 'organization', 'Изменение процесса', array[6,1,6], 'Описание') returning *`;

test('isolated migration enforces membership, immutable revisions and audit attribution', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    insert into auth.users values ('${editor}'), ('${reader}'), ('${outsider}');
  `);
  const directory = 'supabase/migrations/';
  const migration = readdirSync(directory).find(file => file.endsWith('_production_events.sql'));
  await db.exec(readFileSync(directory + migration, 'utf8'));
  await db.exec(`insert into public.production_event_members values
    ('${editor}', 'editor', 'Редактор'), ('${reader}', 'reader', 'Читатель')`);
  async function login(id, role = 'authenticated') {
    await db.exec(`reset role; set role ${role}; set request.jwt.claim.sub = '${id}'`);
  }
  await login('', 'anon');
  assert.deepEqual((await db.query('select title, description from public.production_events')).rows, []);
  await assert.rejects(() => db.query('select * from public.production_events'), { code: '42501' });
  await assert.rejects(() => db.query('select * from public.production_event_history'), { code: '42501' });
  await assert.rejects(() => db.query(insert), { code: '42501' });
  await login(outsider);
  assert.deepEqual((await db.query('select * from public.production_events')).rows, []);
  await assert.rejects(() => db.query(insert));
  await login(editor);
  const event = (await db.query(insert)).rows[0];
  assert.deepEqual(event.lines, [1, 6]);
  assert.equal(event.created_by, editor);
  assert.equal(event.created_by_name, 'Редактор');
  assert.equal(event.revision, 1);
  assert.equal((await db.query('select * from public.production_event_members')).rows.length, 1);
  await assert.rejects(() => db.query("update public.production_events set updated_by_name = 'Подмена'"), { code: '42501' });
  await assert.rejects(() => db.query("update public.production_event_members set role = 'editor'"), { code: '42501' });
  await assert.rejects(() => db.query("update public.production_events set lines = array[-1]"), { code: '23514' });
  await assert.rejects(() => db.query("update public.production_events set title = 'Подмена', archived = true"), { code: 'P0001' });
  await login('', 'anon');
  assert.equal((await db.query('select title, lines, description from public.production_events')).rows[0].title, 'Изменение процесса');
  await assert.rejects(() => db.query("update public.production_events set title = 'Нельзя'"), { code: '42501' });
  await assert.rejects(() => db.query("update public.production_events set archived = true"), { code: '42501' });
  await login(reader);
  assert.equal((await db.query('select * from public.production_events')).rows.length, 1);
  await assert.rejects(() => db.query(insert));
  assert.equal((await db.query("update public.production_events set title = 'Нельзя' returning id")).rows.length, 0);
  assert.equal((await db.query("update public.production_events set archived = true returning id")).rows.length, 0);
  await login(editor);
  assert.equal((await db.query("update public.production_events set title = 'Уточнено' where revision=1 returning revision")).rows[0].revision, 2);
  assert.equal((await db.query("update public.production_events set archived = true where revision=1 returning id")).rows.length, 0);
  assert.equal((await db.query("update public.production_events set archived = true where revision=2 returning revision")).rows[0].revision, 3);
  assert.equal((await db.query("update public.production_events set archived = false returning id")).rows.length, 0);
  await assert.rejects(() => db.query('delete from public.production_events'), { code: '42501' });
  await assert.rejects(() => db.query('delete from public.production_event_history'), { code: '42501' });
  await login('', 'anon');
  assert.deepEqual((await db.query('select id from public.production_events')).rows, []);
  await login(reader);
  const history = (await db.query('select * from public.production_event_history order by revision')).rows;
  assert.deepEqual(history.map(row => row.action), ['create', 'edit', 'archive']);
  assert.deepEqual(history.map(row => row.snapshot.title), ['Изменение процесса', 'Уточнено', 'Уточнено']);
  assert.ok(history.every(row => row.changed_by === editor && row.changed_at && row.event_id === event.id));
  await login(outsider);
  assert.deepEqual((await db.query('select * from public.production_event_history')).rows, []);
  await db.exec(`reset role; delete from public.production_event_members where user_id = '${editor}'`);
  await login(editor);
  assert.deepEqual((await db.query('select * from public.production_events')).rows, []);
  await assert.rejects(() => db.query(insert));
});

test('transactional journal transfer preserves UUID and archive state and never overwrites conflicts', async t => {
  const { journalTransferSql } = await import('../scripts/production-journal-transfer.mjs');
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    insert into auth.users values ('${editor}'), ('${reader}');
  `);
  await db.exec(readFileSync('supabase/migrations/20261201035633_production_events.sql', 'utf8'));
  await db.exec(`insert into public.production_event_members values
    ('${editor}', 'editor', 'Редактор'), ('${reader}', 'reader', 'Читатель')`);
  const active = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', event_date: '2026-11-30',
    category: 'organization', title: 'Активное $backup$', description: 'Подготовка', lines: [6, 1, 6], archived: false };
  const archived = { ...active, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Архив', archived: true };
  const backup = { version: 1, events: [active, archived], history: [{ snapshot: active }] };
  const current = async () => (await db.query('select id,title,archived,revision from public.production_events order by id')).rows;
  assert.throws(() => journalTransferSql(editor, [backup, { ...backup, events: [{ ...active, title: 'Конфликт' }] }]), /расходятся/);
  await assert.rejects(() => db.exec(journalTransferSql(reader, [backup], true)), /membership/);
  await db.exec('rollback');
  await db.exec(journalTransferSql(editor, [backup]));
  assert.deepEqual(await current(), []);
  await db.exec(journalTransferSql(editor, [backup, backup], true));
  const transferred = await current();
  assert.deepEqual(transferred, [
    { id: active.id, title: active.title, archived: false, revision: 1 },
    { id: archived.id, title: archived.title, archived: true, revision: 2 }
  ]);
  await db.exec(journalTransferSql(editor, [backup], true));
  assert.deepEqual(await current(), transferred);
  const conflict = { ...backup, events: [{ ...active, title: 'Конфликт' }] };
  await assert.rejects(() => db.exec(journalTransferSql(editor, [conflict], true)), /Conflicting server record/);
  await db.exec('rollback');
  assert.deepEqual(await current(), transferred);
  assert.equal((await db.query('select * from public.production_event_history')).rows.length, 3);
  assert.equal(backup.history.length, 1);
});
