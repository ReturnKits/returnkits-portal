-- ============================================================================
-- Bundle ordering from the portal (20261116).
--
-- Bundles existed in the schema since Phase 2 (bundles table, BND references,
-- create_bundle(), create_order(p_bundle_id)), checkout already accepts many
-- order ids in one Stripe session, record_stripe_payment() already pays many
-- orders under one invoice, and send-order-email already renders one
-- confirmation per bundle. What was missing:
--
--   1. A way to create several orders as one bundle in one transaction.
--      Calling create_bundle() then create_order() N times from the browser
--      would leave a half-made bundle of pending orders if item 3 of 5 failed
--      validation. create_bundle_order() does it all or nothing.
--
--   2. One confirmation email per bundle, not one per order. The paid trigger
--      fires once per order row; each send-order-email call checks
--      communication_log and then sends, so N orders paid in the same
--      record_stripe_payment() UPDATE could race and send up to N copies.
--      Now only the first order (lowest id) of each bundle paid in the same
--      payment (same invoice_id) fires the email. AFTER ROW triggers run at
--      the end of the statement, so every sibling is already 'paid' when this
--      check runs.
--
--   3. Orders created already paid (credit redemption, the free laptop
--      return, credit + paid cover) never got a confirmation: the trigger was
--      AFTER UPDATE only. Hosted on 20261116: 2 of 9 credit-paid orders had
--      one. Adds the matching AFTER INSERT trigger.
--
-- Scope agreed with the user 20261116: a bundle can mix kit types, employees,
-- service types and Enhanced Cover per kit; bundles are card-only (credits and
-- the free laptop return stay on single orders), paid in one Stripe checkout.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. create_bundle_order(p_items jsonb)
--
-- SECURITY INVOKER on purpose: it runs as the signed-in user and only calls
-- create_bundle() and create_order(), which that user can already call
-- directly. It grants no new privilege; every tenant/validation rule stays in
-- create_order(). Not on internal_function_grant_leaks' radar (that view only
-- lists SECURITY DEFINER functions).
--
-- p_items: a JSON array of 2-50 objects. Keys (all optional except the first
-- two): kit_type_id, service_type, employee_id, employee_name, employee_email,
-- employee_address_line1, employee_address_line2, employee_city,
-- employee_postcode, employee_country, return_address_id, device_reference,
-- leaver_last_day (YYYY-MM-DD), cover_tier_id, notify_employee (boolean).
-- pay_with_credit is rejected: bundles are paid by card.
--
-- Returns {bundle_id, bundle_reference, order_ids[]} in item order.
-- ---------------------------------------------------------------------------
create or replace function public.create_bundle_order(p_items jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_count integer;
  v_bundle_id uuid;
  v_bundle_ref text;
  v_order_id uuid;
  v_order_ids uuid[] := '{}';
  v_item jsonb;
  v_index integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'A bundle needs a list of kits';
  end if;

  v_count := jsonb_array_length(p_items);
  if v_count < 2 then
    raise exception 'A bundle needs at least 2 kits — place a single kit as a normal order';
  end if;
  if v_count > 50 then
    raise exception 'A bundle can hold at most 50 kits';
  end if;

  v_bundle_id := public.create_bundle();

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    v_index := v_index + 1;

    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Kit % in the bundle is not valid', v_index;
    end if;

    if coalesce((v_item ->> 'pay_with_credit')::boolean, false) then
      raise exception 'Kit %: bundles are paid by card — credits can only be used on a single order', v_index;
    end if;

    begin
      v_order_id := public.create_order(
        p_kit_type_id            => v_item ->> 'kit_type_id',
        p_service_type           => v_item ->> 'service_type',
        p_employee_id            => nullif(v_item ->> 'employee_id', '')::uuid,
        p_return_address_id      => nullif(v_item ->> 'return_address_id', '')::uuid,
        p_device_reference       => nullif(btrim(v_item ->> 'device_reference'), ''),
        p_leaver_last_day        => nullif(v_item ->> 'leaver_last_day', '')::date,
        p_bundle_id              => v_bundle_id,
        p_cover_tier_id          => nullif(v_item ->> 'cover_tier_id', ''),
        p_pay_with_credit        => false,
        p_notify_employee        => coalesce((v_item ->> 'notify_employee')::boolean, false),
        p_employee_name          => nullif(btrim(v_item ->> 'employee_name'), ''),
        p_employee_email         => nullif(btrim(v_item ->> 'employee_email'), ''),
        p_employee_address_line1 => nullif(btrim(v_item ->> 'employee_address_line1'), ''),
        p_employee_address_line2 => nullif(btrim(v_item ->> 'employee_address_line2'), ''),
        p_employee_city          => nullif(btrim(v_item ->> 'employee_city'), ''),
        p_employee_postcode      => nullif(btrim(v_item ->> 'employee_postcode'), ''),
        p_employee_country       => nullif(btrim(v_item ->> 'employee_country'), '')
      );
    exception when others then
      -- Re-raise with the kit number so the customer knows which row to fix.
      -- The whole function (bundle + any earlier orders) rolls back.
      raise exception 'Kit %: %', v_index, sqlerrm using errcode = sqlstate;
    end;

    v_order_ids := v_order_ids || v_order_id;
  end loop;

  select reference into v_bundle_ref from public.bundles where id = v_bundle_id;

  return jsonb_build_object(
    'bundle_id', v_bundle_id,
    'bundle_reference', v_bundle_ref,
    'order_ids', to_jsonb(v_order_ids)
  );
end;
$$;

revoke all on function public.create_bundle_order(jsonb) from public, anon;
grant execute on function public.create_bundle_order(jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. One confirmation per bundle payment (AFTER UPDATE trigger).
-- Same signature, so grants carry over; re-applied anyway per this project's
-- CREATE OR REPLACE discipline (hosted had postgres + service_role only).
-- ---------------------------------------------------------------------------
create or replace function public.on_order_paid_send_confirmation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.payment_status = 'paid' and (old.payment_status is distinct from 'paid') then
    -- Bundled orders paid together: only the lowest-id order sends. The email
    -- itself lists every order in the bundle.
    if new.bundle_id is not null and exists (
      select 1
      from public.orders o
      where o.bundle_id = new.bundle_id
        and o.id < new.id
        and o.payment_status = 'paid'
        and o.invoice_id is not distinct from new.invoice_id
    ) then
      return new;
    end if;

    perform public.trigger_send_order_email(new.id, 'order_confirmation');
  end if;
  return new;
end;
$$;

revoke execute on function public.on_order_paid_send_confirmation() from public, anon, authenticated;
grant execute on function public.on_order_paid_send_confirmation() to service_role;

-- ---------------------------------------------------------------------------
-- 3. Orders created already paid get their confirmation too (AFTER INSERT).
-- Bundles are card-only, so an order inserted as 'paid' is never bundled
-- today; send-order-email's own dedupe covers it if that ever changes.
-- ---------------------------------------------------------------------------
create or replace function public.on_order_inserted_paid_send_confirmation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.payment_status = 'paid' then
    perform public.trigger_send_order_email(new.id, 'order_confirmation');
  end if;
  return new;
end;
$$;

revoke execute on function public.on_order_inserted_paid_send_confirmation() from public, anon, authenticated;
grant execute on function public.on_order_inserted_paid_send_confirmation() to service_role;

drop trigger if exists trg_order_inserted_paid_send_confirmation on public.orders;
create trigger trg_order_inserted_paid_send_confirmation
  after insert on public.orders
  for each row execute function public.on_order_inserted_paid_send_confirmation();
