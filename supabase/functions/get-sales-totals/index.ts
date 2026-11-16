// supabase/functions/get-sales-totals/index.ts
//
// Read-only sales totals from Stripe, for the Retool "Goals" page (added 20261109).
//
// Why an Edge Function: Retool has no Stripe connection, and the Stripe secret
// key lives only in Edge Function secrets (STRIPE_SECRET_KEY). This function
// reads Stripe's balance transactions and returns totals; it never writes to
// Stripe or to the database.
//
// Auth: same trust boundary as poll-sendcloud-tracking — verify_jwt is false
// (Retool doesn't send a user JWT) and the Authorization bearer must equal
// SUPABASE_SERVICE_ROLE_KEY, which only Retool's server-side resource holds.
// DEPLOY WITH verify_jwt = false (--no-verify-jwt), or Retool's call is rejected.
//
// Definitions (all integer pence, Europe/London months):
//   gross   = every successful card/wallet payment (balance txn type charge | payment)
//   refunds = every refund (type refund | payment_refund), as a positive number
//   sales   = gross - refunds   (the figure the sales goals use)
//   fees    = Stripe fees on payments + standalone stripe_fee transactions
//   monthly = per London calendar month: payments in that month minus refunds
//             issued in that month
// Payouts, top-ups and invoices marked "paid outside Stripe" are not money from
// sales, so they are never counted (a paid-out-of-band invoice has no balance
// transaction at all).

const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

type BalanceTxn = {
  id: string;
  amount: number;
  fee: number;
  type: string;
  created: number;
  status: string;
};

const londonMonth = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
});

function monthKey(unixSeconds: number): string {
  // en-CA formats as YYYY-MM
  return londonMonth.format(new Date(unixSeconds * 1000));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function fetchAllBalanceTransactions(): Promise<BalanceTxn[]> {
  const all: BalanceTxn[] = [];
  let startingAfter: string | null = null;
  // Hard stop well above current volume, so a bad cursor can never loop forever.
  for (let page = 0; page < 200; page++) {
    const params = new URLSearchParams({ limit: "100" });
    if (startingAfter) params.set("starting_after", startingAfter);
    const res = await fetch(`https://api.stripe.com/v1/balance_transactions?${params}`, {
      headers: { Authorization: `Bearer ${stripeKey}` },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Stripe balance_transactions failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const body = await res.json() as { data: BalanceTxn[]; has_more: boolean };
    all.push(...body.data);
    if (!body.has_more || body.data.length === 0) break;
    startingAfter = body.data[body.data.length - 1].id;
  }
  return all;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST" && req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!serviceRoleKey || authHeader !== `Bearer ${serviceRoleKey}`) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (!stripeKey) {
    return json({ error: "STRIPE_SECRET_KEY is not set" }, 500);
  }

  try {
    const txns = await fetchAllBalanceTransactions();

    let gross = 0;
    let refunds = 0;
    let fees = 0;
    let pending = 0;
    let paymentCount = 0;
    const monthly: Record<string, { sales: number; payments: number }> = {};
    const bump = (k: string) => (monthly[k] ??= { sales: 0, payments: 0 });

    for (const t of txns) {
      if (t.type === "charge" || t.type === "payment") {
        gross += t.amount;
        fees += t.fee;
        paymentCount += 1;
        if (t.status === "pending") pending += t.amount - t.fee;
        const m = bump(monthKey(t.created));
        m.sales += t.amount;
        m.payments += 1;
      } else if (t.type === "refund" || t.type === "payment_refund") {
        refunds += -t.amount; // refunds are negative in Stripe
        bump(monthKey(t.created)).sales += t.amount;
      } else if (t.type === "stripe_fee") {
        fees += -t.amount;
      }
    }

    const months = Object.entries(monthly)
      .map(([month, v]) => ({ month, salesPence: v.sales, payments: v.payments }))
      .sort((a, b) => a.month.localeCompare(b.month));

    return json({
      grossPence: gross,
      refundsPence: refunds,
      salesPence: gross - refunds,
      feesPence: fees,
      netPence: gross - refunds - fees,
      pendingPence: pending,
      paymentCount,
      months,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("get-sales-totals:", err);
    return json({ error: err instanceof Error ? err.message : "Internal error" }, 500);
  }
});
