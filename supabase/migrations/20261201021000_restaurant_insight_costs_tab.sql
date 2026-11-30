-- Additional screen-entry check, not a replacement for existing billing API authorization.
-- Install in one transaction. Provision the salted bcrypt verifier privately; no default.
create schema restaurant_insight_costs_private;
revoke all on schema restaurant_insight_costs_private from public, anon, authenticated, service_role;
create table restaurant_insight_costs_private.config (
  singleton boolean primary key default true check (singleton),
  verifier text not null check (verifier ~ '^\$2a\$(0[6-9]|1[0-4])\$[./A-Za-z0-9]{53}$')
);
create table restaurant_insight_costs_private.attempts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  window_start timestamptz not null,
  failures smallint not null check (failures between 0 and 5)
);
revoke all on all tables in schema restaurant_insight_costs_private from public, anon, authenticated, service_role;

create function public.restaurant_insight_verify_costs_tab(p_password text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  actor uuid := (select auth.uid());
  digest text;
  since timestamptz;
  checked_at timestamptz;
  failed smallint;
  ok boolean;
begin
  if actor is null or p_password is null or octet_length(p_password) not between 1 and 72 then return false; end if;
  select verifier into digest from restaurant_insight_costs_private.config where singleton;
  if digest is null then return false; end if;
  insert into restaurant_insight_costs_private.attempts values(actor,clock_timestamp(),0)
    on conflict (user_id) do nothing;
  select window_start, failures into since,failed from restaurant_insight_costs_private.attempts
    where user_id=actor for update;
  checked_at := clock_timestamp();
  if since <= checked_at - interval '1 minute' or failed = 0 then since := checked_at; failed := 0; end if;
  if failed >= 5 then return false; end if;
  ok := extensions.crypt(p_password,digest) = digest;
  update restaurant_insight_costs_private.attempts set window_start=since,
    failures=case when ok then 0 else failed+1 end where user_id=actor;
  return ok;
end;
$$;
revoke all on function public.restaurant_insight_verify_costs_tab(text) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_verify_costs_tab(text) to authenticated;
notify pgrst, 'reload schema';
