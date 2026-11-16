-- ============================================================================
-- Free Enhanced Cover up to GBP 500 on every new Laptop order (20261116).
--
-- Decided with the user 20261116:
--   * every new Laptop order includes Enhanced Cover up to 500 at no charge
--     (card, credit and free-return orders alike);
--   * Laptop kits only -- Phone and Monitor kits keep cover optional;
--   * a customer who wants more cover pays the full price of the 1,000 or
--     2,000 tier, as before, and that replaces the included cover;
--   * orders staff create in Retool (create_internal_order) follow the same
--     rule.
--
-- Data, not code: kit_types.included_cover_tier_id says which tier (if any)
-- a kit type includes for free. Laptop -> up_to_500, everything else NULL.
-- Changing the rule later is an UPDATE, not a function rewrite.
--
-- Snapshot shape for an included cover: cover_tier_id = the included tier,
-- cover_price_ex_vat_pence = 0. That is the same shape the volume-discount
-- bundled cover already used, so every existing CHECK constraint holds
-- (orders_cover_snapshot_consistent, orders_credit_excludes_cover).
--
-- This supersedes the volume-discount-only bundled cover (20260923): every
-- Laptop order now gets it, so that branch is replaced, and the free laptop
-- return (promo) order now includes it too.
--
-- Only orders created from now on are affected. Existing orders keep their
-- snapshots.
--
-- Both functions below are their exact current definitions with three edits
-- each (marked "included cover"). Signatures are unchanged, so there is no
-- overload risk; grants are re-applied explicitly anyway.
-- ============================================================================

alter table public.kit_types
  add column if not exists included_cover_tier_id text references public.cover_tiers(id);

comment on column public.kit_types.included_cover_tier_id is
  'Enhanced Cover tier included free of charge on every order of this kit type (NULL = none).';

update public.kit_types set included_cover_tier_id = 'up_to_500' where id = 'laptop';

CREATE OR REPLACE FUNCTION public.create_order(p_kit_type_id text, p_service_type text, p_employee_id uuid DEFAULT NULL::uuid, p_return_address_id uuid DEFAULT NULL::uuid, p_device_reference text DEFAULT NULL::text, p_requested_send_date date DEFAULT NULL::date, p_leaver_last_day date DEFAULT NULL::date, p_bundle_id uuid DEFAULT NULL::uuid, p_order_reference text DEFAULT NULL::text, p_cover_tier_id text DEFAULT NULL::text, p_pay_with_credit boolean DEFAULT false, p_notify_employee boolean DEFAULT false, p_employee_name text DEFAULT NULL::text, p_employee_email text DEFAULT NULL::text, p_employee_address_line1 text DEFAULT NULL::text, p_employee_address_line2 text DEFAULT NULL::text, p_employee_city text DEFAULT NULL::text, p_employee_postcode text DEFAULT NULL::text, p_employee_country text DEFAULT NULL::text, p_return_method text DEFAULT 'drop_off'::text, p_collection_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_company uuid := public.current_company();
  v_prefix text;
  v_price integer;
  v_active boolean;
  v_cover_price integer;
  v_cover_active boolean;
  v_effective_cover_tier_id text;
  v_included_cover_tier_id text;
  v_enterprise boolean;
  v_ref text;
  v_order_id uuid;
  v_balance integer;
  v_ledger_id uuid;
  v_promo_grant_id uuid;
  v_promotion_id text;
  v_employee_country text;
  v_emp_email text;
  v_emp_address_line1 text;
  v_emp_city text;
  v_emp_postcode text;
begin
  if v_company is null then
    raise exception 'Must belong to a company';
  end if;

  -- included cover: the tier this kit type includes for free (NULL = none).
  select included_cover_tier_id into v_included_cover_tier_id
  from public.kit_types where id = p_kit_type_id;

  -- included cover: asking for the included tier on a credit order is fine,
  -- it costs nothing. Any other tier on a credit order is still paid by card
  -- first (create_credit_order_with_paid_cover).
  if p_pay_with_credit and p_cover_tier_id is not null
     and p_cover_tier_id is distinct from v_included_cover_tier_id then
    raise exception 'Cannot pay with credit and add Enhanced Cover on the same order';
  end if;

  if p_return_method not in ('drop_off', 'collection') then
    raise exception 'Invalid return_method: %', p_return_method;
  end if;

  if p_return_method = 'collection' and p_collection_date is null then
    raise exception 'A collection date is required when return_method is collection';
  end if;

  if p_return_method = 'drop_off' and p_collection_date is not null then
    raise exception 'collection_date can only be set when return_method is collection';
  end if;

  if p_return_method = 'collection' and p_service_type <> 'return' then
    raise exception 'Collection can only be arranged for return orders';
  end if;

  if p_employee_id is not null and p_employee_name is not null then
    raise exception 'Provide either an existing employee or manual employee details, not both';
  end if;

  if p_employee_id is null and p_employee_name is null then
    raise exception 'An employee is required — pick an existing one or enter details manually';
  end if;

  if p_employee_id is not null then
    select email, address_line1, city, postcode
    into v_emp_email, v_emp_address_line1, v_emp_city, v_emp_postcode
    from public.employees
    where id = p_employee_id and company_id = v_company;

    if not found then
      raise exception 'Employee not found for this company';
    end if;

    perform public.check_recipient_completeness(
      v_emp_email, v_emp_address_line1, v_emp_city, v_emp_postcode, p_notify_employee, 'employee'
    );

    v_employee_country := null;
  else
    if length(trim(p_employee_name)) = 0 then
      raise exception 'Employee name cannot be blank';
    end if;

    perform public.check_recipient_completeness(
      p_employee_email, p_employee_address_line1, p_employee_city, p_employee_postcode, p_notify_employee, 'manual'
    );

    v_employee_country := coalesce(nullif(trim(p_employee_country), ''), 'GB');
  end if;

  if p_return_address_id is not null
     and not exists (select 1 from public.addresses where id = p_return_address_id and company_id = v_company) then
    raise exception 'Return address not found for this company';
  end if;

  if p_bundle_id is not null
     and not exists (select 1 from public.bundles where id = p_bundle_id and company_id = v_company) then
    raise exception 'Bundle not found for this company';
  end if;

  select reference_prefix, price_ex_vat_pence, active
  into v_prefix, v_price, v_active
  from public.kit_types
  where id = p_kit_type_id;

  if v_prefix is null then
    raise exception 'Unknown kit type: %', p_kit_type_id;
  end if;

  if not v_active then
    raise exception 'Kit type % is not currently orderable', p_kit_type_id;
  end if;

  -- Free first laptop return: under the same company+kit advisory lock
  -- every redemption takes, a qualifying order spends the promo credit
  -- first; anything else falls through to purchased credits.
  if p_pay_with_credit then
    perform pg_advisory_xact_lock(hashtextextended(v_company::text || ':' || p_kit_type_id, 0));

    v_promo_grant_id := public.take_promo_credit(
      v_company, p_kit_type_id, p_service_type, p_return_method, p_employee_id,
      v_employee_country, p_return_address_id, interval '0'
    );

    if v_promo_grant_id is not null then
      select promotion_id into v_promotion_id from public.promotion_grants where id = v_promo_grant_id;
    end if;
  end if;

  -- included cover: no tier chosen -> the kit type's included tier (if any).
  v_effective_cover_tier_id := coalesce(p_cover_tier_id, v_included_cover_tier_id);

  if v_effective_cover_tier_id is not null then
    select price_ex_vat_pence, active into v_cover_price, v_cover_active
    from public.cover_tiers where id = v_effective_cover_tier_id;

    if v_cover_price is null then
      raise exception 'Unknown cover tier: %', v_effective_cover_tier_id;
    end if;

    if not v_cover_active then
      raise exception 'Cover tier % is not currently available', v_effective_cover_tier_id;
    end if;

    -- included cover: free on every order of this kit type.
    if p_pay_with_credit or v_effective_cover_tier_id = v_included_cover_tier_id then
      v_cover_price := 0;
    end if;
  end if;

  if p_pay_with_credit and v_promo_grant_id is null then
    v_balance := public.purchased_credit_balance(v_company, p_kit_type_id);

    if v_balance < 1 then
      perform public.raise_insufficient_credit(v_company, p_kit_type_id, v_balance);
    end if;
  end if;

  v_ref := public.next_reference_number(v_prefix);

  if p_pay_with_credit then
    insert into public.credit_ledger (
      company_id, kit_type_id, transaction_type, direction, quantity,
      balance_after, actor_id, reason, promotion_id
    ) values (
      v_company, p_kit_type_id, 'redemption', 'debit', 1,
      case when v_promo_grant_id is null then v_balance - 1 else 0 end, auth.uid(),
      case when v_promo_grant_id is null then 'Redeemed for order ' || v_ref
           else 'Free first laptop return redeemed for order ' || v_ref end,
      v_promotion_id
    )
    returning id into v_ledger_id;
  end if;

  insert into public.orders (
    company_id, bundle_id, reference, order_reference, kit_type_id, service_type,
    source, created_by, employee_id, return_address_id, device_reference,
    price_ex_vat_pence, requested_send_date, leaver_last_day,
    cover_tier_id, cover_price_ex_vat_pence,
    payment_status, paid_with_credit, credit_transaction_id, notify_employee,
    employee_name, employee_email, employee_address_line1, employee_address_line2,
    employee_city, employee_postcode, employee_country,
    return_method, collection_date
  )
  values (
    v_company, p_bundle_id, v_ref, p_order_reference, p_kit_type_id, p_service_type,
    'customer', auth.uid(), p_employee_id, p_return_address_id, p_device_reference,
    v_price, p_requested_send_date, p_leaver_last_day,
    v_effective_cover_tier_id, v_cover_price,
    case when p_pay_with_credit then 'paid' else 'pending' end, p_pay_with_credit, v_ledger_id, p_notify_employee,
    nullif(trim(coalesce(p_employee_name, '')), ''),
    nullif(trim(coalesce(p_employee_email, '')), ''),
    nullif(trim(coalesce(p_employee_address_line1, '')), ''),
    nullif(trim(coalesce(p_employee_address_line2, '')), ''),
    nullif(trim(coalesce(p_employee_city, '')), ''),
    nullif(trim(coalesce(p_employee_postcode, '')), ''),
    v_employee_country,
    p_return_method, p_collection_date
  )
  returning id into v_order_id;

  if p_pay_with_credit then
    update public.credit_ledger set order_id = v_order_id where id = v_ledger_id;
  end if;

  if v_promo_grant_id is not null then
    perform public.finish_promo_redemption(v_promo_grant_id, v_order_id);
  end if;

  perform public.log_audit(auth.uid(), 'order.create', 'orders', v_order_id, null,
    jsonb_build_object('reference', v_ref, 'kit_type_id', p_kit_type_id, 'service_type', p_service_type,
                        'cover_tier_id', v_effective_cover_tier_id, 'paid_with_credit', p_pay_with_credit,
                        'notify_employee', p_notify_employee, 'manual_employee', p_employee_id is null,
                        'return_method', p_return_method, 'collection_date', p_collection_date,
                        'promo_credit', v_promo_grant_id is not null));

  return v_order_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_internal_order(p_company_id uuid, p_actor_id uuid, p_kit_type_id text, p_service_type text, p_employee_id uuid DEFAULT NULL::uuid, p_return_address_id uuid DEFAULT NULL::uuid, p_device_reference text DEFAULT NULL::text, p_requested_send_date date DEFAULT NULL::date, p_leaver_last_day date DEFAULT NULL::date, p_bundle_id uuid DEFAULT NULL::uuid, p_order_reference text DEFAULT NULL::text, p_cover_tier_id text DEFAULT NULL::text, p_pay_with_credit boolean DEFAULT false, p_notify_employee boolean DEFAULT false, p_employee_name text DEFAULT NULL::text, p_employee_email text DEFAULT NULL::text, p_employee_address_line1 text DEFAULT NULL::text, p_employee_address_line2 text DEFAULT NULL::text, p_employee_city text DEFAULT NULL::text, p_employee_postcode text DEFAULT NULL::text, p_employee_country text DEFAULT NULL::text, p_return_method text DEFAULT 'drop_off'::text, p_collection_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_prefix text;
  v_price integer;
  v_active boolean;
  v_cover_price integer;
  v_cover_active boolean;
  v_effective_cover_tier_id text;
  v_included_cover_tier_id text;
  v_enterprise boolean;
  v_ref text;
  v_order_id uuid;
  v_balance integer;
  v_ledger_id uuid;
  v_promo_grant_id uuid;
  v_promotion_id text;
  v_employee_country text;
  v_emp_email text;
  v_emp_address_line1 text;
  v_emp_city text;
  v_emp_postcode text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'create_internal_order can only be called by the Retool write API';
  end if;

  perform public.assert_internal_actor(p_actor_id);

  -- included cover: the tier this kit type includes for free (NULL = none).
  select included_cover_tier_id into v_included_cover_tier_id
  from public.kit_types where id = p_kit_type_id;

  -- included cover: asking for the included tier on a credit order is fine,
  -- it costs nothing. Any other tier on a credit order is still paid by card
  -- first (create_credit_order_with_paid_cover).
  if p_pay_with_credit and p_cover_tier_id is not null
     and p_cover_tier_id is distinct from v_included_cover_tier_id then
    raise exception 'Cannot pay with credit and add Enhanced Cover on the same order';
  end if;

  if p_return_method not in ('drop_off', 'collection') then
    raise exception 'Invalid return_method: %', p_return_method;
  end if;

  if p_return_method = 'collection' and p_collection_date is null then
    raise exception 'A collection date is required when return_method is collection';
  end if;

  if p_return_method = 'drop_off' and p_collection_date is not null then
    raise exception 'collection_date can only be set when return_method is collection';
  end if;

  if p_return_method = 'collection' and p_service_type <> 'return' then
    raise exception 'Collection can only be arranged for return orders';
  end if;

  if not exists (select 1 from public.companies where id = p_company_id) then
    raise exception 'Company % not found', p_company_id;
  end if;

  if p_employee_id is not null and p_employee_name is not null then
    raise exception 'Provide either an existing employee or manual employee details, not both';
  end if;

  if p_employee_id is null and p_employee_name is null then
    raise exception 'An employee is required — pick an existing one or enter details manually';
  end if;

  if p_employee_id is not null then
    select email, address_line1, city, postcode
    into v_emp_email, v_emp_address_line1, v_emp_city, v_emp_postcode
    from public.employees
    where id = p_employee_id and company_id = p_company_id;

    if not found then
      raise exception 'Employee not found for this company';
    end if;

    perform public.check_recipient_completeness(
      v_emp_email, v_emp_address_line1, v_emp_city, v_emp_postcode, p_notify_employee, 'employee'
    );

    v_employee_country := null;
  else
    if length(trim(p_employee_name)) = 0 then
      raise exception 'Employee name cannot be blank';
    end if;

    perform public.check_recipient_completeness(
      p_employee_email, p_employee_address_line1, p_employee_city, p_employee_postcode, p_notify_employee, 'manual'
    );

    v_employee_country := coalesce(nullif(trim(p_employee_country), ''), 'GB');
  end if;

  if p_return_address_id is not null
     and not exists (select 1 from public.addresses where id = p_return_address_id and company_id = p_company_id) then
    raise exception 'Return address not found for this company';
  end if;

  if p_bundle_id is not null
     and not exists (select 1 from public.bundles where id = p_bundle_id and company_id = p_company_id) then
    raise exception 'Bundle not found for this company';
  end if;

  select reference_prefix, price_ex_vat_pence, active
  into v_prefix, v_price, v_active
  from public.kit_types
  where id = p_kit_type_id;

  if v_prefix is null then
    raise exception 'Unknown kit type: %', p_kit_type_id;
  end if;

  if not v_active then
    raise exception 'Kit type % is not currently orderable', p_kit_type_id;
  end if;

  -- Free first laptop return: under the same company+kit advisory lock
  -- every redemption takes, a qualifying order spends the promo credit
  -- first; anything else falls through to purchased credits.
  if p_pay_with_credit then
    perform pg_advisory_xact_lock(hashtextextended(p_company_id::text || ':' || p_kit_type_id, 0));

    v_promo_grant_id := public.take_promo_credit(
      p_company_id, p_kit_type_id, p_service_type, p_return_method, p_employee_id,
      v_employee_country, p_return_address_id, interval '0'
    );

    if v_promo_grant_id is not null then
      select promotion_id into v_promotion_id from public.promotion_grants where id = v_promo_grant_id;
    end if;
  end if;

  -- included cover: no tier chosen -> the kit type's included tier (if any).
  v_effective_cover_tier_id := coalesce(p_cover_tier_id, v_included_cover_tier_id);

  if v_effective_cover_tier_id is not null then
    select price_ex_vat_pence, active into v_cover_price, v_cover_active
    from public.cover_tiers where id = v_effective_cover_tier_id;

    if v_cover_price is null then
      raise exception 'Unknown cover tier: %', v_effective_cover_tier_id;
    end if;

    if not v_cover_active then
      raise exception 'Cover tier % is not currently available', v_effective_cover_tier_id;
    end if;

    -- included cover: free on every order of this kit type.
    if p_pay_with_credit or v_effective_cover_tier_id = v_included_cover_tier_id then
      v_cover_price := 0;
    end if;
  end if;

  if p_pay_with_credit and v_promo_grant_id is null then
    v_balance := public.purchased_credit_balance(p_company_id, p_kit_type_id);

    if v_balance < 1 then
      perform public.raise_insufficient_credit(p_company_id, p_kit_type_id, v_balance);
    end if;
  end if;

  v_ref := public.next_reference_number(v_prefix);

  if p_pay_with_credit then
    insert into public.credit_ledger (
      company_id, kit_type_id, transaction_type, direction, quantity,
      balance_after, actor_id, reason, promotion_id
    ) values (
      p_company_id, p_kit_type_id, 'redemption', 'debit', 1,
      case when v_promo_grant_id is null then v_balance - 1 else 0 end, p_actor_id,
      case when v_promo_grant_id is null then 'Redeemed for order ' || v_ref
           else 'Free first laptop return redeemed for order ' || v_ref end,
      v_promotion_id
    )
    returning id into v_ledger_id;
  end if;

  insert into public.orders (
    company_id, bundle_id, reference, order_reference, kit_type_id, service_type,
    source, created_by, employee_id, return_address_id, device_reference,
    price_ex_vat_pence, requested_send_date, leaver_last_day,
    cover_tier_id, cover_price_ex_vat_pence,
    payment_status, paid_with_credit, credit_transaction_id, notify_employee,
    employee_name, employee_email, employee_address_line1, employee_address_line2,
    employee_city, employee_postcode, employee_country,
    return_method, collection_date
  )
  values (
    p_company_id, p_bundle_id, v_ref, p_order_reference, p_kit_type_id, p_service_type,
    'internal_staff', p_actor_id, p_employee_id, p_return_address_id, p_device_reference,
    v_price, p_requested_send_date, p_leaver_last_day,
    v_effective_cover_tier_id, v_cover_price,
    case when p_pay_with_credit then 'paid' else 'pending' end, p_pay_with_credit, v_ledger_id, p_notify_employee,
    nullif(trim(coalesce(p_employee_name, '')), ''),
    nullif(trim(coalesce(p_employee_email, '')), ''),
    nullif(trim(coalesce(p_employee_address_line1, '')), ''),
    nullif(trim(coalesce(p_employee_address_line2, '')), ''),
    nullif(trim(coalesce(p_employee_city, '')), ''),
    nullif(trim(coalesce(p_employee_postcode, '')), ''),
    v_employee_country,
    p_return_method, p_collection_date
  )
  returning id into v_order_id;

  if p_pay_with_credit then
    update public.credit_ledger set order_id = v_order_id where id = v_ledger_id;
  end if;

  if v_promo_grant_id is not null then
    perform public.finish_promo_redemption(v_promo_grant_id, v_order_id);
  end if;

  perform public.log_audit(p_actor_id, 'order.create_internal', 'orders', v_order_id, null,
    jsonb_build_object('reference', v_ref, 'kit_type_id', p_kit_type_id, 'service_type', p_service_type,
                        'company_id', p_company_id, 'cover_tier_id', v_effective_cover_tier_id,
                        'paid_with_credit', p_pay_with_credit, 'notify_employee', p_notify_employee,
                        'manual_employee', p_employee_id is null,
                        'return_method', p_return_method, 'collection_date', p_collection_date,
                        'promo_credit', v_promo_grant_id is not null));

  return v_order_id;
end;
$function$;

revoke all on function public.create_order(text, text, uuid, uuid, text, date, date, uuid, text, text, boolean, boolean, text, text, text, text, text, text, text, text, date) from public, anon;
grant execute on function public.create_order(text, text, uuid, uuid, text, date, date, uuid, text, text, boolean, boolean, text, text, text, text, text, text, text, text, date) to authenticated, service_role;

revoke all on function public.create_internal_order(uuid, uuid, text, text, uuid, uuid, text, date, date, uuid, text, text, boolean, boolean, text, text, text, text, text, text, text, text, date) from public, anon, authenticated;
grant execute on function public.create_internal_order(uuid, uuid, text, text, uuid, uuid, text, date, date, uuid, text, text, boolean, boolean, text, text, text, text, text, text, text, text, date) to service_role;
