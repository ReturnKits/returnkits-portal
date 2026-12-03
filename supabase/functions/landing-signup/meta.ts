// supabase/functions/landing-signup/meta.ts
//
// Tells Meta that one of our Facebook or Instagram ads led to a sign-up, so the
// campaign can be pointed at people who sign up and not only people who click.
// Server to server (Meta's Conversions API): no script, pixel or cookie on the page.
//
// What is sent, and only for a visit that came from one of our Meta ads:
//   - the event name "Lead" and the time
//   - the click reference Meta itself put on the ad link (fbclid)
//   - the browser's user agent, which Meta requires for a website event
//   - the address of the free return page, without its query string
//   - the pending sign-up's id, so a retry is not counted twice
// Not sent: email, company name, network address.
//
// Secrets (Edge Function environment):
//   META_CAPI_TOKEN        Conversions API access token. Without it nothing is sent.
//   META_DATASET_ID        default 882083518259192 ("ReturnKits Website")
//   META_TEST_EVENT_CODE   optional. While set, events appear only under
//                          Test events in Events Manager and count for nothing.
//   META_API_VERSION       optional, for example v23.0. Default: Meta's own default.

export const FBCLID = /^[\w-]{10,500}$/;

export type LeadInput = { id: string; fbclid: string; userAgent: string; nowMs: number; testCode?: string };

export function leadBody(i: LeadInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    data: [{
      event_name: "Lead",
      event_time: Math.floor(i.nowMs / 1000),
      event_id: i.id,
      action_source: "website",
      event_source_url: "https://returnkits.com/free-return/",
      user_data: {
        fbc: `fb.1.${i.nowMs}.${i.fbclid}`,
        client_user_agent: i.userAgent.slice(0, 500),
      },
    }],
  };
  if (i.testCode) body.test_event_code = i.testCode;
  return body;
}

export type MetaEnv = { token?: string; dataset?: string; testCode?: string; version?: string };

// Never throws and never holds the sign-up up for long: a failure here must not cost a sign-up.
export async function sendLead(
  env: MetaEnv,
  i: Omit<LeadInput, "nowMs" | "testCode">,
  fetcher: typeof fetch = fetch,
): Promise<"sent" | "skipped" | "failed"> {
  if (!env.token || !FBCLID.test(i.fbclid) || !i.userAgent) return "skipped";
  const dataset = env.dataset || "882083518259192";
  const version = env.version && /^v\d+\.\d+$/.test(env.version) ? `${env.version}/` : "";
  try {
    const r = await fetcher(`https://graph.facebook.com/${version}${dataset}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The token travels in the body, not the address, so it cannot end up in a log line.
      body: JSON.stringify({ ...leadBody({ ...i, nowMs: Date.now(), testCode: env.testCode }), access_token: env.token }),
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok) return "sent";
    let code: unknown = "";
    try { code = (await r.json())?.error?.code; } catch { /* not JSON */ }
    console.error("landing-signup meta lead refused", r.status, code);
    return "failed";
  } catch (e) {
    console.error("landing-signup meta lead failed", (e as Error)?.name);
    return "failed";
  }
}
