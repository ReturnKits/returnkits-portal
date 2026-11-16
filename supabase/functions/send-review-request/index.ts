// send-review-request -- MANUAL Trustpilot review request for a portal order.
//
// Triggered only by a staff click in Retool's Order Detail page. Deliberately
// not wired to any trigger, cron or webhook (direct requirement: "i dont want
// any automation"). Kept as its own small function rather than a new type
// inside send-order-email so it can't affect any automatic email path.
//
// The email design is identical to the website one-off review email
// (Retool /backend/lib/reviewEmail.ts, approved research-based v3). If that
// template changes, change it here too.
//
// Auth: same model as every other internal function -- the caller must send
// `Authorization: Bearer <service_role key>` (Retool's Supabase resource does).
// Deploy with verify_jwt: false.
//
// Body: { orderId: string, preview?: boolean, confirmResend?: boolean }
//   preview: true  -> renders the email and returns it; sends nothing.
//   confirmResend  -> required to send again when one was already sent.
// Recipient: the portal user who placed the order (orders.created_by) -- never
// the employee.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const resendApiKey = Deno.env.get("RESEND_API_KEY") ?? "";
const supabase = createClient(supabaseUrl, serviceRoleKey);

const REVIEW_FROM = '"ReturnKits" <hello@mail.returnkits.com>';
const REVIEW_REPLY_TO = "support@returnkits.com";
const TRUSTPILOT_URL = "https://www.trustpilot.com/evaluate/returnkits.com";
const LOGO_URL = "https://returnkits.com/images/logo.png";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function esc(s: unknown): string {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const P = "font-size:15px;line-height:24px;color:#374151;margin:0 0 16px;";

function star(n: number): string {
  return (
    '<td style="padding:0 3px;"><a href="' + TRUSTPILOT_URL + '" title="' + n + " star" + (n > 1 ? "s" : "") + '" ' +
    'style="display:block;width:44px;height:44px;line-height:44px;text-align:center;font-size:28px;color:#f59e0b;' +
    'text-decoration:none;border:1px solid #e5e7eb;border-radius:6px;background-color:#ffffff;">&#9733;</a></td>'
  );
}

// "return" for return orders, "order" otherwise (ship-to-new-employee).
function kitPhrase(_kitLabel: string, serviceType: string | null): string {
  return serviceType === "return" ? "return" : "order";
}

function buildEmail(firstName: string, phrase: string): { subject: string; html: string } {
  const subject = "How did we do?";
  const preheader = "A quick question about your recent ReturnKits order. It takes about a minute.";
  const body =
    '<p style="' + P + '">Hi ' + esc(firstName) + ",</p>" +
    '<p style="' + P + '">Thank you for choosing ReturnKits for your recent ' + esc(phrase) +
    ". We hope the whole process was easy, from the kit arriving to the device coming back to you.</p>" +
    '<p style="' + P + 'margin-bottom:24px;">Could you spare a minute to tell us how it went? Your review helps other IT and HR teams find a simpler way to recover company devices.</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#f9fafb" style="background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;margin:0 0 28px;"><tr><td class="rk-box" align="center" style="padding:24px 16px 26px;">' +
    '<p style="font-size:16px;line-height:22px;font-weight:600;color:#111827;margin:0 0 14px;">How would you rate ReturnKits?</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 18px;"><tr>' + [1, 2, 3, 4, 5].map(star).join("") + "</tr></table>" +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;max-width:320px;margin:0 auto;"><tr>' +
    '<td align="center" bgcolor="#111827" style="background-color:#111827;border-radius:6px;text-align:center;">' +
    '<a href="' + TRUSTPILOT_URL + '" style="display:block;padding:14px 16px;font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;text-align:center;">Leave a review on Trustpilot</a></td></tr></table>' +
    "</td></tr></table>" +
    '<p style="' + P + '">If anything fell short, just reply to this email. It comes straight to me, and I\'ll make it right.</p>' +
    '<p style="font-size:15px;line-height:24px;color:#374151;margin:24px 0 0;">Thank you,</p>' +
    '<p style="font-size:15px;line-height:22px;color:#111827;font-weight:600;margin:4px 0 0;">Ollie Trifunovic</p>' +
    '<p style="font-size:14px;line-height:20px;color:#6b7280;margin:0;">Founder, ReturnKits</p>';

  const html =
    '<!DOCTYPE html>\n<html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>' + esc(subject) + "</title>" +
    "<style>@media only screen and (max-width:480px){.rk-outer{padding:12px 8px !important}.rk-card{padding:28px 20px 24px !important}.rk-box{padding:20px 12px 22px !important}}</style></head>\n" +
    '<body bgcolor="#f4f4f5" style="background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Helvetica,Arial,sans-serif;margin:0;padding:0;">\n' +
    '<div style="display:none;max-height:0;overflow:hidden;">' + esc(preheader) + "</div>\n" +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f5" style="background-color:#f4f4f5;"><tr><td class="rk-outer" align="center" style="padding:24px 16px;">\n' +
    '<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->\n' +
    '<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background-color:#ffffff;max-width:560px;width:100%;border:1px solid #e5e7eb;border-radius:8px;"><tr><td class="rk-card" style="padding:40px 40px 32px;">\n' +
    '<div style="margin:0 0 32px;"><img src="' + LOGO_URL + '" width="180" height="37" alt="ReturnKits" style="display:block;border:0;outline:none;text-decoration:none;height:37px;width:180px;" /></div>\n' +
    body + "\n" +
    '<hr style="border-color:#e5e7eb;border-style:solid;border-width:1px 0 0;margin:32px 0 16px;" />\n' +
    '<p style="font-size:12px;color:#9ca3af;margin:0 0 6px;"><a href="https://returnkits.com" style="color:#6b7280;text-decoration:none;">returnkits.com</a> &nbsp;·&nbsp; <a href="mailto:support@returnkits.com" style="color:#6b7280;text-decoration:none;">support@returnkits.com</a></p>\n' +
    '<p style="font-size:11px;line-height:16px;color:#9ca3af;margin:0;">BeeSeen Labs Ltd, trading as ReturnKits. IT asset recovery across mainland Great Britain.<br>You\'re receiving this because you placed an order with ReturnKits.</p>\n' +
    "</td></tr></table>\n<!--[if mso]></td></tr></table><![endif]-->\n</td></tr></table>\n</body>\n</html>";

  return { subject, html };
}

Deno.serve(async (req: Request) => {
  try {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if ((req.headers.get("Authorization") ?? "") !== `Bearer ${serviceRoleKey}`) {
      return json({ error: "Unauthorized" }, 401);
    }

    let body: { orderId?: unknown; preview?: unknown; confirmResend?: unknown };
    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const orderId = typeof body.orderId === "string" ? body.orderId : null;
    if (!orderId) return json({ error: "orderId is required" }, 400);
    const previewOnly = body.preview === true;
    const confirmResend = body.confirmResend === true;

    const { data: order } = await supabase
      .from("orders")
      .select("id, reference, created_by, fulfilment_status, service_type, company_id, kit_types(label)")
      .eq("id", orderId)
      .maybeSingle();
    if (!order) return json({ error: "Order not found" }, 404);
    const o = order as unknown as {
      id: string;
      reference: string;
      created_by: string | null;
      fulfilment_status: string | null;
      service_type: string | null;
      company_id: string;
      kit_types: { label: string } | null;
    };

    if (!o.created_by) return json({ error: "This order has no portal user to email." }, 409);
    const { data: user } = await supabase.from("users").select("email, full_name").eq("id", o.created_by).maybeSingle();
    const to = (user as { email?: string | null } | null)?.email ?? null;
    const fullName = (user as { full_name?: string | null } | null)?.full_name ?? null;
    if (!to) return json({ error: "No email found for the user who placed this order." }, 409);

    const { data: prior } = await supabase
      .from("communication_log")
      .select("created_at, recipient")
      .eq("type", "review_request")
      .eq("order_id", o.id)
      .in("status", ["sent", "delivered"])
      .order("created_at", { ascending: false });
    const sentCount = prior?.length ?? 0;
    const last = prior && prior.length > 0 ? prior[0] : null;

    const { data: suppressed } = await supabase
      .from("suppressed_recipients")
      .select("email")
      .eq("email", to.toLowerCase())
      .maybeSingle();

    const first = (fullName ?? "").trim().split(/\s+/)[0] ?? "";
    const firstName = first.length > 1 ? first : "there";
    const email = buildEmail(firstName, kitPhrase(o.kit_types?.label ?? "", o.service_type));

    const problems: string[] = [];
    const warnings: string[] = [];
    if (suppressed) problems.push("This address is on the suppression list (it bounced or reported a previous email as spam), so it can't be emailed.");
    if (o.fulfilment_status === "cancelled") problems.push("This order is cancelled.");
    else if (o.fulfilment_status !== "completed") {
      warnings.push(`This order isn't Completed yet (currently ${o.fulfilment_status ?? "unknown"}). Consider waiting until the device is back.`);
    }
    if (!fullName) warnings.push('No name on file for this customer, so the email will open with "Hi there".');

    if (previewOnly) {
      return json({
        preview: true,
        to,
        from: REVIEW_FROM,
        replyTo: REVIEW_REPLY_TO,
        subject: email.subject,
        html: email.html,
        sentCount,
        sentAt: last?.created_at ?? null,
        sentTo: last?.recipient ?? null,
        problems,
        warnings,
        readyToSend: problems.length === 0,
      });
    }

    if (problems.length > 0) return json({ error: problems.join(" ") }, 409);
    if (sentCount > 0 && !confirmResend) {
      return json({ error: "A review request was already sent for this order. Confirm to send a reminder." }, 409);
    }

    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: REVIEW_FROM, reply_to: REVIEW_REPLY_TO, to, subject: email.subject, html: email.html }),
    });
    const resendBody = await resp.json().catch(() => ({}));

    if (!resp.ok) {
      await supabase.from("communication_log").insert({
        order_id: o.id,
        company_id: o.company_id,
        channel: "email",
        type: "review_request",
        audience: "customer",
        recipient: to,
        subject: email.subject,
        status: "failed",
        error_message: JSON.stringify(resendBody).slice(0, 1000),
      });
      return json({ error: "Resend send failed", detail: resendBody }, 502);
    }

    await supabase.from("communication_log").insert({
      order_id: o.id,
      company_id: o.company_id,
      channel: "email",
      type: "review_request",
      audience: "customer",
      recipient: to,
      subject: email.subject,
      status: "sent",
      provider_message_id: (resendBody as { id?: string }).id ?? null,
    });
    return json({ sent: true, to, messageId: (resendBody as { id?: string }).id ?? null });
  } catch (err) {
    console.error("[send-review-request]", err);
    return json({ error: "Internal error" }, 500);
  }
});
