// Landing page sign-ups (20261130). See
// supabase/migrations/20261130120000_landing_signup.sql.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { adminClient, anonClient, clientAsUser, createAuthUser } from "./helpers";

const emails: string[] = [];
const domain = () => `land-${crypto.randomUUID().slice(0, 8)}.co.uk`;
const work = (d = domain()) => {
  const e = `hr-${crypto.randomUUID().slice(0, 8)}@${d}`;
  emails.push(e);
  return e;
};
const start = async (email: string, over: Record<string, unknown> = {}) => {
  const { data, error } = await adminClient.rpc("start_landing_signup", {
    p_email: email, p_company_name: "Landing Co", p_terms_version: "2026-11-05",
    p_attribution: {}, p_ip_hash: crypto.randomUUID(), ...over,
  });
  if (error) throw error;
  return data as { ok: boolean; reason?: string; id: string; token: string };
};
const row = async (id: string) => {
  const { data, error } = await adminClient.from("pending_signups").select("*").eq("id", id).single();
  if (error) throw error;
  return data;
};
const promo = (enabled: boolean) => adminClient.from("promotions").update({ enabled }).eq("id", "first_laptop_free");
let promoWas = false;

beforeAll(async () => {
  const { data } = await adminClient.from("promotions").select("enabled").eq("id", "first_laptop_free").single();
  promoWas = data!.enabled;
  await promo(true);
});
beforeEach(async () => {
  await adminClient.from("landing_signup_attempts").delete().gte("id", 0);
});
afterAll(async () => {
  await promo(promoWas);
  await adminClient.from("pending_signups").delete().in("email", emails);
});

describe("landing sign-up: access", () => {
  for (const t of ["pending_signups", "landing_signup_attempts"]) {
    it(`✗ ${t} cannot be read or written by anon or a signed-in user`, async () => {
      await start(work());
      const e = work();
      await createAuthUser(e);
      for (const c of [anonClient, await clientAsUser(e)]) {
        expect((await c.from(t).select("*")).data ?? []).toEqual([]);
        const insert = t === "pending_signups"
          ? { email: e, company_name: "Nope Ltd", terms_version: "1", survey_token_hash: "x" }
          : { email: e, ip_hash: "x" };
        expect((await c.from(t).insert(insert as never)).error).not.toBeNull();
      }
    });
  }
  it("✗ the start, survey and purge functions are closed to anon and signed-in users", async () => {
    const e = work();
    await createAuthUser(e);
    for (const c of [anonClient, await clientAsUser(e)]) {
      expect((await c.rpc("start_landing_signup", { p_email: e, p_company_name: "Co Ltd", p_terms_version: "1", p_attribution: {}, p_ip_hash: "x" })).error).not.toBeNull();
      expect((await c.rpc("save_landing_survey", { p_id: crypto.randomUUID(), p_token: "x", p_reason: null, p_leavers: null })).error).not.toBeNull();
      expect((await c.rpc("purge_landing_signups")).error).not.toBeNull();
    }
    expect((await anonClient.rpc("complete_landing_signup", { p_id: crypto.randomUUID() })).error).not.toBeNull();
  });
  it("✓ no new function shows up as a leaked grant", async () => {
    const { data, error } = await adminClient.from("internal_function_grant_leaks").select("routine_name").like("routine_name", "%landing%");
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});

describe("landing sign-up: what the form accepts", () => {
  for (const bad of ["", "nope", "a@b", "a b@c.co.uk", "a@@c.co.uk", "<a@c.co.uk>", "a@-c.co.uk"])
    it(`✗ refuses the email "${bad}"`, async () => expect((await start(bad)).reason).toBe("invalid_email"));
  it("✗ refuses personal email addresses, whatever the capitals", async () => {
    expect((await start("Someone@Gmail.com")).reason).toBe("not_a_work_email");
  });
  for (const bad of ["", "A", "x".repeat(121), "<b>Hi</b>", "Win at https://bad.example"])
    it(`✗ refuses the company name "${bad.slice(0, 20)}"`, async () => expect((await start(work(), { p_company_name: bad })).reason).toBe("invalid_company"));
  it("✗ refuses a sign-up with no terms version", async () => {
    expect((await start(work(), { p_terms_version: " " })).reason).toBe("terms_required");
  });
  it("✓ tidies the details and keeps only the known ad labels", async () => {
    const e = work();
    const r = await start(`  ${e.toUpperCase()} `, {
      p_company_name: "  Big   Firm  Ltd ",
      p_attribution: { utm_source: "meta", utm_content: "ring4", fbclid: "secret", utm_medium: { a: 1 }, utm_campaign: "y".repeat(300) },
    });
    const p = await row(r.id);
    expect(p.email).toBe(e);
    expect(p.company_name).toBe("Big Firm Ltd");
    expect(p.attribution).toEqual({ utm_source: "meta", utm_content: "ring4", utm_campaign: "y".repeat(100) });
  });
  it("✓ attribution that is not an object is ignored", async () => {
    expect((await row((await start(work(), { p_attribution: ["x"] })).id)).attribution).toEqual({});
  });
});

describe("landing sign-up: limits", () => {
  it("✗ the 4th try for one email in an hour is refused", async () => {
    const e = work();
    for (let i = 0; i < 3; i++) expect((await start(e)).ok).toBe(true);
    expect((await start(e)).reason).toBe("too_many");
  });
  it("✗ the 11th try from one visitor in an hour is refused, even at the same moment", async () => {
    const r = await Promise.all(Array.from({ length: 14 }, () => start(work(), { p_ip_hash: "one-visitor" })));
    expect(r.filter((x) => x.ok).length).toBe(10);
  });
  it("✗ the daily total is capped", async () => {
    await adminClient.from("landing_signup_attempts").insert(Array.from({ length: 300 }, (_, i) => ({ ip_hash: `i${i}`, email: `e${i}` })));
    expect((await start(work())).reason).toBe("too_many");
  });
});

describe("landing sign-up: the two questions", () => {
  it("✓ saved with the right token, ✗ not with a wrong one or an unknown answer", async () => {
    const r = await start(work());
    const save = async (token: string, reason: string | null, leavers: string | null) =>
      (await adminClient.rpc("save_landing_survey", { p_id: r.id, p_token: token, p_reason: reason, p_leavers: leavers })).data;
    expect(await save("wrong", "free", "2-5")).toBe(false);
    expect(await save(r.token, "hacked", null)).toBe(false);
    expect((await row(r.id)).signup_reason).toBeNull();
    expect(await save(r.token, "chasing", null)).toBe(true);
    expect(await save(r.token, null, "2-5")).toBe(true);
    const p = await row(r.id);
    expect([p.signup_reason, p.leavers_per_month]).toEqual(["chasing", "2-5"]);
    expect(p.survey_token_hash).not.toBe(r.token);
  });
});

describe("landing sign-up: finishing it", () => {
  const finish = async (email: string, id: string) => {
    const { data, error } = await (await clientAsUser(email)).rpc("complete_landing_signup", { p_id: id });
    if (error) throw error;
    return data as { status: string; company_id?: string; free_return?: boolean };
  };
  it("✓ creates the company, admin, terms record and free credit, once", async () => {
    const e = work();
    const s = await start(e);
    const before = await row(s.id);
    await createAuthUser(e);
    const r = await finish(e, s.id);
    expect(r.status).toBe("created");
    expect(r.free_return).toBe(true);
    const { data: c } = await adminClient.from("companies").select("*").eq("id", r.company_id!).single();
    expect(c!.name).toBe("Landing Co");
    expect(c!.domain).toBe(e.split("@")[1]);
    expect(c!.terms_version).toBe("2026-11-05");
    expect(c!.terms_accepted_at).toBe(before.terms_accepted_at);
    const { data: u } = await adminClient.from("users").select("role, company_id").eq("email", e).single();
    expect(u).toEqual({ role: "company_admin", company_id: r.company_id });
    expect((await finish(e, s.id)).status).toBe("already_member");
    const { count } = await adminClient.from("credit_ledger").select("*", { count: "exact", head: true }).eq("company_id", r.company_id!);
    expect(count).toBe(1);
    expect((await row(s.id)).company_id).toBe(r.company_id);
  });
  it("✗ pressing Confirm several times at once makes one company", async () => {
    const e = work();
    const s = await start(e, { p_company_name: `Twice ${crypto.randomUUID()}` });
    await createAuthUser(e);
    const c = await clientAsUser(e);
    const r = await Promise.all([1, 2, 3].map(() => c.rpc("complete_landing_signup", { p_id: s.id })));
    expect(r.filter((x) => (x.data as { status?: string })?.status === "created").length).toBe(1);
    const { count } = await adminClient.from("companies").select("*", { count: "exact", head: true }).eq("name", (await row(s.id)).company_name);
    expect(count).toBe(1);
  });
  it("✗ another person cannot use someone's link, and is told nothing", async () => {
    const s = await start(work());
    const thief = work();
    await createAuthUser(thief);
    expect(await finish(thief, s.id)).toEqual({ status: "not_found" });
    expect(await finish(thief, crypto.randomUUID())).toEqual({ status: "not_found" });
    expect((await row(s.id)).completed_at).toBeNull();
  });
  it("✓ a later submission for the same email does not change what the first link creates", async () => {
    const e = work();
    const mine = await start(e, { p_company_name: "Mine Ltd" });
    await start(e, { p_company_name: "Attacker Ltd" });
    await createAuthUser(e);
    const r = await finish(e, mine.id);
    const { data } = await adminClient.from("companies").select("name").eq("id", r.company_id!).single();
    expect(data!.name).toBe("Mine Ltd");
  });
  it("✓ answers given before asking for the email again are kept", async () => {
    const e = work();
    const first = await start(e);
    await adminClient.rpc("save_landing_survey", { p_id: first.id, p_token: first.token, p_reason: "time", p_leavers: "5+" });
    const again = await start(e);
    await createAuthUser(e);
    expect((await finish(e, again.id)).status).toBe("created");
    const p = await row(again.id);
    expect([p.signup_reason, p.leavers_per_month]).toEqual(["time", "5+"]);
  });
  it("✗ a link older than 30 days is refused", async () => {
    const e = work();
    const s = await start(e);
    await adminClient.from("pending_signups").update({ created_at: new Date(Date.now() - 31 * 864e5).toISOString() }).eq("id", s.id);
    await createAuthUser(e);
    expect((await finish(e, s.id)).status).toBe("expired");
  });
  it("✓ a colleague at the same domain gets an account but no second free return", async () => {
    const d = domain();
    for (const want of [true, false]) {
      const e = work(d);
      const s = await start(e);
      await createAuthUser(e);
      const r = await finish(e, s.id);
      expect([r.status, r.free_return]).toEqual(["created", want]);
    }
  });
  it("✓ still signs up when the free return offer is switched off", async () => {
    await promo(false);
    try {
      const e = work();
      const s = await start(e);
      await createAuthUser(e);
      const r = await finish(e, s.id);
      expect([r.status, r.free_return]).toEqual(["created", false]);
    } finally {
      await promo(true);
    }
  });
});

describe("landing sign-up: clearing up", () => {
  it("✓ removes old unfinished sign-ups and attempts, keeps recent and finished ones", async () => {
    const old = await start(work()), fresh = await start(work()), done = await start(work());
    const past = new Date(Date.now() - 31 * 864e5).toISOString();
    await adminClient.from("pending_signups").update({ created_at: past }).eq("id", old.id);
    await adminClient.from("pending_signups").update({ created_at: past, completed_at: past }).eq("id", done.id);
    await adminClient.from("landing_signup_attempts").update({ created_at: past }).gte("id", 0);
    expect((await adminClient.rpc("purge_landing_signups")).error).toBeNull();
    const { data } = await adminClient.from("pending_signups").select("id").in("id", [old.id, fresh.id, done.id]);
    expect(data!.map((x) => x.id).sort()).toEqual([fresh.id, done.id].sort());
    const { count } = await adminClient.from("landing_signup_attempts").select("*", { count: "exact", head: true });
    expect(count).toBe(0);
  });
});
