begin;

create table public.operator_dust_bags (
  id uuid primary key,
  operator_session_id uuid not null,
  shift_key text not null check (shift_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\|(ДЕНЬ|НОЧЬ)$'),
  line_number integer not null check (line_number > 0),
  batch_id uuid,
  weighed_at timestamptz not null,
  imported boolean not null default false,
  weight_grams integer not null check (weight_grams > 0),
  revision integer not null check (revision > 0),
  mutation_id uuid not null
);

create index operator_dust_bags_session_idx on public.operator_dust_bags (operator_session_id, id);
create index operator_dust_bags_shift_idx on public.operator_dust_bags (shift_key, line_number);
create index operator_dust_bags_batch_idx on public.operator_dust_bags (batch_id) where batch_id is not null;

alter table public.operator_dust_bags enable row level security;
revoke all on public.operator_dust_bags from public, anon, authenticated;
-- The existing operator PIN does not issue a Supabase identity. These are
-- the same shared workshop roles as shift_reports, with no delete grant.
grant select, insert on public.operator_dust_bags to anon, authenticated;
grant update (weight_grams, revision, mutation_id) on public.operator_dust_bags to anon, authenticated;
create policy dust_bags_read on public.operator_dust_bags for select to anon, authenticated using (true);
create policy dust_bags_insert on public.operator_dust_bags for insert to anon, authenticated with check (true);
create policy dust_bags_correct on public.operator_dust_bags for update to anon, authenticated using (true) with check (true);

create function public.save_operator_dust_bag(p_bag jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  bag public.operator_dust_bags;
  saved public.operator_dust_bags;
begin
  bag := pg_catalog.jsonb_populate_record(null::public.operator_dust_bags, p_bag);

  -- Serialize with record_operator_production's snapshot for the session.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(bag.operator_session_id::text, 1));
  insert into public.operator_dust_bags as current_bag
    (id, operator_session_id, shift_key, line_number, batch_id, weighed_at, imported, weight_grams, revision, mutation_id)
  values
    (bag.id, bag.operator_session_id, bag.shift_key, bag.line_number, bag.batch_id, bag.weighed_at,
      coalesce(bag.imported, false), bag.weight_grams, bag.revision, bag.mutation_id)
  on conflict (id) do update set
    weight_grams = excluded.weight_grams,
    revision = excluded.revision,
    mutation_id = excluded.mutation_id
  where (current_bag.revision, current_bag.mutation_id) < (excluded.revision, excluded.mutation_id)
    and current_bag.operator_session_id = excluded.operator_session_id
    and current_bag.shift_key = excluded.shift_key
    and current_bag.line_number = excluded.line_number
    and current_bag.batch_id is not distinct from excluded.batch_id
    and current_bag.weighed_at = excluded.weighed_at
    and current_bag.imported = excluded.imported;

  select * into strict saved from public.operator_dust_bags where id = bag.id;
  if (saved.operator_session_id, saved.shift_key, saved.line_number, saved.batch_id, saved.weighed_at, saved.imported)
    is distinct from (bag.operator_session_id, bag.shift_key, bag.line_number, bag.batch_id, bag.weighed_at, coalesce(bag.imported, false)) then
    raise exception 'primatek_dust_bag_identity_conflict';
  end if;
  return pg_catalog.to_jsonb(saved);
end;
$$;

revoke all on function public.save_operator_dust_bag(jsonb) from public;
grant execute on function public.save_operator_dust_bag(jsonb) to anon, authenticated;

create view public.operator_dust_shift_totals with (security_invoker = true) as
select shift_key, line_number, operator_session_id, sum(weight_grams) / 1000.0 as dust_kg
from public.operator_dust_bags
group by shift_key, line_number, operator_session_id;

create view public.operator_dust_batch_totals with (security_invoker = true) as
select batch_id, sum(weight_grams) / 1000.0 as dust_kg
from public.operator_dust_bags
where batch_id is not null
group by batch_id;

revoke all on public.operator_dust_shift_totals, public.operator_dust_batch_totals from public, anon, authenticated;
grant select on public.operator_dust_shift_totals, public.operator_dust_batch_totals to anon, authenticated;

-- Preserve the historical meaning of dust_kg (a production-event delta).
-- Store the total of weighed bags separately when a shift is handed over.
alter table public.shift_reports add column dust_bags_kg numeric;

create function public.snapshot_operator_shift_dust()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  select totals.dust_kg into new.dust_bags_kg
  from public.operator_dust_shift_totals totals
  where totals.operator_session_id = new.operator_session_id
    and totals.shift_key = new.shift_key and totals.line_number = new.line_number;
  return new;
end;
$$;

revoke all on function public.snapshot_operator_shift_dust() from public, anon, authenticated;

create trigger snapshot_operator_shift_dust
before insert on public.shift_reports
for each row
when (new.event_type = 'SHIFT_CLOSE' and new.operator_session_id is not null)
execute function public.snapshot_operator_shift_dust();

commit;
