-- Saba: delete every record and every staff login, to start again.
-- This cannot be undone. Run app/saba-setup.sql straight after it.
create temp table saba_old_logins as
  select id from auth.users where email like '%@staff.saba-pos.app';
do $$
begin
  if to_regclass('public.saba_staff') is not null then
    insert into saba_old_logins select user_id from public.saba_staff;
  end if;
end;
$$;
drop table if exists public.saba_sync, public.saba_counters, public.saba_staff, public.saba_setup cascade;
delete from auth.users where id in (select id from saba_old_logins);
drop table saba_old_logins;
