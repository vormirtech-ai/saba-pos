-- After running the setup again: nothing lost, nobody's access changed.
\set ON_ERROR_STOP on
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
begin
  if (select payload->>'n' from public.saba_sync where kind = 'items' and ref = 'a') is distinct from '2' then
    raise exception 'running the setup again lost a record';
  end if;
  if public.saba_next_no_for_staff(1, 0) <> 103 then
    raise exception 'running the setup again changed the numbering';
  end if;
  if public.saba_my_role() <> 'owner' or (select count(*) from public.saba_staff) <> 2 then
    raise exception 'running the setup again changed the staff';
  end if;
  if (select active from public.saba_staff where saba_id = 'usr-ravi') then
    raise exception 'running the setup again switched a login back on';
  end if;
end;
$$;
reset role;

-- "Reset all bills": only the Admin, only with their own password, and only bills.
update auth.users set encrypted_password = extensions.crypt('admin-secret', extensions.gen_salt('bf'))
 where email = 'admin@test';
set role anon;
do $$
declare
  refused boolean := false;
begin
  begin perform public.saba_reset_bills('admin-secret'); exception when insufficient_privilege then refused := true; end;
  if not refused then raise exception 'anon must not reset bills'; end if;
end;
$$;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update public.saba_staff set active = true where saba_id = 'usr-ravi';
insert into public.saba_sync (kind, ref, payload) values
  ('ledger', 'l1', '{"id":"l1","paise":500}'), ('cash', 'c1', '{"id":"c1"}'), ('days', 'd1', '{"id":"d1"}'),
  ('stockMoves', 's1', '{"id":"s1","orderId":"o1"}'), ('stockMoves', 's2', '{"id":"s2","type":"PURCHASE"}'),
  ('customers', 'k1', '{"id":"k1"}');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$
declare
  refused boolean := false;
begin
  if public.saba_reset_no() <> 0 then raise exception 'no reset has happened yet'; end if;
  begin perform public.saba_reset_bills('admin-secret'); exception when others then refused := true; end;
  if not refused then raise exception 'staff must not reset bills, even with the Admin''s password'; end if;
end;
$$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
  refused boolean := false;
begin
  begin perform public.saba_reset_bills('wrong'); exception when others then refused := true; end;
  if not refused then raise exception 'a wrong password must be refused'; end if;
  if (select count(*) from public.saba_sync where deleted) <> 0 then raise exception 'a refused reset must change nothing'; end if;

  if public.saba_reset_bills('admin-secret') <> 1 then raise exception 'the first reset must be number 1'; end if;
  if exists (select 1 from public.saba_sync where kind in ('orders', 'ledger', 'cash', 'days') and (not deleted or payload <> '{}'::jsonb)) then
    raise exception 'every bill must be wiped, leaving nothing of it';
  end if;
  if not (select deleted from public.saba_sync where ref = 's1') or (select deleted from public.saba_sync where ref = 's2') then
    raise exception 'only the stock that sales used must go';
  end if;
  if (select count(*) from public.saba_sync where kind in ('items', 'customers') and not deleted) <> 2 then
    raise exception 'the menu and customers must stay';
  end if;
  if (select count(*) from public.saba_staff) <> 2 then raise exception 'the staff must stay'; end if;
  if public.saba_next_no_for_staff(1, 0) <> 1 then raise exception 'bill numbers must start again at 1'; end if;
  if public.saba_reset_no() <> 1 then raise exception 'phones must be able to see the reset'; end if;

  -- A phone that missed the reset cannot bring a bill back; new bills save as ever.
  insert into public.saba_sync (kind, ref, payload) values ('orders', 'o9', '{"id":"o9","rev":50}')
  on conflict (kind, ref) do update set payload = excluded.payload, deleted = excluded.deleted;
  if not (select deleted from public.saba_sync where ref = 'o9') then raise exception 'a wiped bill must stay wiped'; end if;
  insert into public.saba_sync (kind, ref, payload) values ('orders', 'o30', '{"id":"o30","rev":1}');
  if (select deleted from public.saba_sync where ref = 'o30') then raise exception 'a new bill must be saved'; end if;
end;
$$;
reset role;
