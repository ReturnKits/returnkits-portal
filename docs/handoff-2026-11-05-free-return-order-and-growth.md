# Handoff: RKL-261105-001, free-return form fix, growth and referral planning

Written 2026-11-09 so the chat can continue in Claude Code. Read `CLAUDE.md` first. Nothing below has been added to it yet.

## 1. What happened with RKL-261105-001

- Company: Louise Henry (servent.co.uk), company id `9615ab3a-c9ce-439a-b040-5511433d112d`. Laptop return, kit £65 + Enhanced Cover up to £1,000 (£10). Created 2026-11-05 09:28 UTC.
- The customer meant to use her free first return (granted 09:07 UTC) and add cover. The order was created as a plain card order instead: `paid_with_credit = false`, `promo_credit = false` in the `order.create` audit entry.
- She opened Stripe Checkout twice (£75 each: `cs_live_b12E...`, `cs_live_b1RQ...`) and left both unpaid. No payment was attempted, so nothing "failed".
- Staff marked the order paid by hand (`order.mark_paid`, 09:32) so it could be fulfilled. No invoice exists for it. The customer was told it is covered.

**Root cause.** The free-return checkbox on New Order started unticked, sat below the kit dropdown, and was silently unticked when the kit type changed. With it unticked and cover chosen, the form calls `create_order` with a cover tier (a £75 card order). With it ticked and cover chosen, it calls `startCreditOrderCoverCheckout` (a £10 cover-only checkout). Which of "didn't tick it" or "it reset" happened is not provable from the data.

## 2. Actions taken

1. **Free credit marked used (direct SQL on hosted, no migration file).** Inserted a `credit_ledger` row (redemption, debit 1, promotion `first_laptop_free`, order_id RKL-261105-001, reason "Free first laptop return used on RKL-261105-001 (staff-marked paid; manual correction)"), ran `finish_promo_redemption(grant_id, order_id)` (grant now `redeemed`, address_flagged false), and wrote an audit row `promo.manual_redeem`. The order row itself was not changed (it cannot be set credit-paid without breaking `orders_credit_snapshot_consistent`). **If you want this reproducible, there is no migration for it. It was a one-off data fix.**
2. **Stripe sessions.** Could not be expired: the Stripe connector has no expire action. They lapse about 24 hours after creation (about 09:30 UTC on 2026-11-06), so by now they are expired. Worth confirming in the Stripe dashboard.
3. **Lovable form fix, published** (commit `9fd2a05799a0ef2aaff65eab33835acb7b4bce92`, `src/routes/_authenticated/orders.new.tsx`, only file changed):
   - Free-return box starts ticked when the company has an unused promo credit and the order is a Laptop return (unless the user has explicitly unticked it).
   - Highlighted "Your first laptop return is free" banner at the top of Kit & service, with the checkbox inside it.
   - Kit/service changes only untick if the credit no longer applies, with a note ("Your free return only applies to Laptop returns, so it has been switched off.").
   - Cover helper text plus a live total line ("Kit: Free · Cover: £10 · You pay today: £10").
   - Button labels: "Create free order" / "Continue to pay £X for cover" / "Create order". Footer note changes when nothing is payable.
   - AlertDialog "Use your free return?" when a customer deliberately unticks it and submits.
   - Backend, RPCs and Stripe webhook untouched. Verified by reading the file back in full. **Not clicked through live.** Place one test order as a company with an unused credit to confirm.

## 3. Open items

- Add a CLAUDE.md entry for the form change and the manual promo correction.
- Confirm the form change on the live portal (box starts ticked, confirmation dialog works, cover-only checkout still reached).
- Review free-return numbers in early December (`select * from promotion_summary`). On 2026-11-05 it showed one sign-up, one credit redeemed, zero companies paying afterwards.
- Cost to ReturnKits of a free return is about £20 (user figure). Check whether that includes postage and packaging.

## 4. Growth and referral discussion (no code written, decisions only)

User decisions and my recommendations:

- **Keep the sign-up free first return.** Review conversion in December. The break-even is roughly 1 in 3 free-return companies placing one paid order (£45 margin per paid kit vs £20 free return).
- **Referral scheme (recommended, not built):** referrer-only reward. One free laptop credit, paid after the referred company's paid orders (I suggested two, but at £20 cost one paid order is affordable; user has not chosen). Only paid, non-cancelled, non-credit-paid orders count. Abuse checks: referred company must be new, no matching email domain, address or payment card, cap per referrer (about 10 a year), reward held until the order ships and removed if cancelled. Referral links must never grant access (domain is never an authorisation signal).
- **Task-based reward idea:** user liked tasks that lead to a reward. Latest version: (1) place paid orders (I suggested 3, user said 5), (2) refer another business that places an order (drop "department", it is not a separate tenant), (3) leave a public review and upload a screenshot (manual approval in Retool). Reward: one free laptop credit, one per company, Laptop only, 60-day expiry. Avoid unverifiable tasks (LinkedIn posts or follows) and do not tie rewards to marketing consent (UK GDPR).
- **Growth system ideas** (website and portal): welcome email sequence, "return complete" follow-up email, abandoned-order nudge, pricing and how-it-works pages, lead magnet (offboarding checklist), cost calculator, proof-of-return certificate with a footer link, reviews and logo wall, a PostHog funnel (visit, sign-up, first order, second order). Priority I gave: welcome and follow-up emails, then PostHog funnel, then pricing page and social proof.
- **Research** (vendor blogs, weak data): pay on a confirmed paid conversion, check self-referral, double-sided rewards are not clearly better.
- **LaptopReturn.com MSP offer** (competitor, US): multi-client dashboard with "Act as client", one credit pool across clients, MSP sets its own client price, custom volume rate, free first return on the first client. Their UK price is $250 a credit.
- **MSP dashboard for ReturnKits:** scoped as a phased build (company link table, RLS paths for linked clients, shared credit pool, attribution, then UI). Cloning the portal does not remove the backend work. **User decided it is too ambitious with so few portal users. Parked.** Phase 0 only if wanted: an MSP page plus quote form on the website, onboard any MSP by hand (a company per client, tech added by invite, hand-set volume rate).
- **Next suggested step:** draft the Resend follow-up emails (welcome sequence and "return complete" follow-up), since they address the one-and-done risk cheaply.

## 5. Context for tools

- Supabase project `pzewknoohcqdqrrhwqrs`; Lovable project `7685dcd8-32c2-4dae-b672-93de0c1b4caa`; Retool app "ReturnKits Ops"; Stripe account `acct_1TLm37LA7PY54mmN` (live).
- Lovable publishing needs an explicit `deploy_project` call after `send_message`.
- Full chat transcript (if needed):
  `C:\Users\Ollie\AppData\Local\Claude-Data\claude_pzs8sxrjxfjjc\local-agent-mode-sessions\292e4fe1-11b6-4d2e-9b38-b331c2aa34bf\b8aebf3c-a3f2-4646-b444-caaa46451f24\local_dfff6b9e-77ae-4cc0-959c-4db834f16db6\.claude\projects\C--Users-Ollie-AppData-Roaming-Claude-local-agent-mode-sessions-292e4fe1-11b6-4d2e-9b38-b331c2aa34bf-b8aebf3c-a3f2-4646-b444-caaa46451f24-local-dfff6b9e-77ae-4cc0-959c-4db834f16db6-outputs\c61943ea-3c40-4b69-b60e-1c3dd0a67b78.jsonl`
