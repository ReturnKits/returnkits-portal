# DRAFT: Padded phone sleeve add-on (database and payment changes)

**Status: draft for review, 13 Nov 2026. Nothing in this file has been applied.**
It is deliberately in `docs/`, not `supabase/migrations/`, so no tool can run it by accident.

Written from: Lovable's plan for the portal UI (saved in the Lovable project as `.lovable/plan.md`),
the live schema (read-only lookups), and the latest hand-written definitions in
`supabase/migrations/20260930110000_rename_enterprise_pricing_to_volume_discounts.sql`
(`create_order`, `create_internal_order`) and
`supabase/migrations/20260930100000_recipient_completeness_validation.sql`
(`create_credit_order_with_paid_cover`).

## What the feature is

An optional "Padded phone sleeve" on an order, for sending a phone back in the same kit as a laptop.

- Laptop kit + `service_type = 'return'` only.
- One per order (an order is one kit).
- Always paid by card, like Enhanced Cover. A credit (or the free first laptop return) covers the kit only.
- Never free, including for companies with volume discounts on.
- Price lives in the database, not the UI. Website price is £15 per kit.

## Decisions needed from Ollie before this is built

1. **Price in pence, ex VAT.** VAT rate is 0% today, so 1500 pence ex VAT displays as £15. Confirm 1500.
2. **After ordering:** can staff add or remove a sleeve (`update_order_details`)? Draft assumes **no**: fixed once placed.
3. **Cancellation:** the project rule is no automated refunds. A cancelled card-paid sleeve would be a manual Stripe refund, same as cover. Confirm.
4. **Transit cover:** is the phone covered when sent in the sleeve? Not a schema question, but the UI wording depends on it.

## Part A: schema (complete SQL, ready to become a migration)

```sql
-- 1. Where the add-on and its price live (same shape as cover_tiers).
create table public.add_ons (
  id text primary key,
  label text not null,
  price_ex_vat_pence integer not null check (price_ex_vat_pence >= 0),
  vat_rate numeric not null default 0.00,
  kit_type_id text not null references public.kit_types(id),
  service_type text not null check (service_type in ('return', 'ship_to_new_employee')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.add_ons enable row level security;

-- Read-only reference data, like kit_types / cover_tiers: select only, no write policy.
create policy add_ons_select_all on public.add_ons
  for select to authenticated using (true);

-- Supabase grants every privilege on new public tables by default. Reference data
-- should not be writable by clients even if a policy is added by mistake later.
revoke all on public.add_ons from public, anon, authenticated;
grant select on public.add_ons to authenticated;
grant all on public.add_ons to service_role;

create trigger trg_add_ons_updated_at before update on public.add_ons
  for each row execute function public.set_updated_at();

-- The Laptop kit's id is 'laptop' (confirmed against the live kit_types table, 13 Nov 2026).
insert into public.add_ons (id, label, price_ex_vat_pence, vat_rate, kit_type_id, service_type)
values ('phone_sleeve', 'Padded phone sleeve', 1500, 0.00, 'laptop', 'return');

-- 2. The order records whether it has a sleeve, and the price charged at the time.
alter table public.orders
  add column phone_sleeve boolean not null default false,
  add column phone_sleeve_price_ex_vat_pence integer;

alter table public.orders
  add constraint orders_phone_sleeve_snapshot_consistent
    check (phone_sleeve = (phone_sleeve_price_ex_vat_pence is not null)),
  add constraint orders_phone_sleeve_price_check
    check (phone_sleeve_price_ex_vat_pence is null or phone_sleeve_price_ex_vat_pence >= 0),
  add constraint orders_phone_sleeve_laptop_return_only
    check (not phone_sleeve or (kit_type_id = 'laptop' and service_type = 'return'));
```

Notes:
- Existing orders are unaffected: the default is `false` with a null price.
- `add_ons` is not tenant-scoped, so rule 6 (both RLS test directions) does not apply, but a test
  that `authenticated` can read it and cannot write it should land in the same commit.
- `orders_phone_sleeve_laptop_return_only` hardcodes `'laptop'`, which is the live id. (An alternative is
  to drop this CHECK and rely on the RPCs reading `add_ons`.)

## Part B: order functions (specification, bodies not rewritten here)

These three functions are about 9 KB each and sit on the money path. They should be edited in a
session in this repo, against the test suite, not rewritten from a chat. What each needs:

### `create_order` and `create_internal_order`
- New parameter, **appended last**: `p_phone_sleeve boolean default false`.
- **Overload trap (see CLAUDE.md, 20260813160000):** `create or replace` with a different argument list
  creates a second overload and PostgREST fails with PGRST203. The migration must `drop function` the
  old signature first, then create the new one, then re-apply `revoke all ... from public, anon, authenticated`
  and the grants. Live grants today: `create_order` to `authenticated` and `service_role`;
  `create_internal_order` to `service_role` only.
- If `p_phone_sleeve`:
  - look up `add_ons` where `id = 'phone_sleeve'`; raise if missing or not `active`;
  - raise unless the order's kit type and service type match the add-on's;
  - raise if `p_pay_with_credit` is true (same rule as the existing
    `if p_pay_with_credit and p_cover_tier_id is not null` guard): a credit order with a sleeve must go
    through card checkout;
  - write `phone_sleeve = true` and `phone_sleeve_price_ex_vat_pence = add_ons.price_ex_vat_pence`
    in the same `insert` as the cover snapshot. The price never comes from the client.
- Volume-discount logic must not touch the sleeve price.
- Add `'phone_sleeve', p_phone_sleeve` to the audit-log JSON alongside `cover_tier_id`.

### `create_credit_order_with_paid_cover` (the credit order whose extras are paid by card)
Today this handles cover only. It needs to accept **sleeve only, cover only, or both**.
- New parameters: `p_phone_sleeve boolean default false`, `p_sleeve_subtotal_ex_vat_pence integer default 0`,
  `p_sleeve_vat_pence integer default 0`, `p_sleeve_total_inc_vat_pence integer default 0`.
- `p_cover_tier_id` and the three cover amounts become optional (null / 0) so a sleeve-only order works.
  Raise if neither cover nor sleeve is present.
- Existing constraints to keep satisfied:
  `orders_cover_paid_separately_implies_real_cover` (so `cover_paid_separately` must be false on a
  sleeve-only order) and `orders_credit_excludes_cover`.
- The sleeve price written to the order must be re-read from `add_ons` and checked against the amount
  Stripe charged, the same way the cover amount is validated.
- The invoice created by this function must include the sleeve in subtotal, VAT and total.
- The promo path (`take_promo_credit` / `finish_promo_redemption`, added 20261102120000) must still run
  for a free first laptop return that has a sleeve.
- Same overload trap and grant lock-down as above. Renaming it (for example to
  `create_credit_order_with_paid_extras`) is cleaner, but then the webhook and the Supabase types change too.

### `update_order_details`
No change, provided decision 2 is "no". It should be checked that it cannot alter the new columns.

### `enforce_orders_payment_fields_immutable_by_client`
Today it guards `payment_status` and `invoice_id`. Add `phone_sleeve` and
`phone_sleeve_price_ex_vat_pence` to the same `is distinct from` check, so a client can never switch a
sleeve on or change its price after the order exists.

## Part C: Edge Functions (hand-written, money path)

| Function | Change |
|---|---|
| `create-checkout-session` | For each order with `phone_sleeve`, add a Stripe line item named "Padded phone sleeve" from the order's snapshot price. Include it in the invoice totals. |
| `create-credit-order-cover-checkout-session` | Accept `phoneSleeve`. Allow a session with sleeve only, cover only or both. Price read from `add_ons` server-side. Pass the sleeve in metadata. |
| `stripe-webhook` | Pass the sleeve flag and amounts to the credit-order RPC. Stay signature-verified and idempotent (rule 4). |
| `generate-print-pack` | Print "INCLUDES PADDED PHONE SLEEVE" prominently, so it is packed. |
| `get-staff-preview-data` | Return `phone_sleeve` and `phone_sleeve_price_ex_vat_pence`. Note this file has uncommitted changes in the working tree today. |
| `generate-invoice-pdf` | A sleeve line per order, after the cover line. |
| `send-order-email` | Optional: mention the sleeve on the order confirmation. |
| `export-orders-email` | Nothing server-side if the CSV is built in the portal, as it is today. |

Retool: the ops order views should show the sleeve. Retool reads Postgres directly, so the new columns
are available as soon as Part A is applied.

## Part D: tests to add in the same commits

- `add_ons`: `authenticated` can select, cannot insert/update/delete; `anon` cannot select.
- `create_order`: sleeve on laptop return writes the snapshot; raises for phone/monitor kits, for
  `ship_to_new_employee`, and for `p_pay_with_credit = true`; ignores any client-supplied price.
- `create_credit_order_with_paid_cover`: sleeve only, cover only, both; invoice totals; promo credit path.
- Client cannot update `phone_sleeve` or its price on an existing order.
- PostgREST resolves a single `create_order` overload.
- RLS suite green (rule 1).

## Suggested order of work

1. Decisions 1 to 4 above.
2. Part A migration, with its tests. Safe on its own: nothing reads the new columns yet.
3. Part B functions, one migration per function, each with tests.
4. Part C Edge Functions.
5. Regenerate Supabase types.
6. Tell Lovable the schema is live, so it builds the UI from its plan.
7. One real order with a sleeve, by card and by credit, before announcing it.

## Related

The marketing website's one-off order form already offers this sleeve (branch `redesign-nov-2026` in the
website repo, not live yet): £15 per kit, Laptop Return Kit only, stored in Stripe metadata as `phoneSleeve`.
The ops payload sends a `phoneSleeve` field that the Retool workflow does not read yet.
