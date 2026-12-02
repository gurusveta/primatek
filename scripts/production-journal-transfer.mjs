import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const categories = new Set(['organization', 'equipment_upgrade', 'technology', 'optimization', 'mothball', 'reactivation', 'other']);

export function journalTransferSql(editor, backups, commit = false) {
  if (typeof editor !== 'string' || !uuid.test(editor)) throw new Error('Укажите UUID редактора журнала.');
  const events = new Map();
  for (const backup of backups) {
    if (backup?.version !== 1 || !Array.isArray(backup.events) || !Array.isArray(backup.history)) {
      throw new Error('Требуется полная резервная копия журнала версии 1.');
    }
    for (const row of backup.events) {
      if (typeof row?.id !== 'string' || !uuid.test(row.id) || typeof row.archived !== 'boolean' || !categories.has(row.category) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(row.event_date) || !Array.isArray(row.lines) || row.lines.length > 64 ||
          !row.lines.every(line => Number.isInteger(line) && line > 0 && line <= 2147483647) ||
          typeof row.title !== 'string' || typeof row.description !== 'string' ||
          (row.expected_result != null && typeof row.expected_result !== 'string')) {
        throw new Error('В копии есть мероприятие с некорректными полями.');
      }
      const payload = {
        id: row.id.toLowerCase(), event_date: row.event_date, category: row.category, title: row.title.trim(),
        lines: [...new Set(row.lines)].sort((a, b) => a - b), description: row.description.trim(),
        expected_result: row.expected_result?.trim() || null, archived: row.archived
      };
      const previous = events.get(payload.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(payload)) {
        throw new Error('Копии расходятся по мероприятию ' + payload.id + '. Сверьте версии перед переносом.');
      }
      events.set(payload.id, payload);
    }
  }
  if (!events.size) throw new Error('В копиях нет мероприятий для переноса.');
  const payload = JSON.stringify([...events.values()]);
  let delimiter = '$backup$';
  while (payload.includes(delimiter)) delimiter = delimiter.replace(/\$$/, 'x$');

  return `begin;
create temp table journal_import on commit drop as
  select * from jsonb_to_recordset(${delimiter}${payload}${delimiter}::jsonb) as r(
    id uuid, event_date date, category text, title text, lines integer[],
    description text, expected_result text, archived boolean
  );
grant select on journal_import to authenticated;
lock table public.production_events in share row exclusive mode;
set local role authenticated;
select set_config('request.jwt.claim.sub', '${editor}', true);
select set_config('request.jwt.claims', '{"sub":"${editor}","role":"authenticated"}', true);
do $transfer$
begin
  if not exists (select 1 from public.production_event_members where user_id = auth.uid() and role = 'editor') then
    raise exception 'Journal editor membership is required';
  end if;
  if exists (
    select 1 from journal_import i join public.production_events e using (id)
    where (i.event_date,i.category,i.title,i.lines,i.description,i.expected_result,i.archived)
      is distinct from (e.event_date,e.category,e.title,e.lines,e.description,e.expected_result,e.archived)
  ) then
    raise exception 'Conflicting server record; no records imported';
  end if;
end;
$transfer$;
with installed as (
  insert into public.production_events (id,event_date,category,title,lines,description,expected_result)
  select i.id,i.event_date,i.category,i.title,i.lines,i.description,i.expected_result
  from journal_import i where not exists (select 1 from public.production_events e where e.id = i.id)
  order by i.id
  returning id
)
select count(*) as inserted from installed;

update public.production_events e set archived = true
from journal_import i where e.id = i.id and i.archived and not e.archived;

do $verify$
begin
  if exists (
    select 1 from journal_import i left join public.production_events e using (id)
    where e.id is null or (i.event_date,i.category,i.title,i.lines,i.description,i.expected_result,i.archived)
      is distinct from (e.event_date,e.category,e.title,e.lines,e.description,e.expected_result,e.archived)
  ) then
    raise exception 'Verification failed; no records imported';
  end if;
end;
$verify$;
select count(*) as verified from journal_import;
${commit ? 'commit' : 'rollback'};
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [editor, ...args] = process.argv.slice(2);
  const commit = args[0] === '--commit';
  const paths = commit ? args.slice(1) : args;
  try {
    process.stdout.write(journalTransferSql(editor, paths.map(path => JSON.parse(readFileSync(path, 'utf8'))), commit));
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
