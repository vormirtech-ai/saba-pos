-- Saba: shared database setup. Paste into the Supabase SQL editor and run it.
-- It is safe to run again at any time: it changes nothing and loses nothing.
-- In Supabase, also turn off Authentication > Sign In / Providers > Email >
-- "Confirm email": staff log in with a login ID, not a real mailbox.

create table if not exists public.saba_sync (
  kind       text        not null,
  ref        text        not null,
  payload    jsonb       not null default '{}'::jsonb,
  deleted    boolean     not null default false,
  updated_at timestamptz not null default now(),
  primary key (kind, ref)
);
create index if not exists saba_sync_changed_idx on public.saba_sync (updated_at, kind, ref);

-- The database sets the time, so a till with the wrong date cannot hide work.
-- Every phone can change an order, so an order only moves forward: a copy no
-- newer than the saved one is turned away, and the saved one is marked changed
-- so that the phone that sent the old copy reads it again.
-- What each role may write, so that nobody can change by hand, with their own
-- login, what their screens do not let them change: the menu, prices,
-- settings, discounts, staff and Day End are for the Admin (and the manager for
-- the menu and stock), money for those who bill. Keep it in step with ROLES and
-- COMMAND_PERMISSIONS in app/src/shared/config.js.
create or replace function public.saba_may_write(p_role text, p_kind text) returns boolean
language sql immutable set search_path = '' as $$
  select case
    when p_role = 'owner' then p_kind in ('orders', 'ledger', 'cash', 'days', 'audit', 'stockMoves', 'feedback',
      'settings', 'areas', 'tables', 'groups', 'categories', 'items', 'addonGroups', 'discounts', 'offers',
      'customers', 'reservations', 'materials', 'recipes', 'attendance', 'users')
    when p_role = 'manager' then p_kind in ('orders', 'ledger', 'cash', 'audit', 'stockMoves', 'feedback',
      'areas', 'tables', 'groups', 'categories', 'items', 'addonGroups',
      'customers', 'reservations', 'materials', 'recipes', 'attendance')
    when p_role = 'biller' then p_kind in ('orders', 'ledger', 'cash', 'audit', 'stockMoves', 'feedback',
      'customers', 'reservations', 'attendance')
    when p_role = 'captain' then p_kind in ('orders', 'ledger', 'audit', 'stockMoves', 'feedback',
      'customers', 'reservations', 'attendance')
    when p_role = 'waiter' then p_kind in ('orders', 'audit', 'stockMoves', 'customers', 'attendance')
    when p_role in ('kitchen', 'delivery') then p_kind in ('orders', 'audit', 'stockMoves', 'attendance')
    else false
  end;
$$;

create or replace function public.saba_touch() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- Active staff writing what their role may not are quietly turned away, so
  -- one stray row never holds up the rest of what a phone sends. Anybody else
  -- is refused outright by the row-level security below. The SQL editor and
  -- "Reset all bills" (no phone's token, or the Admin's) pass.
  if auth.uid() is not null and public.saba_my_role() is not null
     and not public.saba_may_write(public.saba_my_role(), new.kind) then
    return null;
  end if;
  if length(new.ref) > 200 or octet_length(new.payload::text) > 1000000 then
    raise exception 'that record is too big';
  end if;
  -- The audit trail cannot be rewritten or deleted, only added to.
  if tg_op = 'UPDATE' and new.kind = 'audit' and (new.deleted or new.payload is distinct from old.payload) then
    return null;
  end if;
  new.updated_at = clock_timestamp();
  -- A bill wiped by "Reset all bills" stays wiped, whatever a phone that
  -- missed the reset sends. Nothing else ever deletes these kinds.
  if tg_op = 'UPDATE' and old.deleted and not new.deleted
     and new.kind in ('orders', 'ledger', 'cash', 'days', 'stockMoves') then
    new.payload = old.payload;
    new.deleted = true;
  end if;
  if tg_op = 'UPDATE' and new.kind = 'orders' and not old.deleted and not new.deleted
     and coalesce((new.payload->>'rev')::bigint, 0) <= coalesce((old.payload->>'rev')::bigint, 0)
     and new.payload is distinct from old.payload then
    new.payload = old.payload;
  end if;
  return new;
end;
$$;

drop trigger if exists saba_sync_touch on public.saba_sync;
create trigger saba_sync_touch before insert or update on public.saba_sync
  for each row execute function public.saba_touch();

create table if not exists public.saba_counters (
  key   text   primary key,
  value bigint not null default 0
);

-- Reserves p_count invoice numbers above p_floor and returns the first one.
-- With p_count = 0 it reserves nothing and returns the last number used.
create or replace function public.saba_next_no(p_count integer, p_floor bigint)
returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  last bigint;
begin
  if p_count < 0 or p_count > 100 or p_floor < 0 or p_floor > 1000000000 then
    raise exception 'invalid request';
  end if;
  insert into public.saba_counters as c (key, value)
  values ('invoice', p_floor + p_count)
  on conflict (key) do update set value = greatest(c.value, p_floor) + p_count
  returning value into last;
  if p_count = 0 then
    return last;
  end if;
  return last - p_count + 1;
end;
$$;

-- Staff logins. Supabase keeps each person's password (auth.users); this says
-- who they are in Saba and what they may do. Only the Admin may change it.
create table if not exists public.saba_staff (
  user_id    uuid        primary key references auth.users (id) on delete cascade,
  login      text        not null unique,
  saba_id    text        not null unique,
  name       text        not null,
  role       text        not null check (role in ('owner', 'manager', 'biller', 'captain', 'waiter', 'kitchen', 'delivery')),
  active     boolean     not null default true,
  updated_at timestamptz not null default now()
);

-- The signed-in person's role, or null if they are not active staff.
create or replace function public.saba_my_role() returns text
language sql stable security definer set search_path = '' as $$
  select role from public.saba_staff where user_id = auth.uid() and active;
$$;

-- The setup code. Only somebody who ran this SQL has seen it, so nobody else
-- can claim the restaurant in the moments before the Admin does.
create table if not exists public.saba_setup (
  id   boolean primary key default true check (id),
  code text    not null default upper(encode(extensions.gen_random_bytes(4), 'hex'))
);
insert into public.saba_setup (id) values (true) on conflict (id) do nothing;

-- Lets the sign-in page offer "Set up the restaurant" only once.
create or replace function public.saba_is_started() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.saba_staff);
$$;

-- The first person to sign up becomes the Admin, and only while there is no staff.
drop function if exists public.saba_start(text, text);
create or replace function public.saba_start(p_login text, p_name text, p_code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  if upper(trim(coalesce(p_code, ''))) is distinct from (select code from public.saba_setup) then
    raise exception 'the setup code is not right';
  end if;
  lock table public.saba_staff in exclusive mode;
  if exists (select 1 from public.saba_staff) then
    raise exception 'this restaurant is already set up';
  end if;
  insert into public.saba_staff (user_id, login, saba_id, name, role)
  values (auth.uid(), lower(p_login), 'usr-owner', left(coalesce(nullif(trim(p_name), ''), 'Admin'), 40), 'owner');
end;
$$;

-- The Admin sets a new password for somebody who has forgotten theirs.
create or replace function public.saba_set_password(p_user uuid, p_password text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.saba_my_role() is distinct from 'owner' then raise exception 'only the Admin can do that'; end if;
  if length(coalesce(p_password, '')) < 8 then raise exception 'the password is too short'; end if;
  if not exists (select 1 from public.saba_staff where user_id = p_user) then raise exception 'no such staff'; end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf')), updated_at = now()
   where id = p_user;
end;
$$;

-- There must always be an active Admin, or nobody could manage the staff.
create or replace function public.saba_keep_admin() returns trigger
language plpgsql set search_path = '' as $$
declare
  leaving boolean;
begin
  if tg_op = 'DELETE' then
    leaving := old.role = 'owner' and old.active;
  else
    new.updated_at := clock_timestamp();
    leaving := old.role = 'owner' and old.active and (new.role <> 'owner' or not new.active);
  end if;
  if leaving and not exists (
    select 1 from public.saba_staff where role = 'owner' and active and user_id <> old.user_id
  ) then
    raise exception 'at least one active Admin is needed';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists saba_staff_keep_admin on public.saba_staff;
create trigger saba_staff_keep_admin before update or delete on public.saba_staff
  for each row execute function public.saba_keep_admin();

-- Numbers, too, are for staff only.
create or replace function public.saba_next_no_for_staff(p_count integer, p_floor bigint)
returns bigint
language plpgsql security definer set search_path = '' as $$
begin
  if public.saba_my_role() is null then raise exception 'sign in first'; end if;
  return public.saba_next_no(p_count, p_floor);
end;
$$;

-- How many times the bills have been reset. Every phone asks before it sends
-- anything, so one that missed a reset clears its own old bills first.
create or replace function public.saba_reset_no() returns bigint
language sql stable security definer set search_path = '' as $$
  select case when public.saba_my_role() is null then null
    else coalesce((select value from public.saba_counters where key = 'bills_reset'), 0) end;
$$;

-- "Reset all bills": only the Admin, and only with their own password, checked
-- here. Every bill with its KOTs and payments, customers' dues, wallets and
-- points, the cash drawer, closed days and the stock that sales used are
-- wiped, and bill numbers start again at 1. The menu, tables, staff, settings,
-- customers, purchases and the audit trail stay. Keep the list in step with
-- BILL_KINDS in app/src/shared/config.js.
create or replace function public.saba_reset_bills(p_password text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  next_no bigint;
begin
  if public.saba_my_role() is distinct from 'owner' then raise exception 'only the Admin can do that'; end if;
  if not exists (
    select 1 from auth.users
     where id = auth.uid() and encrypted_password is not null
       and encrypted_password = extensions.crypt(coalesce(p_password, ''), encrypted_password)
  ) then
    raise exception 'that password is not right';
  end if;
  update public.saba_sync set payload = '{}'::jsonb, deleted = true
   where not deleted
     and (kind in ('orders', 'ledger', 'cash', 'days') or (kind = 'stockMoves' and payload ? 'orderId'));
  insert into public.saba_counters as c (key, value) values ('invoice', 0)
  on conflict (key) do update set value = 0;
  insert into public.saba_counters as c (key, value) values ('bills_reset', 1)
  on conflict (key) do update set value = c.value + 1
  returning value into next_no;
  return next_no;
end;
$$;

-- Only signed-in, active staff can read or change anything. The anon key that
-- the web page carries opens nothing by itself. Nobody can delete records or
-- edit the counter directly.
alter table public.saba_sync enable row level security;
alter table public.saba_counters enable row level security;
alter table public.saba_staff enable row level security;
alter table public.saba_setup enable row level security;

drop policy if exists "saba app access" on public.saba_sync;
drop policy if exists "saba staff only" on public.saba_sync;
create policy "saba staff only" on public.saba_sync
  for all to authenticated using (public.saba_my_role() is not null) with check (public.saba_my_role() is not null);

drop policy if exists "saba see staff" on public.saba_staff;
create policy "saba see staff" on public.saba_staff
  for select to authenticated using (user_id = auth.uid() or public.saba_my_role() = 'owner');
drop policy if exists "saba admin adds staff" on public.saba_staff;
create policy "saba admin adds staff" on public.saba_staff
  for insert to authenticated with check (public.saba_my_role() = 'owner' and saba_id <> 'usr-owner');
drop policy if exists "saba admin changes staff" on public.saba_staff;
create policy "saba admin changes staff" on public.saba_staff
  for update to authenticated using (public.saba_my_role() = 'owner') with check (public.saba_my_role() = 'owner');
drop policy if exists "saba admin removes staff" on public.saba_staff;
create policy "saba admin removes staff" on public.saba_staff
  for delete to authenticated using (public.saba_my_role() = 'owner');

revoke all on public.saba_sync, public.saba_counters, public.saba_staff, public.saba_setup from anon, authenticated, public;
revoke all on function public.saba_next_no(integer, bigint) from public, anon, authenticated;
revoke all on function public.saba_next_no_for_staff(integer, bigint) from public;
revoke all on function public.saba_my_role() from public;
revoke all on function public.saba_is_started() from public;
revoke all on function public.saba_start(text, text, text) from public;
revoke all on function public.saba_set_password(uuid, text) from public;
revoke all on function public.saba_reset_no() from public;
revoke all on function public.saba_reset_bills(text) from public;
revoke all on function public.saba_may_write(text, text) from public, anon;
grant execute on function public.saba_may_write(text, text) to authenticated; -- the trigger runs as the phone
grant usage on schema public to anon, authenticated;
grant select, insert, update on public.saba_sync to authenticated;
grant select, insert, update, delete on public.saba_staff to authenticated;
grant execute on function public.saba_next_no_for_staff(integer, bigint) to authenticated;
grant execute on function public.saba_my_role() to authenticated;
grant execute on function public.saba_start(text, text, text) to authenticated;
grant execute on function public.saba_set_password(uuid, text) to authenticated;
grant execute on function public.saba_is_started() to anon, authenticated;
grant execute on function public.saba_reset_no() to authenticated;
grant execute on function public.saba_reset_bills(text) to authenticated;

-- Supabase remembers the old layout for a while unless it is told to look again.
notify pgrst, 'reload schema';

-- Shown below the SQL editor once this has run. You need it once, on the
-- first phone, to set up the restaurant.
select code as "Your setup code" from public.saba_setup;
