// Run: node --test tests/landing-signup-meta.test.mjs   (Node 24+, which reads the .ts file directly)
import test from "node:test";
import assert from "node:assert/strict";
import { leadBody, sendLead } from "../supabase/functions/landing-signup/meta.ts";

const CLICK = "IwAR0abcDEF_123-xyz456";
const UA = "Mozilla/5.0 (iPhone)";
const ID = "0b1c2d3e-0000-4000-8000-000000000001";

function fake(status = 200, body = { events_received: 1 }) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response(JSON.stringify(body), { status }); };
  return { f, calls };
}

test("the event holds the click reference and nothing personal", () => {
  const b = leadBody({ id: ID, fbclid: CLICK, userAgent: UA, nowMs: 1796300000123 });
  const e = b.data[0];
  assert.equal(e.event_name, "Lead");
  assert.equal(e.event_time, 1796300000);
  assert.equal(e.event_id, ID);
  assert.equal(e.action_source, "website");
  assert.equal(e.event_source_url, "https://returnkits.com/free-return/");
  assert.deepEqual(Object.keys(e.user_data).sort(), ["client_user_agent", "fbc"]);
  assert.equal(e.user_data.fbc, `fb.1.1796300000123.${CLICK}`);
  assert.equal("test_event_code" in b, false);
});

test("sends to the dataset, token in the body and not in the address", async () => {
  const { f, calls } = fake();
  assert.equal(await sendLead({ token: "TOKEN" }, { id: ID, fbclid: CLICK, userAgent: UA }, f), "sent");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://graph.facebook.com/882083518259192/events");
  assert.equal(calls[0].url.includes("TOKEN"), false);
  assert.equal(calls[0].body.access_token, "TOKEN");
  assert.equal(calls[0].init.method, "POST");
});

test("test code and version are used when set", async () => {
  const { f, calls } = fake();
  await sendLead({ token: "T", dataset: "123", testCode: "TEST99", version: "v23.0" }, { id: ID, fbclid: CLICK, userAgent: UA }, f);
  assert.equal(calls[0].url, "https://graph.facebook.com/v23.0/123/events");
  assert.equal(calls[0].body.test_event_code, "TEST99");
});

test("nothing is sent without a token, without an ad click, or with a doctored click", async () => {
  const { f, calls } = fake();
  assert.equal(await sendLead({}, { id: ID, fbclid: CLICK, userAgent: UA }, f), "skipped");
  assert.equal(await sendLead({ token: "T" }, { id: ID, fbclid: "", userAgent: UA }, f), "skipped");
  assert.equal(await sendLead({ token: "T" }, { id: ID, fbclid: 'x"}],"evil":1', userAgent: UA }, f), "skipped");
  assert.equal(await sendLead({ token: "T" }, { id: ID, fbclid: CLICK, userAgent: "" }, f), "skipped");
  assert.equal(calls.length, 0);
});

test("a refusal or an outage never throws", async () => {
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal(await sendLead({ token: "T" }, { id: ID, fbclid: CLICK, userAgent: UA }, fake(400, { error: { code: 190 } }).f), "failed");
    assert.equal(await sendLead({ token: "T" }, { id: ID, fbclid: CLICK, userAgent: UA }, async () => { throw new TypeError("network"); }), "failed");
  } finally { console.error = quiet; }
});
