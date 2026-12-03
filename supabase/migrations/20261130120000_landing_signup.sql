-- 20261130120000_landing_signup.sql
--
-- Sign-ups that start on the marketing site's ad landing page
-- (returnkits.com/free-return). The page collects a work email, a company
-- name and terms acceptance; the landing-signup Edge Function stores them
-- here as a *pending* sign-up and sends the normal Supabase sign-in email.
-- Nothing becomes a company until the person has proved they own the inbox:
-- complete_landing_signup() runs as that signed-in user and hands over to
-- the existing create_company_and_admin(), so the free credit, HubSpot sync,
-- terms record and audit row all come from the one existing path.
--
-- Each submission is its own row and the emailed link names that row, so a
-- later submission for the same address can never change what an earlier
-- link creates. The row id is in the email; the survey token is only ever
-- given to the browser that submitted the form.
--
-- Not tenant-scoped: there is no company yet. Service_role only, no policies.

create table public.pending_signups (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(btrim(email)) and length(email) <= 254),
  company_name text not null check (length(btrim(company_name)) between 2 and 120),
  terms_version text not null check (length(terms_version) between 1 and 32),
  terms_accepted_at timestamptz not null default now(),
  attribution jsonb not null default '{}'::jsonb check (jsonb_typeof(attribution) = 'object'),
  survey_token_hash text not null,
  signup_reason text check (signup_reason in ('leaving', 'chasing', 'time', 'free', 'other')),
  leavers_per_month text check (leavers_per_month in ('0-1', '2-5', '5+')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  company_id uuid references public.companies(id) on delete set null
);
create index pending_signups_email_idx on public.pending_signups (email, created_at desc);
create index pending_signups_created_idx on public.pending_signups (created_at);

-- Rate limiting only. ip_hash is a keyed hash made by the Edge Function; the
-- address itself is never stored. Purged after 24 hours.
create table public.landing_signup_attempts (
  id bigint generated always as identity primary key,
  ip_hash text not null,
  email text not null,
  created_at timestamptz not null default now()
);
create index landing_signup_attempts_created_idx on public.landing_signup_attempts (created_at);

alter table public.pending_signups enable row level security;
alter table public.landing_signup_attempts enable row level security;
revoke all on public.pending_signups, public.landing_signup_attempts from public, anon, authenticated;
grant select, insert, update, delete on public.pending_signups, public.landing_signup_attempts to service_role;

create function public.start_landing_signup(
  p_email text,
  p_company_name text,
  p_terms_version text,
  p_attribution jsonb,
  p_ip_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_company text := regexp_replace(btrim(coalesce(p_company_name, '')), '\s+', ' ', 'g');
  v_domain text;
  v_attr jsonb;
  v_token text := encode(gen_random_bytes(24), 'hex');
  v_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not allowed';
  end if;

  if length(v_email) > 254 or v_email !~ '^[^@\s<>"]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_email');
  end if;
  if length(v_company) not between 2 and 120 or v_company ~ '[[:cntrl:]<>]' or v_company ~* 'https?:|www\.' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_company');
  end if;
  if nullif(btrim(coalesce(p_terms_version, '')), '') is null then
    return jsonb_build_object('ok', false, 'reason', 'terms_required');
  end if;

  v_domain := split_part(v_email, '@', 2);
  if exists (select 1 from public.blocked_email_domains where domain = v_domain) then
    return jsonb_build_object('ok', false, 'reason', 'not_a_work_email');
  end if;

  -- One at a time, so the counts below cannot be raced past.
  perform pg_advisory_xact_lock(hashtext('landing_signup'));
  if (select count(*) from public.landing_signup_attempts
        where email = v_email and created_at > now() - interval '1 hour') >= 3
     or (select count(*) from public.landing_signup_attempts
        where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 10
     or (select count(*) from public.landing_signup_attempts
        where created_at > now() - interval '1 day') >= 300 then
    return jsonb_build_object('ok', false, 'reason', 'too_many');
  end if;
  insert into public.landing_signup_attempts (ip_hash, email) values (coalesce(p_ip_hash, 'unknown'), v_email);

  select coalesce(jsonb_object_agg(key, left(value #>> '{}', 100)), '{}'::jsonb) into v_attr
  from jsonb_each(case when jsonb_typeof(p_attribution) = 'object' then p_attribution else '{}'::jsonb end)
  where key in ('utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'flow')
    and jsonb_typeof(value) = 'string';

  insert into public.pending_signups (email, company_name, terms_version, attribution, survey_token_hash)
  values (v_email, v_company, left(btrim(p_terms_version), 32), v_attr,
          encode(digest(v_token, 'sha256'), 'hex'))
  returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id, 'token', v_token, 'email', v_email);
end;
$$;

create function public.save_landing_survey(
  p_id uuid, p_token text, p_reason text, p_leavers text
)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not allowed';
  end if;
  if p_reason is not null and p_reason not in ('leaving', 'chasing', 'time', 'free', 'other') then return false; end if;
  if p_leavers is not null and p_leavers not in ('0-1', '2-5', '5+') then return false; end if;

  update public.pending_signups
  set signup_reason = coalesce(p_reason, signup_reason),
      leavers_per_month = coalesce(p_leavers, leavers_per_month)
  where id = p_id
    and survey_token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex')
    and created_at > now() - interval '1 day';
  return found;
end;
$$;

-- Called by the portal, as the signed-in person, after they press Confirm.
create function public.complete_landing_signup(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.pending_signups%rowtype;
  v_email text;
  v_confirmed timestamptz;
  v_company uuid;
begin
  if auth.uid() is null then
    raise exception 'Must be authenticated';
  end if;

  -- The lock makes a double press wait its turn, then see the first result.
  select lower(email), email_confirmed_at into v_email, v_confirmed
  from auth.users where id = auth.uid() for update;

  if exists (select 1 from public.users where id = auth.uid()) then
    return jsonb_build_object('status', 'already_member');
  end if;

  select * into v_row from public.pending_signups where id = p_id for update;
  -- Someone else's link and a link that never existed look the same.
  if not found or v_confirmed is null or v_row.email is distinct from v_email then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_row.completed_at is not null or v_row.created_at < now() - interval '30 days' then
    return jsonb_build_object('status', 'expired');
  end if;

  v_company := public.create_company_and_admin(
    v_row.company_name, split_part(v_email, '@', 2), v_row.terms_version);

  -- They agreed when they ticked the box, not when they opened the email.
  update public.companies set terms_accepted_at = v_row.terms_accepted_at where id = v_company;
  -- If they asked for the email again, the answers may be on an earlier row.
  update public.pending_signups p
  set completed_at = now(),
      company_id = v_company,
      signup_reason = coalesce(p.signup_reason, (
        select o.signup_reason from public.pending_signups o
        where o.email = v_email and o.signup_reason is not null order by o.created_at desc limit 1)),
      leavers_per_month = coalesce(p.leavers_per_month, (
        select o.leavers_per_month from public.pending_signups o
        where o.email = v_email and o.leavers_per_month is not null order by o.created_at desc limit 1))
  where p.id = p_id;

  return jsonb_build_object(
    'status', 'created',
    'company_id', v_company,
    'free_return', exists (select 1 from public.promotion_grants where company_id = v_company));
end;
$$;

create function public.purge_landing_signups()
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.landing_signup_attempts where created_at < now() - interval '24 hours';
  delete from public.pending_signups where completed_at is null and created_at < now() - interval '30 days';
$$;

revoke execute on function public.start_landing_signup(text, text, text, jsonb, text) from public, anon, authenticated;
revoke execute on function public.save_landing_survey(uuid, text, text, text) from public, anon, authenticated;
revoke execute on function public.purge_landing_signups() from public, anon, authenticated;
revoke execute on function public.complete_landing_signup(uuid) from public, anon;
grant execute on function public.start_landing_signup(text, text, text, jsonb, text) to service_role;
grant execute on function public.save_landing_survey(uuid, text, text, text) to service_role;
grant execute on function public.purge_landing_signups() to service_role;
grant execute on function public.complete_landing_signup(uuid) to authenticated;

-- complete_landing_signup is meant for signed-in users, like create_company_and_admin.
create or replace view public.internal_function_grant_leaks
with (security_invoker = true) as
select
  p.proname as routine_name,
  rp.grantee
from information_schema.routine_privileges rp
join pg_proc p on p.proname = rp.routine_name::name
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'::name
  and rp.routine_schema::name = 'public'::name
  and rp.privilege_type::text = 'EXECUTE'::text
  and rp.grantee::name = any (array['anon'::name, 'authenticated'::name, 'PUBLIC'::name])
  and p.prosecdef = true
  and not (
    rp.grantee::name = 'authenticated'::name
    and rp.routine_name::name = any (array[
      'create_order'::name, 'accept_invite'::name, 'confirm_received'::name,
      'create_bundle'::name, 'create_company_and_admin'::name,
      'complete_landing_signup'::name
    ])
  );
revoke all on public.internal_function_grant_leaks from anon, authenticated, public;
grant select on public.internal_function_grant_leaks to service_role;

select cron.schedule('landing-signup-purge-daily', '40 2 * * *', 'select public.purge_landing_signups();');
