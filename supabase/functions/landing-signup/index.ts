// supabase/functions/landing-signup/index.ts
//
// Public endpoint behind the sign-up form on returnkits.com/free-return.
// verify_jwt: false (the visitor has no session), so everything is checked
// here or in start_landing_signup(): allowed origin, size, bot check, email,
// company, terms, blocked domains and rate limits.
//
// It never creates a company and never grants anything. It stores a pending
// sign-up and asks Supabase Auth to send its normal email. The reply is the
// same whether or not the address already has an account.
//
// Secrets (Edge Function environment):
//   TURNSTILE_SECRET       Cloudflare Turnstile secret. Without it every
//                          sign-up is refused unless the next one is set.
//   LANDING_ALLOW_NO_BOT_CHECK=local-test   local testing only
//   LANDING_ORIGINS        comma-separated origins, default returnkits.com
//   PORTAL_URL             default https://portal.returnkits.com
//   META_CAPI_TOKEN and friends: see meta.ts. Without the token nothing goes to Meta.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { sendLead } from "./meta.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ORIGINS = (Deno.env.get("LANDING_ORIGINS") ?? "https://returnkits.com,https://www.returnkits.com").split(",");
const PORTAL = Deno.env.get("PORTAL_URL") ?? "https://portal.returnkits.com";
const TURNSTILE = Deno.env.get("TURNSTILE_SECRET");
const NO_BOT_CHECK = Deno.env.get("LANDING_ALLOW_NO_BOT_CHECK") === "local-test";
const META = {
  token: Deno.env.get("META_CAPI_TOKEN"),
  dataset: Deno.env.get("META_DATASET_ID"),
  testCode: Deno.env.get("META_TEST_EVENT_CODE"),
  version: Deno.env.get("META_API_VERSION"),
};

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(URL_, SERVICE, opts);

async function hashIp(ip: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(SERVICE), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(ip)));
  return [...sig].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function human(token: unknown): Promise<boolean> {
  if (!TURNSTILE) return NO_BOT_CHECK;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret: TURNSTILE, response: token }),
      signal: AbortSignal.timeout(8000),
    });
    return (await r.json()).success === true;
  } catch {
    return false;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const ok = ORIGINS.includes(origin);
  const headers: Record<string, string> = { "content-type": "application/json", vary: "Origin", "cache-control": "no-store" };
  if (ok) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-headers"] = "content-type";
    headers["access-control-allow-methods"] = "POST, OPTIONS";
  }
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });

  if (!ok) return reply(403, { ok: false, reason: "origin" });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { ok: false, reason: "method" });

  let b: Record<string, unknown>;
  try {
    const text = await req.text();
    if (text.length > 8000) return reply(413, { ok: false, reason: "too_large" });
    b = JSON.parse(text);
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
  } catch {
    return reply(400, { ok: false, reason: "bad_request" });
  }

  try {
    if (b.step === "survey") {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(str(b.id))) return reply(400, { ok: false, reason: "bad_request" });
      const { data, error } = await admin.rpc("save_landing_survey", {
        p_id: str(b.id), p_token: str(b.token), p_reason: str(b.reason) || null, p_leavers: str(b.leavers) || null,
      });
      if (error) throw error;
      return reply(data ? 200 : 400, { ok: !!data });
    }

    // Hidden field: people never see it, simple bots fill it in. Look successful, do nothing.
    if (str(b.website)) return reply(200, { ok: true });
    if (b.terms !== true) return reply(400, { ok: false, reason: "terms_required" });
    if (!(await human(b.turnstile))) return reply(400, { ok: false, reason: "bot_check" });

    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
    const { data, error } = await admin.rpc("start_landing_signup", {
      p_email: str(b.email), p_company_name: str(b.company), p_terms_version: str(b.terms_version),
      p_attribution: b.attribution ?? {}, p_ip_hash: await hashIp(ip),
    });
    if (error) throw error;
    if (!data.ok) return reply(data.reason === "too_many" ? 429 : 400, { ok: false, reason: data.reason });

    // Sent with the service key: Supabase Auth has its own bot check for browsers, which would refuse
    // this server-side request. The visitor has already passed our Turnstile check above.
    const auth = createClient(URL_, SERVICE, opts);
    const { error: mailError } = await auth.auth.signInWithOtp({
      email: data.email,
      options: { shouldCreateUser: true, emailRedirectTo: `${PORTAL}/auth/callback?signup=${data.id}` },
    });
    if (mailError) {
      console.error("landing-signup email failed", mailError.status, mailError.code);
      return reply(502, { ok: false, reason: "email_failed" });
    }

    // The sign-up is saved and the email is on its way. If the visit came from one of our Meta ads,
    // tell Meta the ad led to a sign-up. It runs after the reply, so it can never slow or fail a sign-up.
    const lead = sendLead(META, { id: data.id, fbclid: str(b.fbclid), userAgent: req.headers.get("user-agent") ?? "" });
    const rt = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(lead); else await lead;

    return reply(200, { ok: true, id: data.id, token: data.token });
  } catch (e) {
    console.error("landing-signup failed", (e as { code?: string })?.code ?? (e as Error)?.name);
    return reply(500, { ok: false, reason: "server" });
  }
});
