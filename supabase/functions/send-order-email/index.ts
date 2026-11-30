// supabase/functions/send-order-email/index.ts
//
// Hand-written per CLAUDE.md. Renders one of the transactional emails
// (architecture §21) and sends it via Resend. Called two ways:
//   1. From Postgres triggers on `orders` (payment_status -> paid,
//      fulfilment_status -> dispatched), via pg_net.http_post -- see the
//      Phase 5 trigger migration.
//   2. From the pg_cron check-in job (checkin_sent).
//
// checkin_received ("has your kit arrived?", ship_to_new_employee orders)
// was removed 20260827: Sendcloud's "delivered" auto-complete (webhook +
// hourly scheduled poll fallback) already closes these orders out
// automatically off the outbound leg's tracking, making the manual
// "please confirm in your portal" ask redundant with a working automated
// signal rather than a needed safety net. See CLAUDE.md's "check-in
// reminders routed to the employee first" entry for the full reasoning.
//
// return_confirmed (added, then removed same week) briefly closed the loop
// for return orders once a customer self-reported posting the device back.
// Retired in 20260811090000_remove_confirm_sent.sql: a customer's own
// say-so isn't a reliable signal, and it silently exempted the order from
// the check-in nudge. Return orders now just stay 'dispatched' until either
// staff record physical receipt or (later, deferred) Sendcloud tracking
// confirms it -- checkin_sent keeps nudging every few days in the meantime,
// which is the intended behaviour now, not a gap.
//
// Templates: plain typed TypeScript functions building HTML strings, NOT
// @react-email/components + @react-email/render as architecture §21
// originally specified. Deliberate substitution, same category as pdf-lib
// over React-PDF elsewhere in this codebase: a live test (Phase 5) showed
// React's server-render path crashing at boot in this project's Deno edge
// runtime (500, no captured log line -- consistent with an npm import
// failure during module init, before any request-level code runs). The
// architectural INTENT survives -- typed functions taking typed props, one
// place per template, no copy-pasted markup -- only the specific rendering
// mechanism changes.
//
// Visual style matched against the Base44 prototype's confirmation email
// (user-supplied reference screenshot) rather than invented from scratch:
// wordmark header, order meta line, itemised pricing, a destination block
// (return address, or the new starter's shipping address), numbered
// "what happens next" steps.
//
// Auth: same shared-service_role model as the rest of this project's
// internal write API (mark_order_dispatched, generate-print-pack) --
// Authorization header must equal `Bearer <service_role key>` exactly.
// pg_net calls carry this because the trigger reads it from Vault, never
// hardcoded in SQL.
//
// Bundle-aware (architecture §21: "one email per bundle"): order_confirmation
// looks up the order's bundle_id and, if present, includes every sibling
// order in that bundle as line items in a single email, and dedupes against
// ANY of those sibling order_ids already having a sent confirmation --
// whichever order in the bundle triggers first wins, the rest are no-ops.
//
// Idempotency: checked at the application level (query communication_log
// before sending) rather than a DB unique constraint, because the shape of
// "duplicate" differs by type -- one-shot for order_confirmation/dispatched,
// but checkin_sent is expected to legitimately repeat over an order's life
// (a fresh nudge every few working days) and get their own dedupe scheme
// (the 3-day cooldown in orders_needing_checkin()).

import { createClient } from "jsr:@supabase/supabase-js@2";

// Inlined from ../_shared/sentry.ts (20260813): the deploy_edge_function
// MCP tool wasn't reliably bundling the cross-function shared import --
// repeated deploys errored "Module not found ... _shared/sentry.ts" even
// with the file included in the payload, despite the exact same shared-file
// pattern working for this function's earlier versions (presumably deployed
// via the Supabase CLI directly, which handles the real functions/
// directory structure differently than this MCP tool's bundler does).
// Inlining is the pragmatic fix rather than continuing to guess at the
// tool's path semantics -- content is otherwise identical to
// supabase/functions/_shared/sentry.ts. If other functions hit the same
// bundling issue, worth revisiting whether the shared-module pattern is
// still viable for MCP-based deploys, or whether it needs the CLI.
const SENTRY_DSN = Deno.env.get("SENTRY_DSN");

function parseDsn(dsn: string): { host: string; projectId: string; publicKey: string } | null {
  try {
    const url = new URL(dsn);
    const publicKey = url.username;
    const projectId = url.pathname.replace(/^\//, "");
    if (!publicKey || !projectId) return null;
    return { host: url.host, projectId, publicKey };
  } catch {
    return null;
  }
}

const sentryParsed = SENTRY_DSN ? parseDsn(SENTRY_DSN) : null;

function sentryEventId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function captureError(
  err: unknown,
  context: { function: string; [key: string]: unknown } = { function: "unknown" },
): void {
  console.error(`[${context.function}]`, err);
  if (!sentryParsed) return;

  const error = err instanceof Error ? err : new Error(typeof err === "string" ? err : JSON.stringify(err));
  const { function: fnName, ...extra } = context;

  const event = {
    event_id: sentryEventId(),
    timestamp: new Date().toISOString(),
    platform: "other",
    level: "error",
    logger: "edge-function",
    server_name: fnName,
    environment: Deno.env.get("SENTRY_ENVIRONMENT") ?? "production",
    tags: { function: fnName },
    extra,
    exception: {
      values: [
        {
          type: error.name || "Error",
          value: error.message,
          stacktrace: error.stack
            ? { frames: error.stack.split("\n").map((line) => ({ filename: line.trim() })) }
            : undefined,
        },
      ],
    },
  };

  const endpoint = `https://${sentryParsed.host}/api/${sentryParsed.projectId}/store/`;

  fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${sentryParsed.publicKey}, sentry_client=returnkits-edge/1.0`,
    },
    body: JSON.stringify(event),
  }).catch((sentryErr) => {
    console.error(`[${fnName}] failed to report to Sentry:`, sentryErr);
  });
}

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const resendApiKey = Deno.env.get("RESEND_API_KEY");
const FROM_ADDRESS = "ReturnKits <noreply@mail.returnkits.com>";

// Portal's own custom domain (added for the check-in reminder restructure
// below). No request "origin" header is available in this context --
// send-checkin-notifications is cron-triggered, not a browser call -- so
// this is a plain hardcoded constant, same category as FROM_ADDRESS above.
// Used only to link the orderer straight to the employee directory from
// the no_email reminder branch, so the gap is one click to fix instead of
// a message that just repeats every few days.
const PORTAL_URL = "https://portal.returnkits.com";

// ReturnKits' own internal inbox for a plain copy of every order
// confirmation (added 20260918, direct user request: "i need an order
// confirmation to me with the details orders@returnkits.com"). Same
// hardcoded-constant convention as FROM_ADDRESS/PORTAL_URL above rather
// than a settings-table row -- this is ReturnKits' own address, not
// anything customer-configurable.
const ORDERS_NOTIFICATION_EMAIL = "orders@returnkits.com";

if (!supabaseUrl || !serviceRoleKey || !resendApiKey) {
  console.error("send-order-email: missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / RESEND_API_KEY");
}

const supabase = createClient(supabaseUrl ?? "", serviceRoleKey ?? "");

type EmailType = "order_confirmation" | "dispatched" | "checkin_sent" | "return_in_transit";

const VALID_TYPES: EmailType[] = ["order_confirmation", "dispatched", "checkin_sent", "return_in_transit"];

// Fallback estimate when Sendcloud's tracking payload doesn't carry an
// expected_delivery_date (added 20260814 for return_in_transit -- see that
// section below). Judgment call, not derived from real delivery-time data;
// revisit if actual return-leg transit times suggest a different number.
const RETURN_IN_TRANSIT_FALLBACK_WORKING_DAYS = 2;

// Estimated delivery shown on the DISPATCHED email (added 20260820,
// replacing the courier name / tracking number / track button that used to
// be shown there -- see CLAUDE.md's "Dispatched email simplified" entry).
// Same reasoning as RETURN_IN_TRANSIT_FALLBACK_WORKING_DAYS above: no live
// carrier ETA is available at the moment this fires (labels are bought
// manually in Sendcloud's dashboard -- see CLAUDE.md's "Phase 6 is
// tracking-only" note -- so there's no synchronous rate/ETA call in this
// flow), so this is a plain working-day estimate off today's date via the
// same add_working_days() SQL helper. Judgment call, not derived from real
// delivery-time data; revisit if actual outbound transit times suggest a
// different number.
const DISPATCHED_ESTIMATED_DELIVERY_WORKING_DAYS = 2;

// ---- Check-in escalation tier (added 2026-08-26) -------------------------
//
// Third "final notice" stage on top of the existing first-send / follow-up
// pair for the return-order check-in reminder (checkin_sent). Counts how
// many times this exact type+audience+order combination has already been
// sent successfully (sent/delivered in communication_log) and adds one --
// 1 = first send, 2 = the pre-existing escalated follow-up, 3 = final
// notice, capped at 3 so a 4th, 5th, ... send all stay at tier 3 rather than
// climbing an unbounded ladder (direct requirement: repeats at the same
// cadence after the first tier-3 send, never becomes a new indefinite
// tier 4).
//
// Audience-agnostic since 20260827: originally computed separately per
// audience (customer vs employee), but the employee-first routing change
// that day made checkin_sent strictly either/or per order -- the employee
// gets it if eligible (notify_employee on + has an email), otherwise the
// customer gets it as a fallback, never both for the same send. With only
// one audience ever receiving a given order's checkin_sent, counting by
// audience and counting across the whole order converge to the same number
// in the overwhelming majority of cases, and simplifying to one counter
// avoids a subtle edge case: if eligibility flips mid-sequence (e.g. staff
// add a missing employee email between sends), a per-audience counter would
// have reset the newly-eligible side back to tier 1, silently re-starting
// the escalation the recipient (whichever one it now is) has actually
// already been through once.
type CheckinTier = 1 | 2 | 3;

async function computeCheckinTier(orderId: string): Promise<CheckinTier> {
  const { data: priorSends } = await supabase
    .from("communication_log")
    .select("id")
    .eq("type", "checkin_sent")
    .eq("order_id", orderId)
    .in("status", ["sent", "delivered"]);
  const priorCount = priorSends?.length ?? 0;
  return Math.min(priorCount + 1, 3) as CheckinTier;
}

// Deadline shown in the Tier 3 ("final notice") employee check-in email.
// Direct requirement: 5 working days from the send date, recomputed fresh on
// every tier-3 send (same "estimate computed fresh each time" pattern as
// DISPATCHED_ESTIMATED_DELIVERY_WORKING_DAYS / RETURN_IN_TRANSIT_FALLBACK_WORKING_DAYS
// above) via the same add_working_days() SQL helper. addWorkingDaysFallback()
// below is a deliberately approximate (no UK bank-holiday awareness)
// client-side fallback for the rare case that RPC call itself fails -- the
// alternative would be sending a final-notice email with no deadline at
// all, which defeats the point of it.
const CHECKIN_TIER3_DEADLINE_WORKING_DAYS = 5;

function addWorkingDaysFallback(start: Date, n: number): Date {
  const d = new Date(start);
  let added = 0;
  while (added < n) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) added++;
  }
  return d;
}

// Simple substring match on the free-text courier field -- outbound_courier
// isn't an enum (Sendcloud/Retool can type anything in), so this is a best
// -effort hint for which carrier-specific guidance link to show, not a
// source of truth. Unrecognised couriers just get no link, never a wrong one.
function courierGuidanceUrl(courier: string | null): string | null {
  const c = (courier ?? "").toLowerCase();
  if (c.includes("royal mail")) return "https://www.postoffice.co.uk/branch-finder";
  if (c.includes("dpd")) return DPD_PICKUP_URL;
  return null;
}

// DPD (Monitor kits) returns are dropped at a DPD Pickup point, never Royal
// Mail (user correction 20261130). Anything that isn't DPD keeps the Royal
// Mail wording, which is the standard return model.
const DPD_PICKUP_URL = "https://pickup.dpd.co.uk/";
function isDpdCourier(courier: string | null | undefined): boolean {
  return (courier ?? "").toLowerCase().includes("dpd");
}
function dropOffPlaceName(courier: string | null | undefined): string {
  return isDpdCourier(courier) ? "DPD Pickup point" : "Royal Mail drop-off point";
}

// "Laptop Kit" -> "Laptop kit", for a kit name that opens a subject line.
function sentenceCase(s: string): string {
  const l = s.toLowerCase();
  return l.charAt(0).toUpperCase() + l.slice(1);
}

// First name for greetings and second mentions (added 20261116). The portal
// stores one full-name field, so this takes the first word, and falls back
// to the full name where that would be wrong: a leading title ("Dr Sam
// Taylor"), a comma ("Taylor, Sam") or a bare initial ("J Smith").
function firstName(fullName: string): string {
  const full = fullName.trim();
  if (full.includes(",")) return full;
  const first = full.split(/\s+/)[0] ?? "";
  if (first.replace(/\./g, "").length < 2) return full;
  if (/^(mr|mrs|ms|miss|mx|dr|prof|professor|sir|dame)\.?$/i.test(first)) return full;
  return first;
}

function pence(n: number): string {
  return `£${(n / 100).toFixed(2)}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

// Single flowing line ("66 Sandhill Oval, Leeds, LS17 8EE") -- used for both
// return addresses and a new starter's shipping address, so the two
// "destination" blocks in the templates below render identically.
function formatAddressLine(line1: string | null, line2: string | null, city: string | null, postcode: string | null): string {
  return [line1, line2, city && postcode ? `${city}, ${postcode}` : city || postcode]
    .filter(Boolean)
    .map((part) => escapeHtml(part as string))
    .join(", ");
}

// Resolves employee name/email/address from EITHER a joined employees row
// OR the order-level manual-entry snapshot columns (20260813:
// orders.employee_name etc., used when the orderer typed a one-off
// recipient instead of picking from the directory -- orders_employee_source_check
// guarantees exactly one of the two is populated, never both, never
// neither). Every call site that used to read o.employees.* directly now
// goes through this so the manual path and the directory path render
// identically.
type EmployeeSource = {
  employees: { full_name: string; email: string | null; address_line1: string | null; address_line2: string | null; city: string | null; postcode: string | null; country: string | null } | null;
  employee_name: string | null;
  employee_email: string | null;
  employee_address_line1: string | null;
  employee_address_line2: string | null;
  employee_city: string | null;
  employee_postcode: string | null;
  employee_country: string | null;
};

function resolveEmployee(o: EmployeeSource): { name: string | null; email: string | null; addressLine: string } {
  if (o.employees) {
    return {
      name: o.employees.full_name,
      email: o.employees.email,
      addressLine: formatAddressLine(o.employees.address_line1, o.employees.address_line2, o.employees.city, o.employees.postcode),
    };
  }
  if (o.employee_name) {
    return {
      name: o.employee_name,
      email: o.employee_email,
      addressLine: formatAddressLine(o.employee_address_line1, o.employee_address_line2, o.employee_city, o.employee_postcode),
    };
  }
  return { name: null, email: null, addressLine: "" };
}

// ---- Shared layout ----------------------------------------------------

// Hosted in the public brand-assets Storage bucket (uploaded once via the
// one-off seed-brand-logo function) rather than the text wordmark this
// replaced -- the user supplied the actual logo file to match.
const LOGO_URL = "https://pzewknoohcqdqrrhwqrs.supabase.co/storage/v1/object/public/brand-assets/returnkits-wordmark.png";
const LOGO_IMG = `<img src="${LOGO_URL}" width="180" height="37" alt="ReturnKits" style="display:block;border:0;outline:none;text-decoration:none;height:37px;width:180px;" />`;
// Brand header redesign (20261116): white header band with the standard
// logo and a blue accent line beneath it.
const BRAND_BLUE = "#2563eb";

// Table-based, not div-based -- Outlook desktop/OWA render HTML email with
// Microsoft Word's engine, not a browser: it ignores max-width, border-radius,
// and CSS background on <a>, and margin:0 auto centering doesn't reliably
// work on <div>. A live Outlook screenshot (user-reported) showed the card
// rendering full-bleed instead of a centered 520px box, and the tracking
// button as a plain highlighted link instead of a button -- both are exactly
// the symptoms of Word-engine div/CSS limitations, not a bug in the content.
// Fix: explicit width="520" HTML attribute (not just CSS) on a real <table>,
// which Word's engine does honour, and MSO conditional comments to pin the
// width even more precisely in Outlook specifically. border-radius on the
// button still won't render in Outlook (square corners there) -- acceptable
// graceful degradation, not worth a VML round-corner hack for this size app.
//
// Second Outlook pass: the first fix pinned the width but the card still
// rendered edge-to-edge with no visible boundary in a live screenshot. Root
// cause -- background-color set only via CSS `style` on <body> and the
// outer 100%-wide table, no `bgcolor` attribute. Word ignores CSS
// background-color on table/body, so the grey page background never
// painted and the white card had nothing to contrast against. Same class of
// bug as the button fix: attribute, not just CSS. Also switched the card's
// border from shorthand (`border: 1px solid ...`) to the same three-property
// longhand already proven to work on the <hr> below -- Word's CSS parser
// drops shorthand border on tables even when it paints bgcolor correctly.
// footerNote (added 20261126): the "why you're getting this" line. Defaults
// to the orderer's wording; employee emails pass their own, since the
// employee didn't place the order.
function layout(
  previewText: string,
  bodyHtml: string,
  footerNote = "You're receiving this because you placed an order with ReturnKits.",
): string {
  return `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<!--[if mso]>
<noscript>
<xml>
<o:OfficeDocumentSettings>
<o:PixelsPerInch>96</o:PixelsPerInch>
<o:AllowPNG/>
</o:OfficeDocumentSettings>
</xml>
</noscript>
<![endif]-->
<title>${escapeHtml(previewText)}</title>
<!--[if mso]>
<style>
body, table, td, p, a, h1, h2, span, center { font-family: Arial, Helvetica, sans-serif !important; }
table { border-collapse: collapse; }
td { mso-line-height-rule: exactly; }
</style>
<![endif]-->
</head>
<body bgcolor="#f4f4f5" style="background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;padding:0;">
  <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(previewText)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f5" style="background-color:#f4f4f5;">
    <tr>
      <td align="center" bgcolor="#f4f4f5" style="background-color:#f4f4f5;padding:24px 16px;">
        <!--[if mso]>
        <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td>
        <![endif]-->
        <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background-color:#ffffff;max-width:560px;width:100%;border-color:#e5e7eb;border-style:solid;border-width:1px;border-radius:12px;overflow:hidden;">
          <tr>
            <td bgcolor="#ffffff" style="background-color:#ffffff;padding:28px 36px 24px;">${LOGO_IMG}</td>
          </tr>
          <tr>
            <td height="3" bgcolor="${BRAND_BLUE}" style="background-color:${BRAND_BLUE};height:3px;line-height:3px;font-size:1px;mso-line-height-rule:exactly;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:36px;">
              ${bodyHtml}
              <hr style="border-color:#e5e7eb;border-style:solid;border-width:1px 0 0;margin:28px 0 16px;" />
              <p style="font-size:12px;color:#9ca3af;margin:0 0 8px;">
                <a href="https://returnkits.com" style="color:#9ca3af;text-decoration:none;">returnkits.com</a>
                &nbsp;·&nbsp;
                <a href="mailto:support@returnkits.com" style="color:#9ca3af;text-decoration:none;">support@returnkits.com</a>
              </p>
              <p style="font-size:11px;color:#c4c8ce;margin:0;">UK Nationwide IT Asset Recovery. ${escapeHtml(footerNote)}</p>
            </td>
          </tr>
        </table>
        <!--[if mso]>
        </td></tr></table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function metaRow(label: string, value: string): string {
  return `<tr>
    <td style="padding:6px 0;font-size:13px;color:#6b7280;">${escapeHtml(label)}</td>
    <td style="padding:6px 0;font-size:13px;color:#111827;font-weight:600;text-align:right;">${value}</td>
  </tr>`;
}

function field(label: string, value: string): string {
  return `<div style="margin:0 0 12px;">
    <p style="font-size:12px;color:#6b7280;margin:0;">${escapeHtml(label)}</p>
    <p style="font-size:14px;color:#111827;font-weight:600;margin:0;">${escapeHtml(value)}</p>
  </div>`;
}

// A single "who/where this is going" block -- shared markup for a return
// order's return address and a ship-to-new-employee order's recipient, so
// both templates present destination info identically.
function destinationBlock(heading: string, name: string, addressLine: string): string {
  return `<h2 style="font-size:14px;font-weight:700;color:#111827;margin:24px 0 8px;">${escapeHtml(heading)}</h2>
    <p style="font-size:14px;color:#111827;margin:0 0 2px;font-weight:600;">${escapeHtml(name)}</p>
    <p style="font-size:14px;color:#374151;margin:0;line-height:20px;">${addressLine}</p>`;
}

// Plain bold number instead of a circular badge -- border-radius doesn't
// render in Outlook's Word engine (see layout()'s comment), so the earlier
// version showed as a small blue square rather than a circle. Rather than
// fight it with a VML circle for three list items, drop the shape and keep
// just the bold coloured numeral -- reads cleanly in every client.
function numberedSteps(steps: string[]): string {
  const rows = steps
    .map(
      (step, i) => `<tr>
        <td style="width:20px;vertical-align:top;padding:6px 8px 6px 0;font-size:13px;font-weight:700;color:#2563eb;">${i + 1}.</td>
        <td style="padding:6px 0;font-size:14px;color:#374151;">${escapeHtml(step)}</td>
      </tr>`,
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;margin:0 0 20px;">${rows}</table>`;
}

// ---- Order confirmation (bundle-aware) --------------------------------

type ConfirmationLine = {
  reference: string;
  kitLabel: string;
  serviceType: string;
  priceExVatPence: number;
  employeeName: string | null;
  employeeAddress: string | null;
};
type ReturnAddress = { label: string | null; address_line1: string; address_line2: string | null; city: string; postcode: string; country: string };

function buildOrderConfirmationEmail(props: {
  companyName: string;
  createdAt: string;
  lines: ConfirmationLine[];
  bundleReference: string | null;
  returnAddress: ReturnAddress | null;
}): string {
  const totalExVat = props.lines.reduce((sum, l) => sum + l.priceExVatPence, 0);
  // VAT line removed 2026-08-26: ReturnKits' actual VAT rate was set to 0%
  // in the database on 2026-08-18 (not VAT-registered), and VAT display
  // language was stripped from the portal and invoice PDF the next day --
  // this template was missed in that pass and was still hardcoding a local
  // 20% calculation, showing a live "VAT (20%)" line and a 20%-inflated
  // total that didn't match what the customer was actually charged. Fixed
  // the same way the portal/invoice pages were: collapse to a single Total
  // row rather than computing a rate this template has no real per-line
  // access to anyway (it isn't sent kit_types.vat_rate/cover_tiers.vat_rate
  // per line -- and every rate in the DB is 0% regardless).
  const totalIncVat = totalExVat;

  const refs = props.lines.map((l) => l.reference);
  const primaryRef = refs[0] ?? "";
  const moreCount = refs.length - 1;
  // Not deduped -- matches the reference design, which lists one kit label
  // per line item ("Laptop Kit, Laptop Kit, Laptop Kit") rather than a
  // unique set. Order confirmations are short-lived reads; repetition here
  // mirrors the line items below it rather than compressing them away.
  const kitLabelsJoined = props.lines.map((l) => l.kitLabel).join(", ");
  const uniqueKitLabels = [...new Set(props.lines.map((l) => l.kitLabel))].join(", ");

  const lineItems = props.lines
    .map(
      (line) => `<tr>
        <td style="padding:8px 0;font-size:14px;color:#111827;border-bottom:1px solid #f3f4f6;">${escapeHtml(line.kitLabel)}</td>
        <td style="padding:8px 0;font-size:14px;color:#111827;text-align:right;vertical-align:top;border-bottom:1px solid #f3f4f6;">${pence(line.priceExVatPence)}</td>
      </tr>`,
    )
    .join("");

  const hasReturn = props.lines.some((l) => l.serviceType === "return");
  const hasShipToEmployee = props.lines.some((l) => l.serviceType !== "return");
  const steps: string[] = ["We dispatch within 1 working day"];
  if (hasReturn) steps.push("Recipient packs the device securely", "Device returned via prepaid tracked label");
  if (hasShipToEmployee) steps.push("New starter receives and sets up their kit");

  const returnAddressLine = props.returnAddress
    ? formatAddressLine(props.returnAddress.address_line1, props.returnAddress.address_line2, props.returnAddress.city, props.returnAddress.postcode)
    : "";
  const returnBlock = props.returnAddress
    ? destinationBlock("Return destination", props.returnAddress.label ?? props.companyName, returnAddressLine)
    : "";

  // One block per distinct new-starter recipient -- lets whoever placed the
  // order double-check the name/address before it ships, since the employee
  // themself never sees this email (CLAUDE.md: employees never log in, and
  // only orders.created_by is ever emailed).
  const seenEmployees = new Set<string>();
  const shippingBlocks = props.lines
    .filter((l) => l.serviceType !== "return" && l.employeeName)
    .filter((l) => {
      const key = `${l.employeeName}|${l.employeeAddress}`;
      if (seenEmployees.has(key)) return false;
      seenEmployees.add(key);
      return true;
    })
    .map((l) => destinationBlock("Shipping to", l.employeeName as string, l.employeeAddress ?? ""))
    .join("");

  const body = `
    <p style="font-size:12px;color:#9ca3af;margin:0 0 4px;">Order ${escapeHtml(primaryRef)}${moreCount > 0 ? ` (+${moreCount} more)` : ""} · ${formatDate(props.createdAt)}</p>
    <h1 style="font-size:22px;font-weight:700;color:#111827;margin:0 0 16px;">Your order is confirmed</h1>
    <p style="font-size:14px;line-height:22px;color:#374151;margin:0 0 20px;">Hi ${escapeHtml(props.companyName)}, thank you for your order. We've received payment and your ${escapeHtml(kitLabelsJoined)} is now being prepared for dispatch — you'll get another email with tracking details as soon as it's on its way.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 20px;">
      ${metaRow("Order ID", refs.join(", "))}
      ${metaRow("Order date", formatDate(props.createdAt))}
      ${metaRow("Kit types", uniqueKitLabels)}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">
      ${lineItems}
      <tr><td style="padding:10px 0 0;font-size:15px;color:#111827;font-weight:700;">Total paid</td><td style="padding:10px 0 0;font-size:15px;color:#111827;font-weight:700;text-align:right;">${pence(totalIncVat)}</td></tr>
    </table>
    ${returnBlock}
    ${shippingBlocks}
    <h2 style="font-size:14px;font-weight:700;color:#111827;margin:24px 0 12px;">What happens next</h2>
    ${numberedSteps(steps)}
    <p style="font-size:13px;line-height:20px;color:#6b7280;margin:20px 0 0;">Questions about your order? Just reply to this email, or reach us at <a href="mailto:support@returnkits.com" style="color:#2563eb;text-decoration:none;">support@returnkits.com</a>.</p>
  `;

  return layout(`Order confirmed — ${primaryRef}${moreCount > 0 ? ` (+${moreCount} more)` : ""}`, body);
}

// ---- Internal order confirmation copy (added 20260918) ------------------
//
// A plain summary sent to ReturnKits' own inbox (ORDERS_NOTIFICATION_EMAIL)
// every time a customer's order_confirmation goes out, so staff have their
// own visibility into new orders without checking the portal or Retool.
// Reuses the exact same bundle-aware data the customer copy is built from
// (lines/bundleReference/returnAddress) rather than re-querying anything --
// this is a second render of the same order, not a new lookup.
//
// Deliberately keeps pricing and reference numbers -- this codebase's own
// "employee never sees pricing" rule (see the employee-facing templates
// above) exists to keep that data away from the leaver/new-starter, not
// from ReturnKits' own staff, who are exactly who this copy is for.
function buildInternalOrderConfirmationEmail(props: {
  companyName: string;
  placedByEmail: string;
  createdAt: string;
  lines: ConfirmationLine[];
  bundleReference: string | null;
  returnAddress: ReturnAddress | null;
}): string {
  const totalExVat = props.lines.reduce((sum, l) => sum + l.priceExVatPence, 0);

  const refs = props.lines.map((l) => l.reference);
  const primaryRef = refs[0] ?? "";
  const moreCount = refs.length - 1;
  const uniqueKitLabels = [...new Set(props.lines.map((l) => l.kitLabel))].join(", ");

  const lineItems = props.lines
    .map(
      (line) => `<tr>
        <td style="padding:8px 0;font-size:14px;color:#111827;border-bottom:1px solid #f3f4f6;">${escapeHtml(line.kitLabel)} <span style="color:#9ca3af;">(${escapeHtml(line.reference)})</span></td>
        <td style="padding:8px 0;font-size:14px;color:#111827;text-align:right;vertical-align:top;border-bottom:1px solid #f3f4f6;">${pence(line.priceExVatPence)}</td>
      </tr>`,
    )
    .join("");

  const returnAddressLine = props.returnAddress
    ? formatAddressLine(props.returnAddress.address_line1, props.returnAddress.address_line2, props.returnAddress.city, props.returnAddress.postcode)
    : "";
  const returnBlock = props.returnAddress
    ? destinationBlock("Return destination", props.returnAddress.label ?? props.companyName, returnAddressLine)
    : "";

  // Same per-recipient dedupe as the customer copy's own shipping blocks --
  // one block per distinct new-starter address, not one per line item.
  const seenEmployees = new Set<string>();
  const shippingBlocks = props.lines
    .filter((l) => l.serviceType !== "return" && l.employeeName)
    .filter((l) => {
      const key = `${l.employeeName}|${l.employeeAddress}`;
      if (seenEmployees.has(key)) return false;
      seenEmployees.add(key);
      return true;
    })
    .map((l) => destinationBlock("Shipping to", l.employeeName as string, l.employeeAddress ?? ""))
    .join("");

  const body = `
    <p style="font-size:12px;color:#9ca3af;margin:0 0 4px;">Order ${escapeHtml(primaryRef)}${moreCount > 0 ? ` (+${moreCount} more)` : ""} · ${formatDate(props.createdAt)}</p>
    <h1 style="font-size:22px;font-weight:700;color:#111827;margin:0 0 16px;">New order placed</h1>
    <p style="font-size:14px;line-height:22px;color:#374151;margin:0 0 20px;">${escapeHtml(props.companyName)} has placed a new order in the portal.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 20px;">
      ${metaRow("Company", props.companyName)}
      ${metaRow("Placed by", props.placedByEmail)}
      ${metaRow("Order ID", refs.join(", "))}
      ${props.bundleReference ? metaRow("Bundle", props.bundleReference) : ""}
      ${metaRow("Order date", formatDate(props.createdAt))}
      ${metaRow("Kit types", uniqueKitLabels)}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">
      ${lineItems}
      <tr><td style="padding:10px 0 0;font-size:15px;color:#111827;font-weight:700;">Total paid</td><td style="padding:10px 0 0;font-size:15px;color:#111827;font-weight:700;text-align:right;">${pence(totalExVat)}</td></tr>
    </table>
    ${returnBlock}
    ${shippingBlocks}
  `;

  return layout(`New order — ${props.companyName} — ${primaryRef}${moreCount > 0 ? ` (+${moreCount} more)` : ""}`, body);
}

// ---- Dispatched ---------------------------------------------------------

// Table-cell-with-bgcolor button, not a styled <a> -- Outlook's Word engine
// ignores CSS `background` on links entirely, which is what made this render
// as a plain highlighted link instead of a button (see layout()'s comment).
// bgcolor is an HTML attribute, not CSS, and Word honours it reliably.
function trackButton(url: string): string {
  return primaryButton(url, "Track your delivery");
}

// ---- Brand-header building blocks (added 20261116) ----------------------
// Same Outlook rules as above: colours via bgcolor attributes on table
// cells, borders as longhand, rounded corners treated as a bonus that Word
// simply drops.

// Full-width button, the single main action in an email. Outlook ignores
// padding on <a>, which would shrink the button to a thin strip with only
// the text clickable, so Outlook gets a VML "bulletproof" button instead
// (488px = the 560px card minus its 36px side padding). Every other client
// gets the plain table version.
function primaryButton(url: string, label: string): string {
  const href = escapeHtml(url);
  const text = escapeHtml(label);
  return `<!--[if mso]>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px;"><tr><td>
<v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${href}" style="height:48px;v-text-anchor:middle;width:488px;" arcsize="17%" stroke="f" fillcolor="${BRAND_BLUE}">
<w:anchorlock/>
<center style="color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;">${text}</center>
</v:roundrect>
</td></tr></table>
<![endif]-->
<!--[if !mso]><!-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px;"><tr>
    <td align="center" bgcolor="${BRAND_BLUE}" style="background-color:${BRAND_BLUE};border-radius:8px;">
      <a href="${href}" style="display:block;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:14px 18px;text-align:center;">${text}</a>
    </td>
  </tr></table>
<!--<![endif]-->`;
}

// Small spaced capitals above the heading, e.g. "ON ITS WAY". Upper-cased
// in the text itself rather than with text-transform, which some Outlook
// versions drop.
function eyebrow(text: string): string {
  return `<p style="font-size:11px;line-height:16px;letter-spacing:1.5px;font-weight:700;color:${BRAND_BLUE};margin:0 0 8px;mso-line-height-rule:exactly;">${escapeHtml(text.toUpperCase())}</p>`;
}

// Tinted panel with a blue left rule, for the one fact that matters most.
function highlightPanel(label: string, value: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;"><tr>
    <td bgcolor="#f3f6fd" style="background-color:#f3f6fd;border-left-color:${BRAND_BLUE};border-left-style:solid;border-left-width:3px;padding:14px 18px;">
      <p style="font-size:12px;line-height:16px;color:#6b7280;margin:0 0 2px;">${escapeHtml(label)}</p>
      <p style="font-size:17px;line-height:24px;color:#111827;font-weight:700;margin:0;">${escapeHtml(value)}</p>
    </td>
  </tr></table>`;
}

// Label/value rows (order reference, service, kit) under a thin rule.
function detailsTable(rows: [string, string][]): string {
  const body = rows
    .map(
      ([label, value]) => `<tr>
        <td style="padding:10px 0;font-size:14px;color:#6b7280;border-bottom-color:#eef0f3;border-bottom-style:solid;border-bottom-width:1px;">${escapeHtml(label)}</td>
        <td align="right" style="padding:10px 0;font-size:14px;color:#111827;font-weight:600;text-align:right;border-bottom-color:#eef0f3;border-bottom-style:solid;border-bottom-width:1px;">${escapeHtml(value)}</td>
      </tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:16px 0 0;">${body}</table>`;
}

// Same wording as the Print Pack's "Service" line.
function serviceLabel(serviceType: string): string {
  return serviceType === "return" ? "Return" : "Ship to new employee";
}

// Section heading used inside the redesigned emails.
function sectionHeading(text: string): string {
  return `<h2 style="font-size:15px;font-weight:700;color:#111827;margin:28px 0 12px;">${escapeHtml(text)}</h2>`;
}

// "Wednesday 18 November" -- the arrival date reads better with the day name
// and without the year in a highlight panel.
function formatArrivalDate(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/London" });
}

// Shared drop-off numbered steps + courier guidance link -- used by
// buildEmployeeDispatchedEmail (the normal case: the employee is the one
// who actually packs and posts the device, so they get the real
// instructions) and, as a fallback, by buildDispatchedEmail's customer copy
// when notify_employee is off and there's no other channel to deliver
// these instructions through. Factored out 20260820 during the logic
// review below rather than duplicated across both templates.
//
// Home-collection line (added 20260821, same day as the wider Royal Mail
// return-model change): free drop-off is still the default numbered steps
// above, but the employee can instead scan the QR code already printed on
// the physical instruction card in the box to self-book a Royal Mail home
// collection for 30p (Royal Mail's real "Parcel Collect" service, booked
// at royalmail.com/collection -- confirmed via web search, and explicitly
// NOT the same product as Royal Mail's own "Labels to Go" QR code, which
// does label printing at a shop rather than booking a collection -- see
// the CLAUDE.md entry for this feature). No QR image is generated here --
// the card is already physically in the box, confirmed by the user -- this
// is purely a one-line pointer to it. ReturnKits has no visibility into
// whether this option gets used (no booking-time signal from Royal Mail),
// and the 30p is charged by Royal Mail directly to the employee -- zero
// financial involvement for ReturnKits either way, so nothing here needs
// to touch pricing/invoicing.
function dropOffSteps(courier: string): string {
  const guidanceUrl = courierGuidanceUrl(courier);
  const isDpd = isDpdCourier(courier);
  return `
    ${numberedSteps([
      "Pack the device securely using the materials enclosed in the kit",
      // The prepaid label comes already applied to the mailing bag
      // (confirmed by the user 20261116), so there's nothing to attach.
      "Seal it in the mailing bag provided — the prepaid return label is already on it, so there's nothing to print or attach",
      isDpd
        ? "Drop it off at your nearest DPD Pickup point (use the link below to find one)"
        : guidanceUrl
          ? `Drop it off with ${escapeHtml(courier)} (use the link below to find a drop-off point)`
          : `Drop it off with ${escapeHtml(courier)}`,
    ])}
    ${guidanceUrl ? `<p style="margin:0 0 20px;"><a href="${escapeHtml(guidanceUrl)}" style="color:#2563eb;font-size:13px;text-decoration:none;font-weight:600;">${isDpd ? "Find a DPD Pickup point" : "Find a drop-off point"} →</a></p>` : ""}
    ${isDpd ? "" : `<p style="font-size:14px;line-height:22px;color:#374151;margin:0 0 20px;">
      Prefer someone to collect it instead? Scan the QR code on the instruction card inside the box to book a Royal Mail home collection for 30p — pick a day you know you'll be in.
    </p>`}
  `;
}

function buildDispatchedEmail(props: {
  companyName: string;
  reference: string;
  kitLabel: string;
  serviceType: string;
  courier: string;
  estimatedDeliveryDate: string | null;
  employeeName: string | null;
  employeeAddress: string | null;
  notifyEmployee: boolean;
}): string {
  const isReturn = props.serviceType === "return";

  // Same reasoning as the confirmation email's shipping block -- the person
  // reading this isn't the recipient, so show them who/where it's going.
  const shippingBlock = !isReturn && props.employeeName ? destinationBlock("Shipping to", props.employeeName, props.employeeAddress ?? "") : "";

  // Courier name + tracking number + track button removed 20260820 (direct
  // user request) in favour of a plain estimated-delivery line -- see
  // DISPATCHED_ESTIMATED_DELIVERY_WORKING_DAYS above. Same "around ...
  // estimates can shift" caveat style as the return_in_transit email, for
  // the same reason: this is a working-day estimate, not a carrier-sourced
  // promise.
  // Reworded 20261116 (wording review with the user): the date is our own
  // working-day estimate, not the courier's, so it no longer says "courier
  // estimates"; it is now part of the opening sentence, which also names who
  // the kit is going to.
  // Brand-header redesign (20261116): the date moved out of the sentence into
  // a highlight panel.
  const etaPanel = props.estimatedDeliveryDate
    ? highlightPanel("Estimated arrival", formatArrivalDate(props.estimatedDeliveryDate))
    : "";

  // First name only throughout the body (user request 20261116); the full
  // name appears only in the new-starter "Shipping to" address block.
  const employeeShort = escapeHtml(props.employeeName ? firstName(props.employeeName) : "the recipient");
  // "A Laptop Kit" / "An Accessories Kit".
  const kitArticle = /^[aeiou]/i.test(props.kitLabel.trim()) ? "an" : "a";
  // Lower case in running text (user request 20261116): "a laptop kit".
  // Return orders say "laptop return kit" so the heading names the service.
  const kitBase = props.kitLabel.toLowerCase().trim();
  const kitLower = escapeHtml(
    isReturn ? (kitBase.endsWith(" kit") ? `${kitBase.slice(0, -4)} return kit` : `${kitBase} return kit`) : kitBase,
  );
  const toOrFor = isReturn ? "to" : "for";
  const portalLine = primaryButton(`${PORTAL_URL}/orders`, "View order in portal");

  // Reframed 20260820 -- a code review the user asked for flagged a real
  // logic bug here: this email goes to the ORDERER, not the person who
  // physically has the box. For a return order that's the employee, who
  // packs and hands over/posts the device -- the previous copy gave direct
  // second-person packing instructions ("Pack the device...", "Drop it
  // off...") to someone who usually can't act on them. Now this is purely
  // informational whenever the employee has their own copy to act on (see
  // buildEmployeeDispatchedEmail below, which now carries the real
  // step-by-step + courier link), and only falls back to full instructions
  // here when notify_employee is off -- since then this IS the only place
  // they exist at all, and the orderer needs to relay them manually.
  let nextStepsBlock: string;
  if (!isReturn) {
    // "we'll follow up to confirm" removed 20261116: that follow-up email
    // (checkin_received) was retired 20260827, so nothing is sent.
    nextStepsBlock = `<p style="font-size:14px;line-height:22px;color:#6b7280;margin:20px 0 0;">Nothing further needed from you.</p>${portalLine}`;
  } else {
    // Genericized 20260821 alongside the reminder copy -- "pack and post"
    // assumed drop-off specifically, which is no longer the only option
    // now that a QR code in the box lets the employee self-book a 30p
    // Royal Mail home collection instead. See dropOffSteps()'s own comment
    // for the full context. The old staff-booked "courier collection"
    // wording was removed 20261116: ReturnKits no longer arranges
    // collections, so every return uses the drop-off wording.
    const methodLine =
      `${employeeShort.charAt(0).toUpperCase()}${employeeShort.slice(1)} packs the device into the mailing bag provided, which already has the prepaid return label on it, and drops it off. They can also book a home collection using the QR code in the box, if that's easier.`;

    if (props.notifyEmployee) {
      nextStepsBlock = `
        ${sectionHeading("What happens next")}
        <p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 4px;">${methodLine}</p>
        <p style="font-size:14px;line-height:22px;color:#6b7280;margin:12px 0 0;">We've emailed ${employeeShort} the instructions, so there is nothing further needed from you.</p>
        ${portalLine}
      `;
    } else {
      nextStepsBlock = `
        ${sectionHeading("What happens next")}
        <p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 12px;">${methodLine}</p>
        <p style="font-size:14px;line-height:22px;color:#6b7280;margin:0 0 12px;">Employee notifications aren't turned on for this order, so here's what to pass on to ${employeeShort}:</p>
        ${dropOffSteps(props.courier)}
        ${portalLine}
      `;
    }
  }

  const body = `
    ${eyebrow("Dispatched")}
    <h1 style="font-size:24px;line-height:32px;font-weight:700;color:#111827;margin:0 0 12px;">${kitArticle === "an" ? "An" : "A"} ${kitLower} is on its way ${toOrFor} ${employeeShort}</h1>
    <p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 20px;">We've dispatched ${kitArticle} ${kitLower} ${toOrFor} ${employeeShort}.</p>
    ${etaPanel}
    ${detailsTable([
      ["Order", props.reference],
      ["Service", serviceLabel(props.serviceType)],
      ["Kit", sentenceCase(props.kitLabel)],
    ])}
    ${shippingBlock}
    ${nextStepsBlock}
  `;

  return layout(`${sentenceCase(props.kitLabel)} sent to ${props.employeeName ? firstName(props.employeeName) : "the recipient"} — ${props.reference}`, body);
}

// ---- Check-in: have you sent it back? (return orders) -------------------

// No longer asks the customer to confirm anything -- confirm_sent was
// removed (20260811090000_remove_confirm_sent.sql) because a self-reported
// "yes I sent it" isn't verifiable. This is now a plain reminder with no
// action to take beyond actually posting the device; orders_needing_checkin()
// keeps sending this every few days for as long as the order sits in
// 'dispatched', which is the point -- reminders continue until it's
// actually sent.
//
// The orderer isn't the one holding the device (the kit ships to the
// employee's address, not theirs), so a bare "please post it back"
// instruction doesn't fit them -- this is a visibility/escalation signal
// for whoever's managing the offboarding, not a direct action request.
// Added 20260816: the copy now tells the orderer whether the employee is
// also being nudged directly, and if not, *why* -- three distinct states,
// not one generic fallback, because the two "not notified" reasons are
// different in kind: notify_off is the orderer's own choice at order
// creation (nothing broken, they can act on it by following up
// themselves), whereas no_email is a real data gap they could go fix
// (add the employee's email to the directory) so notifications work
// correctly going forward. Collapsing those two into one message would
// have repeated the same inaccuracy problem the 'notified' claim itself
// would have had if shown unconditionally.
//
// Narrowed to two values 20260827: the employee-first routing change that
// day means the customer only ever receives checkin_sent when the employee
// ISN'T being notified directly (notify_employee off, or no email on file)
// -- when the employee IS eligible, they get it instead and the customer
// gets nothing for this event. "notified" is therefore no longer a state
// the customer-facing template can ever be asked to render; the branch was
// removed outright rather than left dead, matching this project's own
// practice elsewhere (see confirm_sent's full removal).
type CheckinSentEmployeeStatus = "notify_off" | "no_email";

// "Kit" on its own is ambiguous once a company has more than one return in
// flight -- device_reference (asset tag / serial, optional at order
// creation) disambiguates when it's present, without changing anything for
// the majority of orders that don't set it.
// Royal Mail drop-off locator (added 20261014, direct user request: reminders
// should tell the employee to drop the device at their nearest Royal Mail
// drop-off point and link to the locator). The locator asks for a postcode
// itself, so the link is deliberately generic -- nothing is prefilled.
const ROYAL_MAIL_DROP_OFF_URL = "https://www.royalmail.com/find-locations?size=Medium";

function findDropOffLink(asButton: boolean, courier: string | null): string {
  // Button for the employee, since it's their main action; a plain link for
  // the orderer, whose main action is the portal button. Restyled 20261116.
  // DPD returns link to DPD's own Pickup finder (20261130).
  const url = isDpdCourier(courier) ? DPD_PICKUP_URL : ROYAL_MAIL_DROP_OFF_URL;
  const place = isDpdCourier(courier) ? "DPD Pickup point" : "drop-off point";
  const link = asButton
    ? primaryButton(url, `Find your nearest ${place}`)
    : `<p style="margin:0 0 12px;"><a href="${url}" style="color:${BRAND_BLUE};font-size:15px;text-decoration:none;font-weight:600;">Find the nearest ${place} →</a></p>`;
  return `${link}
    <p style="font-size:13px;line-height:20px;color:#6b7280;margin:0 0 14px;${asButton ? "text-align:center;" : ""}">Enter a postcode to find the closest one.</p>
    ${isDpdCourier(courier) ? "" : `<p style="font-size:15px;line-height:22px;color:#111827;font-weight:700;margin:0 0 14px;">The label shows when to post by.</p>`}`;
}

function deviceLabel(kitLabel: string, deviceReference: string | null): string {
  return deviceReference ? `${kitLabel} (${escapeHtml(deviceReference)})` : escapeHtml(kitLabel);
}

// Restructured 20260820 off a direct question from the user ("if you were
// to restructure the email reminders, how would you structure them?").
// Two real gaps in the previous single-shape reminder:
//
// 1. It used the same "please post it back" copy regardless of
//    return_method -- but a courier-collection order has nothing for
//    anyone to post; the eligibility gate below (orders_needing_checkin())
//    now only fires this for a collection order once its collection_date
//    has passed without the leg moving to in_transit/completed, so the
//    honest framing here is "this looks like a missed collection," not a
//    generic nag.
// 2. The no_email branch just repeated "we don't have an email on file"
//    forever with nothing actionable in the email itself. It now links
//    straight to the employee directory so the orderer can fix the actual
//    gap in one click, rather than being told about it on a loop.
function buildCheckinSentEmail(props: {
  companyName: string;
  reference: string;
  kitLabel: string;
  deviceReference: string | null;
  employeeName: string | null;
  employeeStatus: CheckinSentEmployeeStatus;
  tier: CheckinTier;
  courier: string | null;
}): string {
  // Restyled 20261116 to match the brand-header dispatch emails: label above
  // the heading, first name only in the body, order/kit in a details list,
  // and a portal button. Returns go to the ordering company's own address,
  // never to ReturnKits, so the copy says "sent back to you", not "back
  // with us" (user correction 20261116).
  const who = escapeHtml(props.employeeName ? firstName(props.employeeName) : "the recipient");
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  const kitValue = props.deviceReference
    ? `${sentenceCase(props.kitLabel)} (${props.deviceReference})`
    : sentenceCase(props.kitLabel);
  const details = detailsTable([
    ["Order", props.reference],
    ["Kit", kitValue],
  ]);
  const employeeDirectoryLink = `<a href="${PORTAL_URL}/employees" style="color:${BRAND_BLUE};text-decoration:none;font-weight:600;">employee directory</a>`;
  const p = (html: string) => `<p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 14px;">${html}</p>`;
  const portalButton = primaryButton(`${PORTAL_URL}/orders`, "View order in portal");
  const whatTheyDo = `
    ${sectionHeading(`What ${who} needs to do`)}
    ${p(`${Who} just needs to pack the device in the mailing bag provided and drop it off at their nearest ${dropOffPlaceName(props.courier)}. Everything they need is already in the box.`)}
    ${findDropOffLink(false, props.courier)}
  `;

  // Tier 3 ("final notice", added 2026-08-26): unified copy regardless of
  // return_method -- direct requirement ("both order types") -- unlike
  // tiers 1/2 below, which still branch on drop-off vs collection.
  // Employee-status-aware, same split used everywhere else in this file --
  // narrowed to two branches 20260827 (see CheckinSentEmployeeStatus's own
  // comment): the "notified" case can't occur here anymore, since a
  // notified employee is the one getting emailed directly now, not the
  // customer.
  if (props.tier === 3) {
    const reason =
      props.employeeStatus === "notify_off"
        ? `${p(`We haven't been able to remind ${who} directly, since employee notifications weren't turned on for this order.`)}
           ${p(`This is a final nudge before we flag it as outstanding, so you may want to follow up with them directly.`)}`
        : `${p(`We don't have an email on file for ${who}, so we haven't been able to remind them directly.`)}
           ${p(`This is a final nudge before we flag it as outstanding. You may want to follow up with them directly, or add their email in the ${employeeDirectoryLink} so future reminders reach them.`)}`;
    const tier3Body = `
      ${eyebrow("Final reminder")}
      <h1 style="font-size:24px;line-height:32px;font-weight:700;color:#111827;margin:0 0 16px;">Still outstanding</h1>
      ${p(`${Who}'s device still hasn't been sent back to you, despite several reminders.`)}
      ${reason}
      ${details}
      ${whatTheyDo}
      ${portalButton}
    `;
    return layout(`Still outstanding — ${props.reference}`, tier3Body);
  }

  const followUp =
    props.employeeStatus === "notify_off"
      ? `You may want to follow up with them directly, as employee notifications weren't turned on for this order.`
      : `You may want to follow up with them directly, as we don't have an email on file for them. Add one in the ${employeeDirectoryLink} and future reminders will reach them directly.`;

  const body = `
    ${eyebrow("Reminder")}
    <h1 style="font-size:24px;line-height:32px;font-weight:700;color:#111827;margin:0 0 16px;">Just a reminder</h1>
    ${p(`${Who}'s device hasn't been sent back to you yet. ${followUp}`)}
    ${details}
    ${whatTheyDo}
    ${portalButton}
  `;
  return layout(`Reminder: please drop off the device — ${props.reference}`, body);
}

// ---- Return in transit (return orders, added 20260814) ------------------
//
// Fires once, when a return order's fulfilment_status moves
// dispatched -> in_transit off the return leg's tracking number (the
// courier's first scan after the leaver hands the box over) -- see
// apply_sendcloud_tracking_event()/apply_sendcloud_poll_result() and the
// two Edge Functions that call them. Deliberately customer-only, never an
// employee copy: the leaver has already done their part by the time this
// fires and has no portal access to check anything further, so there's
// nothing for them to act on -- see the design discussion in CLAUDE.md.
// Changed 20261016 (direct user request): no estimated arrival date (the
// carrier estimate was wrong on a real customer email) and no "collected"
// wording (returns go in at a Royal Mail drop-off point, not a collection).
// The estimatedArrivalDate prop/caller param was removed with it; callers
// that still send it in the request body are simply ignored.
function buildReturnInTransitEmail(props: {
  companyName: string;
  reference: string;
  kitLabel: string;
  courier: string;
  trackingNumber: string;
  trackingUrl: string | null;
}): string {
  const trackingBlock = `
    ${field("Courier", props.courier)}
    ${field("Tracking number", props.trackingNumber)}
    ${props.trackingUrl ? trackButton(props.trackingUrl) : ""}
  `;

  const body = `
    <p style="font-size:12px;color:#9ca3af;margin:0 0 4px;">Order ${escapeHtml(props.reference)}</p>
    <h1 style="font-size:22px;font-weight:700;color:#111827;margin:0 0 16px;">Your return is on its way back</h1>
    <p style="font-size:14px;line-height:22px;color:#374151;margin:0 0 20px;">The device is on its way back.</p>
    ${trackingBlock}
    <p style="font-size:13px;line-height:20px;color:#6b7280;margin:20px 0 0;">Nothing further to do on your end.</p>
  `;

  return layout(`Return in progress — ${props.reference}`, body);
}

// ---- Employee-facing copies (20260813, dispatched + checkin_sent only) --
//
// Passive notices to the employee named on the order (orders.employee_id ->
// employees.email) -- NOT the portal user who placed it. Deliberately
// minimal: no pricing, no reference number, no company billing detail, per
// the explicit "I don't want the employee to get order details" ask. Only
// built for 'dispatched' and 'checkin_sent' -- see the accompanying
// migration's comment for why those two specifically and not
// order_confirmation. (checkin_received no longer exists at all as of
// 20260827 -- see the top-of-file comment.)

function buildEmployeeDispatchedEmail(props: {
  employeeName: string;
  companyName: string;
  serviceType: string;
  courier: string;
  trackingUrl: string | null;
  kitLabel: string;
  estimatedDeliveryDate: string | null;
}): string {
  const isReturn = props.serviceType === "return";
  const kit = escapeHtml(props.kitLabel.toLowerCase());
  // Brand-header redesign (20261116): date in a highlight panel.
  const etaPanel = props.estimatedDeliveryDate
    ? highlightPanel("Estimated arrival", formatArrivalDate(props.estimatedDeliveryDate))
    : "";
  const questionsLine = `<p style="font-size:14px;line-height:22px;color:#6b7280;margin:20px 0 0;">Any questions, just reply to this email.</p>`;
  // Same bold line the reminders use. Left off for DPD (monitor kits), whose
  // returns go in at a DPD Pickup point, not a Royal Mail posting.
  const postByLine = props.courier.toLowerCase().includes("dpd")
    ? ""
    : `<p style="font-size:15px;line-height:22px;color:#111827;font-weight:700;margin:0 0 12px;">The label shows when to post by.</p>`;

  // Rewritten 20260820 (same review as buildDispatchedEmail above): this is
  // the person who actually has the box, so this is where the real
  // step-by-step + courier-specific guidance link belongs -- it used to
  // only exist in the customer's copy, addressed to someone who couldn't
  // act on it. Also now branches on return_method: when a collection has
  // been arranged, there's nothing to drop off or look up, just a date to
  // expect the courier.
  let whatNext: string;
  if (!isReturn) {
    whatNext = `<p style="font-size:14px;line-height:22px;color:#374151;margin:16px 0 0;">
         Nothing else to do once it arrives — it's ready to use.
       </p>`;
  } else {
    // Staff-booked courier collection wording removed 20261116 (no longer
    // offered); every return uses the drop-off steps.
    whatNext = `
      ${sectionHeading("When it arrives")}
      ${dropOffSteps(props.courier)}
      ${postByLine}
    `;
  }

  // Reworded 20261116 (wording review with the user): names the kit instead
  // of "a ReturnKits box" and says why it is coming. The arrival estimate
  // sits in the panel below.
  const intro = isReturn
    ? `${escapeHtml(props.companyName)} has asked us to help you send back your work device. Your ${kit} is on its way, with packaging and a mailing bag that already has the prepaid return label on it.`
    : `${escapeHtml(props.companyName)} has arranged a delivery for you. Your ${kit} is on its way.`;

  const body = `
    ${eyebrow("On its way")}
    <h1 style="font-size:24px;line-height:32px;font-weight:700;color:#111827;margin:0 0 16px;">Your ${kit} is on its way</h1>
    <p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 4px;">Hi ${escapeHtml(firstName(props.employeeName))},</p>
    <p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 20px;">
      ${intro}
    </p>
    ${etaPanel}
    ${detailsTable([
      ["Service", serviceLabel(props.serviceType)],
      ["Kit", sentenceCase(props.kitLabel)],
    ])}
    ${props.trackingUrl ? trackButton(props.trackingUrl) : ""}
    ${whatNext}
    ${questionsLine}
  `;
  return layout(
    `Your ${props.kitLabel.toLowerCase()} from ${props.companyName} is on its way`,
    body,
    `You're receiving this because ${props.companyName} arranged a ReturnKits kit for you.`,
  );
}

// Branches on return_method (added 20260820, same restructure as the
// customer copy above): a "please post it back" instruction is simply
// wrong for a collection order -- the employee didn't post anything and
// isn't the one who can rebook a missed courier, so the collection variant
// is deliberately reassuring rather than instructional. No device_reference
// here, unlike the customer copy -- an employee only ever has one open
// return of their own, so there's nothing to disambiguate.
//
// isFollowUp (added 20260820, same day): the first nudge and every nudge
// after it used to be byte-for-byte identical -- orders_needing_checkin()
// just re-fires the same email every 3 days for as long as the order sits
// in 'dispatched'/hasn't been collected, with no sense of "we've already
// asked." Direct user request: escalate tone on the repeat sends so the
// employee actually notices it's still open, without turning the first,
// perfectly reasonable reminder into something naggy. Deliberately a single
// escalated tier (not first/second/third/... each firmer) -- this project's
// own established discipline is to accept the smallest defensible v1 rather
// than build an unbounded tone ladder nobody asked for; every send from the
// second onward reuses the same escalated copy.
//
// The two branches escalate differently on purpose, not symmetrically: for
// drop-off, whether it goes back is genuinely the employee's own action, so
// the escalated copy can reasonably ask them to act and explain why it
// matters (security, accountability for company hardware). For collection,
// the employee has nothing left to do -- a missed pickup is a courier/ops
// problem -- so escalating by pressuring them would be both unfair and
// inaccurate; instead it just makes clear the issue is still open and asks
// for one small assist (make sure it's somewhere obviously collectable)
// rather than implying they're at fault.
function buildEmployeeCheckinSentEmail(props: {
  employeeName: string;
  companyName: string | null;
  tier: CheckinTier;
  deadlineDate: string | null;
  courier: string | null;
}): string {
  const place = dropOffPlaceName(props.courier);
  // Restyled 20261116 to match the brand-header dispatch emails: label above
  // the heading, the deadline in a highlight panel, and the drop-off finder
  // as a button. The device goes back to the employer's own address, never
  // to ReturnKits, so nothing here says it is "coming back to us" (user
  // correction 20261116).
  const companyDisplay = props.companyName ? escapeHtml(props.companyName) : "your employer";
  const deadlineDisplay = props.deadlineDate ? escapeHtml(formatArrivalDate(props.deadlineDate)) : "the date above";
  const first = escapeHtml(firstName(props.employeeName));
  const p = (html: string) => `<p style="font-size:15px;line-height:24px;color:#374151;margin:0 0 14px;">${html}</p>`;
  const muted = (html: string) => `<p style="font-size:14px;line-height:22px;color:#6b7280;margin:0 0 14px;">${html}</p>`;
  const h1 = (text: string) => `<h1 style="font-size:24px;line-height:32px;font-weight:700;color:#111827;margin:0 0 16px;">${escapeHtml(text)}</h1>`;
  const deadlinePanel = (label: string) => (props.deadlineDate ? highlightPanel(label, formatArrivalDate(props.deadlineDate)) : "");
  const replyLine = p("If there's a reason this hasn't happened yet, for example the device is lost or damaged, just reply and let us know and we'll sort it from there.");

  let previewText: string;
  let body: string;

  // Tier 3 ("final notice", added 2026-08-26): fires on the 3rd send onward
  // and repeats at the same cadence after that (see computeCheckinTier()).
  // Adds a real deadline date, an invitation to reply if something's wrong,
  // and a plain statement that the employer will be told if it's still
  // outstanding. (The staff-booked collection variants were removed
  // 20261116; collections are no longer offered.)
  if (props.tier === 3) {
    previewText = "One last reminder — please drop off your old device";
    body = `
      ${eyebrow("Final reminder")}
      ${h1("One last reminder")}
      ${p(`Hi ${first}, we've reached out about this twice now and your old device still hasn't been sent back to ${companyDisplay}. Please pack it in the mailing bag provided and drop it off at your nearest ${place}. Everything you need is already in the box.`)}
      ${deadlinePanel("Please drop it off by")}
      ${findDropOffLink(true, props.courier)}
      ${replyLine}
      ${muted(`After ${deadlineDisplay}, we'll need to let ${companyDisplay} know this is still outstanding.`)}
    `;
  } else if (props.tier === 2) {
    previewText = "Still outstanding — please drop off your old device";
    body = `
      ${eyebrow("Second reminder")}
      ${h1("Still waiting on this one")}
      ${p(`Hi ${first}, we sent a reminder about this already, but your old device still hasn't been sent back to ${companyDisplay}.`)}
      ${p(`Please pack it in the mailing bag provided and drop it off at your nearest ${place}. Everything you need is already in the box.`)}
      ${findDropOffLink(true, props.courier)}
      ${muted("Getting company devices back promptly keeps them secure and properly accounted for, and closes this out for you.")}
    `;
  } else {
    previewText = "Reminder: please drop off your old device";
    body = `
      ${eyebrow("Reminder")}
      ${h1("Just a reminder")}
      ${p(`Hi ${first}, please pack your old device in the mailing bag provided and drop it off at your nearest ${place}, so it can go back to ${companyDisplay}. Everything you need is already in the box.`)}
      ${findDropOffLink(true, props.courier)}
    `;
  }
  return layout(
    previewText,
    body,
    `You're receiving this because ${props.companyName ?? "your employer"} arranged a ReturnKits kit for you.`,
  );
}

// Fires alongside the customer-facing send for 'dispatched'/'checkin_sent'
// only, independent of whether the customer send above succeeded -- these
// are two separate recipients and one failing shouldn't block the other.
// Silently no-ops if the order's employee has no email on file (an optional
// field) or if the event type isn't one of the two this applies to.
// Inherits the caller's notification_preferences gate for free -- this is
// only ever invoked after that check has already passed.
async function sendEmployeeCopy(props: {
  type: EmailType;
  order: { id: string; service_type: string; company: { id: string; name: string } };
  employeeEmail: string | null;
  employeeName: string | null;
  courier: string | null;
  trackingUrl: string | null;
  notifyEmployee: boolean;
  kitLabel?: string;
  estimatedDeliveryDate?: string | null;
}): Promise<void> {
  if (props.type !== "dispatched" && props.type !== "checkin_sent") return;
  const kitLabel = props.kitLabel ?? "Kit";
  // Per-order opt-in (20260813, orders.notify_employee -- off by default).
  // The person placing the order decides, order by order, whether the
  // named employee gets these nudges at all. This sits ON TOP OF the
  // employee-has-no-email check below and the caller's own
  // notification_preferences gate -- all three must clear for a send.
  if (!props.notifyEmployee) return;
  if (!props.employeeEmail || !props.employeeName) return;

  const recipient = props.employeeEmail;

  // tier (added 20260820, extended to a 3rd stage 20260826, made
  // audience-agnostic 20260827): how many prior sent/delivered checkin_sent
  // nudges does this order already have, across whichever audience actually
  // received them? See computeCheckinTier()'s own comment for why it counts
  // rather than just checking existence, why it caps at 3, and why it
  // stopped filtering by audience -- see buildEmployeeCheckinSentEmail's own
  // comment for why tier 3 is one escalated ceiling, not an increasing
  // ladder, and why the two return_method branches escalate differently.
  // Doesn't apply to 'dispatched' -- that's a one-shot send, there's no
  // "follow-up" case for it.
  let tier: CheckinTier = 1;
  let deadlineDate: string | null = null;
  if (props.type === "checkin_sent") {
    tier = await computeCheckinTier(props.order.id);
    if (tier === 3) {
      try {
        const { data: fallbackDate } = await supabase.rpc("add_working_days", {
          p_start: new Date().toISOString().slice(0, 10),
          p_n: CHECKIN_TIER3_DEADLINE_WORKING_DAYS,
        });
        deadlineDate = typeof fallbackDate === "string" ? fallbackDate : null;
      } catch (err) {
        captureError(err, { function: "send-order-email", orderId: props.order.id, step: "add_working_days (checkin tier 3 deadline)" });
      }
      if (!deadlineDate) {
        // Defensive fallback if the RPC itself failed -- see
        // addWorkingDaysFallback()'s own comment. A tier-3 "final notice"
        // with no deadline at all defeats the point of the email, so this
        // degrades to an approximate client-side calculation rather than
        // sending one without a date.
        deadlineDate = addWorkingDaysFallback(new Date(), CHECKIN_TIER3_DEADLINE_WORKING_DAYS).toISOString().slice(0, 10);
      }
    }
  }

  const subject =
    props.type === "dispatched"
      ? `Your ${kitLabel.toLowerCase()} from ${props.order.company.name} is on its way`
      : tier === 3
        ? "One last reminder — please drop off your old device"
        : tier === 2
          ? "Still outstanding — please drop off your old device"
          : "Reminder: please drop off your old device";

  // One-shot for dispatched, scoped to this order specifically (not
  // bundle-aware like the customer confirmation -- an employee only cares
  // about their own kit, not any siblings in the same bundle). checkin_sent
  // needs no separate idempotency check here: orders_needing_checkin()'s own
  // 3-day cooldown already prevents this function being invoked again too
  // soon, and it looks at the type across both audiences.
  if (props.type === "dispatched") {
    const { data: existing } = await supabase
      .from("communication_log")
      .select("id")
      .eq("type", "dispatched")
      .eq("audience", "employee")
      .eq("order_id", props.order.id)
      .in("status", ["sent", "delivered"])
      .limit(1);
    if (existing && existing.length > 0) return;
  }

  const { data: suppressed } = await supabase
    .from("suppressed_recipients")
    .select("email")
    .eq("email", recipient.toLowerCase())
    .maybeSingle();

  if (suppressed) {
    await supabase.from("communication_log").insert({
      order_id: props.order.id,
      company_id: props.order.company.id,
      channel: "email",
      type: props.type,
      audience: "employee",
      recipient,
      subject,
      status: "suppressed",
    });
    return;
  }

  const html =
    props.type === "dispatched"
      ? buildEmployeeDispatchedEmail({
          employeeName: props.employeeName,
          companyName: props.order.company.name,
          serviceType: props.order.service_type,
          courier: props.courier ?? "Courier",
          trackingUrl: props.trackingUrl,
          kitLabel,
          estimatedDeliveryDate: props.estimatedDeliveryDate ?? null,
        })
      : buildEmployeeCheckinSentEmail({
          employeeName: props.employeeName,
          companyName: props.order.company.name,
          tier,
          deadlineDate,
          courier: props.courier,
        });

  try {
    const resendResp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: FROM_ADDRESS, to: recipient, subject, html }),
    });
    const resendBody = await resendResp.json().catch(() => ({}));

    await supabase.from("communication_log").insert({
      order_id: props.order.id,
      company_id: props.order.company.id,
      channel: "email",
      type: props.type,
      audience: "employee",
      recipient,
      subject,
      status: resendResp.ok ? "sent" : "failed",
      provider_message_id: resendResp.ok ? (resendBody.id ?? null) : null,
      error_message: resendResp.ok ? null : JSON.stringify(resendBody).slice(0, 1000),
    });

    if (!resendResp.ok) {
      captureError(new Error(`Resend send failed (employee copy): ${JSON.stringify(resendBody).slice(0, 500)}`), {
        function: "send-order-email",
        orderId: props.order.id,
        type: props.type,
        audience: "employee",
      });
    }
  } catch (err) {
    captureError(err, {
      function: "send-order-email",
      orderId: props.order.id,
      type: props.type,
      audience: "employee",
      step: "employee copy",
    });
  }
}

// Fires once per order_confirmation send (bundle-aware, same dedupe scope
// as the customer copy -- whichever order in a bundle triggers first wins)
// to ReturnKits' own inbox. Sits alongside sendEmployeeCopy() as a second
// "extra recipient" helper but is simpler: no per-company opt-in, and no
// suppression-list check -- ORDERS_NOTIFICATION_EMAIL is ReturnKits' own
// inbox, not a customer/employee address that can bounce into the
// suppression list.
//
// Called from handleRequest's order_confirmation branch before the
// customer's own suppression check, so a suppressed/bounced customer
// address never blocks staff's own copy. It IS still gated by the earlier
// notification_enabled(company_id, 'order_confirmation') check at the top
// of handleRequest, since that check returns before any of this order's
// data is even loaded -- if a company has muted their own order
// confirmations, staff's internal copy is skipped along with it. Accepted
// as a known, narrow edge case rather than threading a bypass through that
// earlier gate for one rarely-used combination.
async function sendInternalOrderConfirmationCopy(props: {
  orderIds: string[];
  primaryOrderId: string;
  companyId: string;
  companyName: string;
  placedByEmail: string;
  createdAt: string;
  lines: ConfirmationLine[];
  bundleReference: string | null;
  returnAddress: ReturnAddress | null;
}): Promise<void> {
  const { data: existing } = await supabase
    .from("communication_log")
    .select("id")
    .eq("type", "order_confirmation")
    .eq("audience", "internal")
    .in("order_id", props.orderIds)
    .in("status", ["sent", "delivered"])
    .limit(1);
  if (existing && existing.length > 0) return;

  const refs = props.lines.map((l) => l.reference);
  const subject =
    refs.length > 1
      ? `New order — ${props.companyName} — ${refs[0]} (+${refs.length - 1} more)`
      : `New order — ${props.companyName} — ${refs[0]}`;

  const html = buildInternalOrderConfirmationEmail({
    companyName: props.companyName,
    placedByEmail: props.placedByEmail,
    createdAt: props.createdAt,
    lines: props.lines,
    bundleReference: props.bundleReference,
    returnAddress: props.returnAddress,
  });

  try {
    const resendResp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: FROM_ADDRESS, to: ORDERS_NOTIFICATION_EMAIL, subject, html }),
    });
    const resendBody = await resendResp.json().catch(() => ({}));

    await supabase.from("communication_log").insert({
      order_id: props.primaryOrderId,
      company_id: props.companyId,
      channel: "email",
      type: "order_confirmation",
      audience: "internal",
      recipient: ORDERS_NOTIFICATION_EMAIL,
      subject,
      status: resendResp.ok ? "sent" : "failed",
      provider_message_id: resendResp.ok ? (resendBody.id ?? null) : null,
      error_message: resendResp.ok ? null : JSON.stringify(resendBody).slice(0, 1000),
    });

    if (!resendResp.ok) {
      captureError(new Error(`Resend send failed (internal order confirmation copy): ${JSON.stringify(resendBody).slice(0, 500)}`), {
        function: "send-order-email",
        orderId: props.primaryOrderId,
        type: "order_confirmation",
        audience: "internal",
      });
    }
  } catch (err) {
    captureError(err, {
      function: "send-order-email",
      orderId: props.primaryOrderId,
      type: "order_confirmation",
      audience: "internal",
      step: "internal order confirmation copy",
    });
  }
}

// ---- Handler --------------------------------------------------------------

Deno.serve(async (req: Request) => {
  try {
    return await handleRequest(req);
  } catch (err) {
    captureError(err, { function: "send-order-email" });
    return new Response(JSON.stringify({ error: "Internal error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

async function handleRequest(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405 });
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  if (authHeader !== `Bearer ${serviceRoleKey}`) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  let body: { orderId?: unknown; type?: unknown; estimatedArrivalDate?: unknown; employeeOnly?: unknown };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400 });
  }

  const orderId = typeof body.orderId === "string" ? body.orderId : null;
  const type = typeof body.type === "string" ? (body.type as EmailType) : null;
  if (!orderId || !type || !VALID_TYPES.includes(type)) {
    return new Response(JSON.stringify({ error: "orderId and a valid type are required" }), { status: 400 });
  }
  // return_in_transit only: an ISO date the caller (sendcloud-webhook or
  // poll-sendcloud-tracking) resolved from Sendcloud's own
  // expected_delivery_date field on the tracking payload. Optional --
  // falls back to a working-day estimate below when absent.
  const callerEstimatedArrivalDate = typeof body.estimatedArrivalDate === "string" ? body.estimatedArrivalDate : null;
  // employeeOnly (added 20261130): staff resend of just the employee's
  // "kit is on its way" copy, e.g. when notify_employee was switched on after
  // the order was dispatched. Never touches the customer copy. Still one-shot
  // per order: sendEmployeeCopy() skips if an employee dispatched email was
  // already sent or delivered.
  const employeeOnly = body.employeeOnly === true;
  if (employeeOnly && type !== "dispatched") {
    return new Response(JSON.stringify({ error: "employeeOnly is only supported for type 'dispatched'" }), { status: 400 });
  }

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select(
      `id, reference, bundle_id, service_type, price_ex_vat_pence, created_by, created_at, return_address_id,
       outbound_courier, outbound_tracking_number, outbound_tracking_url,
       return_courier, return_tracking_number, return_tracking_url, employee_id, notify_employee,
       employee_name, employee_email, employee_address_line1, employee_address_line2, employee_city, employee_postcode, employee_country,
       return_method, collection_date, device_reference,
       company:companies(id, name), kit_types(label),
       employees(full_name, email, address_line1, address_line2, city, postcode, country)`,
    )
    .eq("id", orderId)
    .maybeSingle();

  if (orderError || !order) {
    return new Response(JSON.stringify({ error: "Order not found", detail: orderError }), { status: 404 });
  }

  const o = order as unknown as {
    id: string;
    reference: string;
    bundle_id: string | null;
    service_type: string;
    price_ex_vat_pence: number;
    created_by: string | null;
    created_at: string;
    return_address_id: string | null;
    outbound_courier: string | null;
    outbound_tracking_number: string | null;
    outbound_tracking_url: string | null;
    return_courier: string | null;
    return_tracking_number: string | null;
    return_tracking_url: string | null;
    employee_id: string | null;
    notify_employee: boolean;
    employee_name: string | null;
    employee_email: string | null;
    employee_address_line1: string | null;
    employee_address_line2: string | null;
    employee_city: string | null;
    employee_postcode: string | null;
    employee_country: string | null;
    return_method: "drop_off" | "collection";
    collection_date: string | null;
    device_reference: string | null;
    company: { id: string; name: string } | null;
    kit_types: { label: string } | null;
    employees: { full_name: string; email: string | null; address_line1: string | null; address_line2: string | null; city: string | null; postcode: string | null; country: string | null } | null;
  };

  if (!o.company) {
    return new Response(JSON.stringify({ error: "Order has no company" }), { status: 500 });
  }

  const resolvedEmployee = resolveEmployee(o);
  const employeeAddress = resolvedEmployee.addressLine || null;

  // notification_preferences gate (architecture §5: checked before every send)
  const { data: enabled } = await supabase.rpc("notification_enabled", {
    p_company_id: o.company.id,
    p_event_type: type,
  });
  if (enabled === false) {
    return new Response(JSON.stringify({ skipped: true, reason: "notifications disabled for this event type" }), { status: 200 });
  }

  if (employeeOnly) {
    if (!o.notify_employee) {
      return new Response(JSON.stringify({ skipped: true, reason: "employee notifications are off for this order" }), { status: 200 });
    }
    if (!resolvedEmployee.email) {
      return new Response(JSON.stringify({ skipped: true, reason: "no employee email on file" }), { status: 200 });
    }
    let estimatedDeliveryDate: string | null = null;
    try {
      const { data: fallbackDate } = await supabase.rpc("add_working_days", {
        p_start: new Date().toISOString().slice(0, 10),
        p_n: DISPATCHED_ESTIMATED_DELIVERY_WORKING_DAYS,
      });
      estimatedDeliveryDate = typeof fallbackDate === "string" ? fallbackDate : null;
    } catch (err) {
      captureError(err, { function: "send-order-email", orderId: o.id, step: "add_working_days (employee-only resend)" });
    }
    await sendEmployeeCopy({
      type,
      order: { id: o.id, service_type: o.service_type, company: o.company },
      employeeEmail: resolvedEmployee.email,
      employeeName: resolvedEmployee.name,
      courier: o.outbound_courier,
      trackingUrl: o.outbound_tracking_url,
      notifyEmployee: o.notify_employee,
      kitLabel: o.kit_types?.label ?? "Kit",
      estimatedDeliveryDate,
    });
    const { data: latest } = await supabase
      .from("communication_log")
      .select("status, recipient, created_at")
      .eq("order_id", o.id)
      .eq("type", "dispatched")
      .eq("audience", "employee")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return new Response(JSON.stringify({ employeeOnly: true, latest }), { status: 200 });
  }

  // Recipient: the person who actually placed the order.
  let recipientEmail: string | null = null;
  if (o.created_by) {
    const { data: creator } = await supabase.from("users").select("email").eq("id", o.created_by).maybeSingle();
    recipientEmail = creator?.email ?? null;
  }
  if (!recipientEmail) {
    return new Response(JSON.stringify({ error: "No recipient email found for this order's creator" }), { status: 500 });
  }

  // Bundle-aware order_confirmation: gather sibling orders, dedupe across all of them.
  let siblingOrderIds = [o.id];
  let confirmationLines: ConfirmationLine[] = [
    {
      reference: o.reference,
      kitLabel: o.kit_types?.label ?? "Kit",
      serviceType: o.service_type,
      priceExVatPence: o.price_ex_vat_pence,
      employeeName: resolvedEmployee.name,
      employeeAddress,
    },
  ];
  let bundleReference: string | null = null;
  let returnAddressId: string | null = o.return_address_id;

  if (type === "order_confirmation" && o.bundle_id) {
    const { data: bundle } = await supabase.from("bundles").select("reference").eq("id", o.bundle_id).maybeSingle();
    bundleReference = bundle?.reference ?? null;

    const { data: siblings } = await supabase
      .from("orders")
      .select(
        `id, reference, service_type, price_ex_vat_pence, return_address_id, created_at, kit_types(label),
         employee_name, employee_email, employee_address_line1, employee_address_line2, employee_city, employee_postcode, employee_country,
         employees(full_name, email, address_line1, address_line2, city, postcode, country)`,
      )
      .eq("bundle_id", o.bundle_id)
      // A kit cancelled before payment (cancel-pending-order) stays in the
      // bundle but wasn't paid for, so it doesn't belong on the confirmation.
      .neq("fulfilment_status", "cancelled")
      .order("created_at", { ascending: true });

    if (siblings && siblings.length > 0) {
      siblingOrderIds = siblings.map((s) => s.id as string);
      confirmationLines = siblings.map((s) => {
        const resolved = resolveEmployee(s as unknown as EmployeeSource);
        return {
          reference: s.reference as string,
          kitLabel: (s as unknown as { kit_types: { label: string } | null }).kit_types?.label ?? "Kit",
          serviceType: s.service_type as string,
          priceExVatPence: s.price_ex_vat_pence as number,
          employeeName: resolved.name,
          employeeAddress: resolved.addressLine || null,
        };
      });
      const withReturnAddress = siblings.find((s) => s.return_address_id);
      returnAddressId = (withReturnAddress?.return_address_id as string | undefined) ?? null;
    }
  }

  // Idempotency: for one-shot types, skip if any sibling order already has a sent/delivered row.
  // return_in_transit is naturally one-shot too -- the dispatched -> in_transit
  // transition it's triggered from only ever fires once per return leg -- but
  // this check is a defensive second layer, same reasoning as the other two.
  if (type === "order_confirmation" || type === "dispatched" || type === "return_in_transit") {
    const { data: existing } = await supabase
      .from("communication_log")
      .select("id")
      .eq("type", type)
      .in("order_id", siblingOrderIds)
      .in("status", ["sent", "delivered"])
      .limit(1);
    if (existing && existing.length > 0) {
      return new Response(JSON.stringify({ skipped: true, reason: "already sent" }), { status: 200 });
    }
  }

  // Resolve the return address to show on the confirmation email: the
  // order's own return_address_id if set, else the company's default.
  let returnAddress: ReturnAddress | null = null;
  if (type === "order_confirmation" && confirmationLines.some((l) => l.serviceType === "return")) {
    if (returnAddressId) {
      const { data: addr } = await supabase
        .from("addresses")
        .select("label, address_line1, address_line2, city, postcode, country")
        .eq("id", returnAddressId)
        .maybeSingle();
      returnAddress = (addr as ReturnAddress | null) ?? null;
    }
    if (!returnAddress) {
      const { data: addr } = await supabase
        .from("addresses")
        .select("label, address_line1, address_line2, city, postcode, country")
        .eq("company_id", o.company.id)
        .eq("is_default_return", true)
        .maybeSingle();
      returnAddress = (addr as ReturnAddress | null) ?? null;
    }
  }

  // ---- Render ----
  let subject: string;
  let html: string;
  // Hoisted so the employee's dispatched copy shows the same estimate.
  let dispatchedEstimatedDeliveryDate: string | null = null;

  if (type === "order_confirmation") {
    const refs = confirmationLines.map((l) => l.reference);
    subject = refs.length > 1 ? `Order confirmed — ${refs[0]} (+${refs.length - 1} more)` : `Order confirmed — ${refs[0]}`;
    html = buildOrderConfirmationEmail({
      companyName: o.company.name,
      createdAt: o.created_at,
      lines: confirmationLines,
      bundleReference,
      returnAddress,
    });
  } else if (type === "dispatched") {
    subject = `${sentenceCase(o.kit_types?.label ?? "Kit")} sent to ${resolvedEmployee.name ? firstName(resolvedEmployee.name) : "the recipient"} — ${o.reference}`;

    // No live carrier ETA is available at this point (labels are bought
    // manually in Sendcloud's dashboard -- see CLAUDE.md's "Phase 6 is
    // tracking-only" note -- so there's no synchronous rate/ETA call here).
    // Same fallback pattern as the return_in_transit branch below: a plain
    // working-day estimate off today's date via the add_working_days() SQL
    // helper.
    let estimatedDeliveryDate: string | null = null;
    try {
      const { data: fallbackDate } = await supabase.rpc("add_working_days", {
        p_start: new Date().toISOString().slice(0, 10),
        p_n: DISPATCHED_ESTIMATED_DELIVERY_WORKING_DAYS,
      });
      estimatedDeliveryDate = typeof fallbackDate === "string" ? fallbackDate : null;
    } catch (err) {
      captureError(err, { function: "send-order-email", orderId: o.id, step: "add_working_days fallback (dispatched)" });
      estimatedDeliveryDate = null;
    }
    dispatchedEstimatedDeliveryDate = estimatedDeliveryDate;

    html = buildDispatchedEmail({
      companyName: o.company.name,
      reference: o.reference,
      kitLabel: o.kit_types?.label ?? "Kit",
      serviceType: o.service_type,
      courier: o.outbound_courier ?? "your courier",
      estimatedDeliveryDate,
      employeeName: resolvedEmployee.name,
      employeeAddress,
      notifyEmployee: o.notify_employee,
    });
  } else if (type === "checkin_sent") {
    // Employee-first routing (added 20260827, direct user request): the
    // portal's own communication log already gives the ordering company
    // full visibility into an order's status, so they shouldn't also be
    // emailed about it when the employee -- who has no portal access at
    // all -- can be reminded directly instead. Exactly one audience ever
    // receives a given checkin_sent send: the employee if eligible
    // (notify_employee on + has an email on file), otherwise the customer
    // as a fallback, so an order is never left completely unreminded just
    // because the employee channel isn't available. Computed here first,
    // mirroring sendEmployeeCopy()'s own eligibility check exactly, so the
    // two can never disagree about which audience gets it.
    const employeeEligible = o.notify_employee && !!resolvedEmployee.email;

    if (employeeEligible) {
      await sendEmployeeCopy({
        type,
        order: { id: o.id, service_type: o.service_type, company: o.company },
        employeeEmail: resolvedEmployee.email,
        employeeName: resolvedEmployee.name,
        courier: o.return_courier ?? o.outbound_courier,
        trackingUrl: o.outbound_tracking_url,
        notifyEmployee: o.notify_employee,
      });
      return new Response(JSON.stringify({ skipped: true, reason: "employee eligible, customer copy suppressed" }), { status: 200 });
    }

    // Tier (added 20260826, made audience-agnostic 20260827): counts prior
    // sent/delivered checkin_sent rows for this order -- see
    // computeCheckinTier()'s own comment. The separate "Collection check"
    // subject for staff-booked collections was removed 20261116
    // (collections are no longer offered).
    const customerTier = await computeCheckinTier(o.id);
    subject =
      customerTier === 3
        ? `Still outstanding — ${resolvedEmployee.name ?? "the recipient"}'s device`
        : `Reminder: please drop off the device — ${o.reference}`;
    // Reaching this point already proves !employeeEligible, so
    // employeeStatus can only ever be notify_off or no_email here -- see
    // CheckinSentEmployeeStatus's own comment for why "notified" was
    // removed as a possible value entirely rather than left theoretically
    // reachable.
    const employeeStatus: CheckinSentEmployeeStatus = !o.notify_employee ? "notify_off" : "no_email";
    html = buildCheckinSentEmail({
      companyName: o.company.name,
      reference: o.reference,
      kitLabel: o.kit_types?.label ?? "Kit",
      deviceReference: o.device_reference,
      employeeName: resolvedEmployee.name,
      employeeStatus,
      tier: customerTier,
      courier: o.return_courier ?? o.outbound_courier,
    });
  } else {
    // return_in_transit: no estimated arrival date (removed 20261016).
    subject = `Return in progress — ${o.reference}`;
    html = buildReturnInTransitEmail({
      companyName: o.company.name,
      reference: o.reference,
      kitLabel: o.kit_types?.label ?? "Kit",
      courier: o.return_courier ?? "Courier",
      trackingNumber: o.return_tracking_number ?? "—",
      trackingUrl: o.return_tracking_url,
    });
  }

  // Internal staff copy (added 20260918, direct user request: "i need an
  // order confirmation to me with the details orders@returnkits.com") --
  // fires before the customer's own suppression check, so it's independent
  // of whether the customer's own copy is suppressed or later fails to
  // send via Resend.
  if (type === "order_confirmation") {
    await sendInternalOrderConfirmationCopy({
      orderIds: siblingOrderIds,
      primaryOrderId: o.id,
      companyId: o.company.id,
      companyName: o.company.name,
      placedByEmail: recipientEmail,
      createdAt: o.created_at,
      lines: confirmationLines,
      bundleReference,
      returnAddress,
    });
  }

  // Suppression check (Phase 5: resend-webhook populates this on hard
  // bounce / spam complaint). Checked last, right before the network call,
  // so a recipient suppressed mid-request (unlikely, but the check is
  // cheap) still gets caught.
  const { data: suppressed } = await supabase
    .from("suppressed_recipients")
    .select("email")
    .eq("email", recipientEmail.toLowerCase())
    .maybeSingle();

  if (suppressed) {
    await supabase.from("communication_log").insert({
      order_id: o.id,
      company_id: o.company.id,
      channel: "email",
      type,
      audience: "customer",
      recipient: recipientEmail,
      subject,
      status: "suppressed",
    });
    return new Response(JSON.stringify({ skipped: true, reason: "recipient is suppressed" }), { status: 200 });
  }

  // ---- Send via Resend ----
  const resendResp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: FROM_ADDRESS,
      to: recipientEmail,
      subject,
      html,
    }),
  });

  const resendBody = await resendResp.json().catch(() => ({}));

  // Employee-facing copy (dispatched/checkin_sent only) -- independent of
  // whether the customer send above succeeded or failed.
  await sendEmployeeCopy({
    type,
    order: { id: o.id, service_type: o.service_type, company: o.company },
    employeeEmail: resolvedEmployee.email,
    employeeName: resolvedEmployee.name,
    courier: o.outbound_courier,
    trackingUrl: o.outbound_tracking_url,
    notifyEmployee: o.notify_employee,
    kitLabel: o.kit_types?.label ?? "Kit",
    estimatedDeliveryDate: dispatchedEstimatedDeliveryDate,
  });

  if (!resendResp.ok) {
    await supabase.from("communication_log").insert({
      order_id: o.id,
      company_id: o.company.id,
      channel: "email",
      type,
      audience: "customer",
      recipient: recipientEmail,
      subject,
      status: "failed",
      error_message: JSON.stringify(resendBody).slice(0, 1000),
    });
    captureError(new Error(`Resend send failed: ${JSON.stringify(resendBody).slice(0, 500)}`), {
      function: "send-order-email",
      orderId: o.id,
      type,
    });
    return new Response(JSON.stringify({ error: "Resend send failed", detail: resendBody }), { status: 502 });
  }

  await supabase.from("communication_log").insert({
    order_id: o.id,
    company_id: o.company.id,
    channel: "email",
    type,
    audience: "customer",
    recipient: recipientEmail,
    subject,
    status: "sent",
    provider_message_id: resendBody.id ?? null,
  });

  return new Response(JSON.stringify({ sent: true, messageId: resendBody.id ?? null }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
