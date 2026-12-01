begin;

create schema production_events_private;
revoke all on schema production_events_private from public, anon, authenticated;

create table public.production_event_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('reader', 'editor')),
  display_name text not null check (char_length(btrim(display_name)) between 1 and 100)
);

create table public.production_events (
  id uuid primary key default gen_random_uuid(),
  event_date date not null check (event_date between date '1900-01-01' and date '9999-12-31'),
  category text not null check (category in (
    'organization', 'equipment_upgrade', 'technology', 'optimization', 'mothball', 'reactivation', 'other'
  )),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  lines integer[] not null default '{}' check (
    cardinality(lines) <= 64 and array_position(lines, null) is null and 0 < all(lines)
  ),
  description text not null check (char_length(btrim(description)) between 1 and 4000),
  expected_result text check (char_length(expected_result) <= 2000),
  archived boolean not null default false,
  revision integer not null,
  created_at timestamptz not null,
  created_by uuid not null,
  created_by_name text not null,
  updated_at timestamptz not null,
  updated_by uuid not null,
  updated_by_name text not null
);

create index production_events_date_idx on public.production_events (event_date desc, id);

create table public.production_event_history (
  event_id uuid not null references public.production_events(id),
  revision integer not null,
  action text not null check (action in ('create', 'edit', 'archive')),
  changed_at timestamptz not null,
  changed_by uuid not null,
  changed_by_name text not null,
  snapshot jsonb not null,
  primary key (event_id, revision)
);

alter table public.production_event_members enable row level security;
alter table public.production_events enable row level security;
alter table public.production_event_history enable row level security;

revoke all on public.production_event_members, public.production_events, public.production_event_history
  from public, anon, authenticated;
-- Public dashboard readers see active event content. Author metadata, archives and
-- revision history use the authenticated membership policies below.
grant select (id, event_date, category, title, lines, description, expected_result)
  on public.production_events to anon;
grant select on public.production_event_members, public.production_events, public.production_event_history to authenticated;
grant insert (id, event_date, category, title, lines, description, expected_result)
  on public.production_events to authenticated;
grant update (event_date, category, title, lines, description, expected_result, archived)
  on public.production_events to authenticated;

create policy production_event_own_membership on public.production_event_members
  for select to authenticated using (user_id = (select auth.uid()));
create policy production_event_public_read on public.production_events
  for select to anon using (not archived);
create policy production_event_read on public.production_events
  for select to authenticated using (exists (select 1 from public.production_event_members where user_id = (select auth.uid())));
create policy production_event_history_read on public.production_event_history
  for select to authenticated using (exists (select 1 from public.production_event_members where user_id = (select auth.uid())));
create policy production_event_create on public.production_events
  for insert to authenticated with check (
    not archived and exists (select 1 from public.production_event_members where user_id = (select auth.uid()) and role = 'editor')
  );
create policy production_event_edit on public.production_events
  for update to authenticated using (
    not archived and exists (select 1 from public.production_event_members where user_id = (select auth.uid()) and role = 'editor')
  ) with check (
    exists (select 1 from public.production_event_members where user_id = (select auth.uid()) and role = 'editor')
  );

create function production_events_private.stamp_event()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  new.updated_by := auth.uid();
  select display_name into strict new.updated_by_name
    from public.production_event_members where user_id = new.updated_by and role = 'editor';
  new.updated_at := pg_catalog.statement_timestamp();
  new.title := btrim(new.title);
  new.description := btrim(new.description);
  new.expected_result := nullif(btrim(new.expected_result), '');
  if new.lines is not null then
    new.lines := array(select distinct line from unnest(new.lines) as line order by line);
  end if;
  if tg_op = 'INSERT' then
    new.revision := 1;
    new.created_by := new.updated_by;
    new.created_by_name := new.updated_by_name;
    new.created_at := new.updated_at;
  else
    new.revision := old.revision + 1;
    if new.archived and (new.event_date, new.category, new.title, new.lines, new.description, new.expected_result)
      is distinct from (old.event_date, old.category, old.title, old.lines, old.description, old.expected_result) then
      raise exception 'Archive cannot change event details';
    end if;
  end if;
  return new;
end;
$$;

-- Only the private trigger can insert audit rows. Browser roles lack audit write grants.
create function production_events_private.audit_event()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.production_event_history
    (event_id, revision, action, changed_at, changed_by, changed_by_name, snapshot)
  values (new.id, new.revision,
    case when tg_op = 'INSERT' then 'create' when new.archived then 'archive' else 'edit' end,
    new.updated_at, new.updated_by, new.updated_by_name, pg_catalog.to_jsonb(new));
  return null;
end;
$$;

revoke all on function production_events_private.stamp_event() from public, anon, authenticated;
revoke all on function production_events_private.audit_event() from public, anon, authenticated;

create trigger production_event_stamp before insert or update on public.production_events
  for each row execute function production_events_private.stamp_event();
create trigger production_event_audit after insert or update on public.production_events
  for each row execute function production_events_private.audit_event();

commit;
