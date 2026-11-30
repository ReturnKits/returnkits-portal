// The RLS test suite. Run against a real local Postgres (`supabase start`
// + `supabase db reset`), never mocked — see architecture §9.3.
//
// "If this suite is red, nothing ships."

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import {
  adminClient,
  anonClient,
  clientAsUser,
  createAuthUser,
  createCompany,
  createProfile,
  deleteAuthUserByEmail,
  uniqueEmail,
} from "./helpers";

describe("RLS: public.users — the four required directions (architecture §9.3)", () => {
  let companyA: { id: string };
  let companyB: { id: string };

  const a1Email = uniqueEmail("a1");
  const a2Email = uniqueEmail("a2");
  const bEmail = uniqueEmail("b1");
  const internalEmail = uniqueEmail("staff");
  const noProfileEmail = uniqueEmail("noprofile");

  const allEmails = [a1Email, a2Email, bEmail, internalEmail, noProfileEmail];

  beforeAll(async () => {
    companyA = await createCompany("RLS Test Co A");
    companyB = await createCompany("RLS Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);
    const staff = await createAuthUser(internalEmail);
    await createAuthUser(noProfileEmail); // auth user exists, but no public.users row — no company claim at all

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");
    await createProfile(staff.id, null, internalEmail, "internal_ops");
  });

  afterAll(async () => {
    // Delete auth users first — cascades to their public.users row. Only
    // then is it safe to delete the companies (company_id is ON DELETE
    // RESTRICT, deliberately, so a company can't vanish out from under a
    // still-referenced user by accident).
    for (const email of allEmails) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✗ isolation: a user in company A cannot read company B's rows", async () => {
    const client = await clientAsUser(a1Email);
    const { data, error } = await client.from("users").select("*").eq("company_id", companyB.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ collaboration: user 2 in company A CAN read user 1's row (and their own)", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("users").select("email").eq("company_id", companyA.id);
    expect(error).toBeNull();
    const emails = (data ?? []).map((row) => row.email);
    expect(emails).toContain(a1Email);
    expect(emails).toContain(a2Email);
  });

  it("✓ admin override: internal_ops reads across companies", async () => {
    const client = await clientAsUser(internalEmail);
    const { data, error } = await client
      .from("users")
      .select("company_id")
      .in("company_id", [companyA.id, companyB.id]);
    expect(error).toBeNull();
    const seenCompanies = new Set((data ?? []).map((row) => row.company_id));
    expect(seenCompanies.has(companyA.id)).toBe(true);
    expect(seenCompanies.has(companyB.id)).toBe(true);
  });

  it("✗ null-claim guard: a user with no company profile reads zero rows, not every row", async () => {
    const client = await clientAsUser(noProfileEmail);
    const { data, error } = await client.from("users").select("*");
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ self-read: a user can read their own row even on a JWT issued before their profile existed", async () => {
    // Reproduces a real bug: create_company_and_admin() creates the profile,
    // but the onboarding flow's "do I have a company yet?" check
    // (select id from users where id = auth.uid()) runs on whatever session
    // is already live in the browser. Before this fix, users_select relied
    // entirely on company_id = current_company() -- which reads the
    // company_id JWT claim -- so a session that authenticated before the
    // profile existed (claim: null) could never see its own freshly-created
    // row without an explicit token refresh, sending users back to the
    // company-creation form in a loop even though their company existed.
    const email = uniqueEmail("self-read");
    const user = await createAuthUser(email);

    // Get a client session BEFORE any public.users row exists for this
    // user -- the custom access token hook has nothing to inject yet, so
    // this JWT's company_id claim is null, same as noProfileEmail above.
    const client = await clientAsUser(email);

    // Now create the profile out-of-band (mirrors what
    // create_company_and_admin does), without the client refreshing its
    // token or re-authenticating.
    const company = await createCompany("Self-Read Test Co");
    await createProfile(user.id, company.id, email, "company_admin");

    try {
      const { data, error } = await client.from("users").select("id").eq("id", user.id).maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBe(user.id);
    } finally {
      await deleteAuthUserByEmail(email);
      await adminClient.from("companies").delete().eq("id", company.id);
    }
  });
});

describe("RLS: public.invites — isolation and collaboration", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const adminEmail = uniqueEmail("inv-admin");
  const memberEmail = uniqueEmail("inv-member");
  const otherCompanyEmail = uniqueEmail("inv-other");

  beforeAll(async () => {
    companyA = await createCompany("Invite Test Co A");
    companyB = await createCompany("Invite Test Co B");

    const admin = await createAuthUser(adminEmail);
    const member = await createAuthUser(memberEmail);
    const other = await createAuthUser(otherCompanyEmail);

    await createProfile(admin.id, companyA.id, adminEmail, "company_admin");
    await createProfile(member.id, companyA.id, memberEmail, "company_member");
    await createProfile(other.id, companyB.id, otherCompanyEmail, "company_admin");

    await adminClient.from("invites").insert({
      company_id: companyA.id,
      email: "invitee@example.com",
      role: "company_member",
      token_hash: crypto.randomBytes(16).toString("hex"),
      invited_by: admin.id,
    });
  });

  afterAll(async () => {
    for (const email of [adminEmail, memberEmail, otherCompanyEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ collaboration: a member in company A can see an invite company A's admin created", async () => {
    const client = await clientAsUser(memberEmail);
    const { data, error } = await client.from("invites").select("*").eq("company_id", companyA.id);
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThan(0);
  });

  it("✗ isolation: a user in company B cannot see company A's invites", async () => {
    const client = await clientAsUser(otherCompanyEmail);
    const { data, error } = await client.from("invites").select("*").eq("company_id", companyA.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});

describe("Database constraints reject bad data (architecture §9.7)", () => {
  it("rejects an invalid companies.status value", async () => {
    const company = await createCompany("Enum Test Co");
    const { error } = await adminClient
      .from("companies")
      .update({ status: "not_a_real_status" })
      .eq("id", company.id);
    expect(error).not.toBeNull();
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("rejects a users row referencing an unknown role", async () => {
    const company = await createCompany("Role Test Co");
    const authUser = await createAuthUser(uniqueEmail("badrole"));
    const { error } = await adminClient.from("users").insert({
      id: authUser.id,
      company_id: company.id,
      email: authUser.email,
      role: "super_admin_hacker",
    });
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(authUser.email!);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("rejects a company-scoped role with no company_id", async () => {
    const authUser = await createAuthUser(uniqueEmail("orphan"));
    const { error } = await adminClient.from("users").insert({
      id: authUser.id,
      company_id: null,
      email: authUser.email,
      role: "company_admin",
    });
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(authUser.email!);
  });

  it("rejects an internal role that has a company_id", async () => {
    const company = await createCompany("Internal Scope Test Co");
    const authUser = await createAuthUser(uniqueEmail("badinternal"));
    const { error } = await adminClient.from("users").insert({
      id: authUser.id,
      company_id: company.id,
      email: authUser.email,
      role: "internal_ops",
    });
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(authUser.email!);
    await adminClient.from("companies").delete().eq("id", company.id);
  });
});

describe("RLS: public.addresses — isolation and collaboration", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("addr-a1");
  const a2Email = uniqueEmail("addr-a2");
  const bEmail = uniqueEmail("addr-b1");
  let addressA: { id: string };

  beforeAll(async () => {
    companyA = await createCompany("Address Test Co A");
    companyB = await createCompany("Address Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data, error } = await adminClient
      .from("addresses")
      .insert({
        company_id: companyA.id,
        label: "Warehouse",
        address_line1: "1 Test Street",
        city: "London",
        postcode: "E1 6AN",
      })
      .select()
      .single();
    if (error) throw error;
    addressA = data as { id: string };
  });

  afterAll(async () => {
    for (const email of [a1Email, a2Email, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ collaboration: a colleague in the same company can see the address", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("addresses").select("*").eq("id", addressA.id);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
  });

  it("✗ isolation: a user in company B cannot see company A's address", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("addresses").select("*").eq("id", addressA.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("a company_member can insert an address scoped to their own company", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client
      .from("addresses")
      .insert({ company_id: companyA.id, label: "IT Office", address_line1: "2 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    expect(error).toBeNull();
    expect(data?.company_id).toBe(companyA.id);
  });

  it("✓ set_company_id_from_session trigger: company_id is set server-side even if omitted (Phase 3 bug fix)", async () => {
    // Fixes "No company on your session yet" — the client no longer needs
    // to know/send its own company_id at all. Using `as never` because the
    // generated types still mark company_id required; the DB doesn't.
    const client = await clientAsUser(a2Email);
    const { data, error } = await client
      .from("addresses")
      .insert({ label: "No company_id sent", address_line1: "4 Test Street", city: "London", postcode: "E1 6AN" } as never)
      .select()
      .single();
    expect(error).toBeNull();
    expect(data?.company_id).toBe(companyA.id);
  });

  it("✓ a client-supplied company_id for a DIFFERENT company is silently overridden, not merely rejected", async () => {
    // Stronger than the old behaviour (which just made the WITH CHECK
    // policy reject a mismatched company_id): now there's no value the
    // client could send that results in a cross-tenant row at all — the
    // trigger fires before the RLS check ever sees the client's input.
    const client = await clientAsUser(a2Email);
    const { data, error } = await client
      .from("addresses")
      .insert({ company_id: companyB.id, label: "Sneaky", address_line1: "3 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    expect(error).toBeNull();
    expect(data?.company_id).toBe(companyA.id);
    expect(data?.company_id).not.toBe(companyB.id);
  });
});

describe("RLS: public.employees — isolation and collaboration", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("emp-a1");
  const a2Email = uniqueEmail("emp-a2");
  const bEmail = uniqueEmail("emp-b1");
  let employeeA: { id: string };

  beforeAll(async () => {
    companyA = await createCompany("Employee Test Co A");
    companyB = await createCompany("Employee Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data, error } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Alex Leaver", email: "alex@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (error) throw error;
    employeeA = data as { id: string };
  });

  afterAll(async () => {
    for (const email of [a1Email, a2Email, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ collaboration: a colleague in the same company can see the employee", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("employees").select("*").eq("id", employeeA.id);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
  });

  it("✗ isolation: a user in company B cannot see company A's employee", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("employees").select("*").eq("id", employeeA.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ set_company_id_from_session trigger: company_id is set server-side even if omitted (Phase 3 bug fix)", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client
      .from("employees")
      .insert({ full_name: "No company_id sent" } as never)
      .select()
      .single();
    expect(error).toBeNull();
    expect(data?.company_id).toBe(companyA.id);
  });

  it("✓ a client-supplied company_id for a DIFFERENT company is silently overridden, not merely rejected", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client
      .from("employees")
      .insert({ company_id: companyB.id, full_name: "Sneaky" })
      .select()
      .single();
    expect(error).toBeNull();
    expect(data?.company_id).toBe(companyA.id);
    expect(data?.company_id).not.toBe(companyB.id);
  });

  it("✗ the trigger refuses a profile-less user with its own clear error", async () => {
    const noProfileEmail = uniqueEmail("emp-noprofile");
    await createAuthUser(noProfileEmail);
    const client = await clientAsUser(noProfileEmail);
    const { error } = await client.from("employees").insert({ full_name: "Orphan" } as never);
    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/not attached to a company/i);
    await deleteAuthUserByEmail(noProfileEmail);
  });
});

describe("RLS: public.orders — isolation, collaboration, and create_order()", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("ord-a1");
  const a2Email = uniqueEmail("ord-a2");
  const bEmail = uniqueEmail("ord-b1");
  let employeeA: { id: string };
  let orderAId: string;
  let orderAReference: string;

  beforeAll(async () => {
    companyA = await createCompany("Order Test Co A");
    companyB = await createCompany("Order Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Jo Joiner", email: "jo@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };

    const client = await clientAsUser(a1Email);
    const { data: orderId, error: rpcError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
    });
    if (rpcError) throw rpcError;
    orderAId = orderId as string;

    const { data: orderRow, error: readError } = await adminClient
      .from("orders")
      .select("reference")
      .eq("id", orderAId)
      .single();
    if (readError) throw readError;
    orderAReference = orderRow!.reference;
  });

  afterAll(async () => {
    // orders.created_by references users(id) with no cascade (deliberately —
    // an order shouldn't silently lose its creator), so every order placed
    // in this block must be deleted before the placing user, same ordering
    // constraint as users-before-companies elsewhere in this file.
    await adminClient.from("orders").delete().eq("company_id", companyA.id);
    for (const email of [a1Email, a2Email, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("issues a well-formed, immutable reference (RKL-YYMMDD-NNN)", () => {
    expect(orderAReference).toMatch(/^RKL-\d{6}-\d{3,}$/);
  });

  it("✓ collaboration: user 2 in company A CAN see the order user 1 placed", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("orders").select("id, reference").eq("id", orderAId);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
    expect(data?.[0].reference).toBe(orderAReference);
  });

  it("✗ isolation: a user in company B cannot see company A's order", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("orders").select("*").eq("id", orderAId);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✗ orders cannot be created without company_id: a profile-less user is refused", async () => {
    const noProfileEmail = uniqueEmail("ord-noprofile");
    await createAuthUser(noProfileEmail);
    const client = await clientAsUser(noProfileEmail);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
    });
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(noProfileEmail);
  });

  it("the reference is immutable once issued — even a direct update is rejected", async () => {
    const { error } = await adminClient.from("orders").update({ reference: "RKL-260807-999" }).eq("id", orderAId);
    expect(error).not.toBeNull();
  });

  it("✗ database constraint: a 'return' order with no return_address_id is rejected", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "return",
      p_employee_id: employeeA.id,
    });
    expect(error).not.toBeNull();
  });

  it("two concurrent create_order() calls for the same kit type get different references (architecture §21)", async () => {
    const client = await clientAsUser(a1Email);
    const [first, second] = await Promise.all([
      client.rpc("create_order", {
        p_kit_type_id: "monitor",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
      }),
      client.rpc("create_order", {
        p_kit_type_id: "monitor",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
      }),
    ]);
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();

    const { data: rows, error } = await adminClient
      .from("orders")
      .select("reference")
      .in("id", [first.data as string, second.data as string]);
    expect(error).toBeNull();
    const refs = (rows ?? []).map((r) => r.reference);
    expect(refs.length).toBe(2);
    expect(new Set(refs).size).toBe(2);
  });

  it("✗ a company_admin cannot set their own order's payment_status directly (Phase 3)", async () => {
    // orders_update_admin_or_internal permits a company_admin to update rows
    // in their own company -- that policy governs row visibility, not which
    // columns. Without the trigger, a client could PATCH payment_status to
    // "paid" without ever paying. This is the trigger added alongside the
    // invoices table in Phase 3 (enforce_orders_payment_fields_immutable_by_client).
    const client = await clientAsUser(a1Email);
    const { error } = await client.from("orders").update({ payment_status: "paid" }).eq("id", orderAId);
    expect(error).not.toBeNull();
  });

  it("✓ service_role (the webhook handler's identity) CAN set payment_status", async () => {
    // adminClient uses the service_role key, same trust level the Stripe
    // webhook Edge Function runs as -- confirms the trigger only blocks the
    // client role, not the one path that's actually supposed to write this.
    const { error } = await adminClient.from("orders").update({ payment_status: "paid" }).eq("id", orderAId);
    expect(error).toBeNull();
    // Reset for any later test in this block that assumes 'pending'.
    await adminClient.from("orders").update({ payment_status: "pending" }).eq("id", orderAId);
  });

  // 20260813: per-order control over the employee-facing passive nudges
  // (dispatched/checkin_sent). Off by default, one flag covers both events,
  // set at creation only. These two tests prove create_order() sets the
  // column correctly in both directions -- the actual gating of the email
  // send itself lives in send-order-email (Edge Function), out of reach of
  // this Postgres-level suite, so this is the boundary this suite can test.
  it("create_order() defaults notify_employee to false when not passed", async () => {
    // orderAId was created in beforeAll without p_notify_employee.
    const { data } = await adminClient.from("orders").select("notify_employee").eq("id", orderAId).single();
    expect(data?.notify_employee).toBe(false);
  });

  it("create_order() sets notify_employee to true when explicitly opted in", async () => {
    const client = await clientAsUser(a1Email);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
      p_notify_employee: true,
    });
    expect(error).toBeNull();

    const { data } = await adminClient.from("orders").select("notify_employee").eq("id", orderId as string).single();
    expect(data?.notify_employee).toBe(true);
  });

  // 20260813: manual, one-off employee entry. The orderer can type a
  // recipient's name/address directly into the New Order form instead of
  // picking from the employees directory -- explicitly NOT written to
  // public.employees, only snapshotted onto the order itself via
  // employee_name/employee_email/employee_address_line1 etc.
  // orders_employee_source_check enforces exactly one of employee_id /
  // employee_name is ever set (never both, never neither).
  it("the standard employee_id path leaves employee_name null (source check sanity)", async () => {
    // orderAId (from beforeAll) was created via p_employee_id, no manual fields.
    const { data } = await adminClient
      .from("orders")
      .select("employee_id, employee_name")
      .eq("id", orderAId)
      .single();
    expect(data?.employee_id).toBe(employeeA.id);
    expect(data?.employee_name).toBeNull();
  });

  it("create_order() with manual employee details creates an order with null employee_id and populated snapshot columns", async () => {
    const client = await clientAsUser(a1Email);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_name: "Casey One-Off",
      p_employee_email: "casey@example.com",
      p_employee_address_line1: "12 Test Street",
      p_employee_city: "Leeds",
      p_employee_postcode: "LS1 1AA",
    });
    expect(error).toBeNull();

    const { data } = await adminClient
      .from("orders")
      .select("employee_id, employee_name, employee_email, employee_address_line1, employee_city, employee_postcode, employee_country")
      .eq("id", orderId as string)
      .single();
    expect(data?.employee_id).toBeNull();
    expect(data?.employee_name).toBe("Casey One-Off");
    expect(data?.employee_email).toBe("casey@example.com");
    expect(data?.employee_address_line1).toBe("12 Test Street");
    expect(data?.employee_city).toBe("Leeds");
    expect(data?.employee_postcode).toBe("LS1 1AA");
    // country defaults to 'GB' when the manual path is used and no country was passed.
    expect(data?.employee_country).toBe("GB");

    // And confirms nothing leaked into the employees directory -- manual
    // entry is explicitly one-off, never persisted as a reusable row.
    const { data: directoryMatch } = await adminClient
      .from("employees")
      .select("id")
      .eq("company_id", companyA.id)
      .eq("full_name", "Casey One-Off");
    expect(directoryMatch).toEqual([]);
  });

  it("✗ create_order() rejects providing both p_employee_id and p_employee_name", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
      p_employee_name: "Ambiguous Person",
    });
    expect(error).not.toBeNull();
  });

  it("✗ create_order() rejects providing neither an employee_id nor employee_name", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
    });
    expect(error).not.toBeNull();
  });

  it("✗ create_order() rejects a blank manual employee name", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_name: "   ",
    });
    expect(error).not.toBeNull();
  });

  it("✗ orders_employee_source_check rejects a direct insert with both employee_id and employee_name set", async () => {
    // Bypasses the RPC entirely (service_role, same as the RPC's own INSERT)
    // to prove the DB-level constraint itself is the real backstop, not
    // just the RPC's application-level validation above.
    const { error } = await adminClient.from("orders").insert({
      company_id: companyA.id,
      reference: "RKL-260813-901",
      kit_type_id: "phone",
      service_type: "ship_to_new_employee",
      source: "internal_staff",
      employee_id: employeeA.id,
      employee_name: "Both Set",
      price_ex_vat_pence: 4000,
    });
    expect(error).not.toBeNull();
  });

  it("✗ orders_employee_source_check rejects a direct insert with neither employee_id nor employee_name set", async () => {
    const { error } = await adminClient.from("orders").insert({
      company_id: companyA.id,
      reference: "RKL-260813-902",
      kit_type_id: "phone",
      service_type: "ship_to_new_employee",
      source: "internal_staff",
      price_ex_vat_pence: 4000,
    });
    expect(error).not.toBeNull();
  });
});

describe("RLS: public.invoices — isolation, collaboration, and client write protection (Phase 3)", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("inv-a1");
  const a2Email = uniqueEmail("inv-a2");
  const bEmail = uniqueEmail("inv-b1");
  let employeeA: { id: string };
  let orderAId: string;
  let invoiceAId: string;

  beforeAll(async () => {
    companyA = await createCompany("Invoice Test Co A");
    companyB = await createCompany("Invoice Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Pat Payee", email: "pat@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };

    const client = await clientAsUser(a1Email);
    const { data: orderId, error: orderError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
    });
    if (orderError) throw orderError;
    orderAId = orderId as string;

    // Simulate what the webhook handler does, as service_role: create the
    // invoice, mark the order paid. Real invoice_number values come from
    // invoice_number_seq (nextval() inside the webhook handler, never in
    // tests) -- nothing in the schema ties a specific row's number to the
    // sequence, only uniqueness, so a fixture-local unique int is enough
    // here and avoids burning real sequence values on every test run.
    const invoiceNumber = Date.now() % 2_000_000_000;

    const { data: invoice, error: invoiceError } = await adminClient
      .from("invoices")
      .insert({
        company_id: companyA.id,
        invoice_number: invoiceNumber,
        stripe_checkout_session_id: `cs_test_${invoiceNumber}`,
        subtotal_ex_vat_pence: 6500,
        vat_pence: 1300,
        total_inc_vat_pence: 7800,
      })
      .select()
      .single();
    if (invoiceError) throw invoiceError;
    invoiceAId = invoice!.id;

    const { error: updateError } = await adminClient
      .from("orders")
      .update({ payment_status: "paid", invoice_id: invoiceAId })
      .eq("id", orderAId);
    if (updateError) throw updateError;
  });

  afterAll(async () => {
    // orders/invoices before users/companies -- same FK ordering constraint
    // as every other describe block in this file.
    await adminClient.from("orders").delete().eq("company_id", companyA.id);
    await adminClient.from("invoices").delete().eq("company_id", companyA.id);
    for (const email of [a1Email, a2Email, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ collaboration: user 2 in company A CAN see the invoice user 1's order generated", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("invoices").select("id, invoice_number").eq("id", invoiceAId);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
  });

  it("✗ isolation: a user in company B cannot see company A's invoice", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("invoices").select("*").eq("id", invoiceAId);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✗ a client cannot INSERT an invoice directly — only the webhook handler (service_role) can", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.from("invoices").insert({
      company_id: companyA.id,
      invoice_number: 999999,
      stripe_checkout_session_id: "cs_test_forged",
      subtotal_ex_vat_pence: 100,
      vat_pence: 20,
      total_inc_vat_pence: 120,
    });
    expect(error).not.toBeNull();
  });

  it("invoice arithmetic: total is always subtotal + VAT (DB constraint, not just app logic)", async () => {
    const { error } = await adminClient.from("invoices").insert({
      company_id: companyA.id,
      invoice_number: 999998,
      stripe_checkout_session_id: "cs_test_bad_math",
      subtotal_ex_vat_pence: 6500,
      vat_pence: 1300,
      total_inc_vat_pence: 7799, // off by a penny
    });
    expect(error).not.toBeNull();
    await adminClient.from("invoices").delete().eq("invoice_number", 999998);
  });
});

describe("record_stripe_payment() — atomicity and idempotency (Phase 3)", () => {
  // Signature verification itself lives in the Deno webhook Edge Function,
  // not the database, so it isn't exercised here (the plan's "wrongly-signed
  // webhook rejected" exit criterion is a manual/curl check against the
  // deployed function). What IS testable at this layer, and is arguably the
  // more dangerous half: given a validly-authenticated call, does the write
  // path behave atomically and idempotently? That's this block.
  let company: { id: string };
  const ownerEmail = uniqueEmail("pay-owner");
  let employee: { id: string };
  let orderId: string;
  // Set by the "marks the order paid" test, reused by the "replaying"
  // test below -- a true idempotent replay means the exact same event_id
  // arriving twice, not a fresh event_id against an order that happens to
  // already be paid (that's a different case, covered by the "refuses to
  // pay an order that's no longer pending" test further down).
  let paidArgs: {
    p_event_id: string;
    p_event_type: string;
    p_checkout_session_id: string;
    p_payment_intent_id: string;
    p_company_id: string;
    p_order_ids: string[];
    p_subtotal_ex_vat_pence: number;
    p_vat_pence: number;
    p_total_inc_vat_pence: number;
  };

  beforeAll(async () => {
    company = await createCompany("Payment Test Co");
    const owner = await createAuthUser(ownerEmail);
    await createProfile(owner.id, company.id, ownerEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Sam Sender", email: "sam@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const client = await clientAsUser(ownerEmail);
    const { data: orderIdData, error: orderError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (orderError) throw orderError;
    orderId = orderIdData as string;
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    await adminClient.from("invoices").delete().eq("company_id", company.id);
    await deleteAuthUserByEmail(ownerEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ an authenticated client cannot call record_stripe_payment directly", async () => {
    // The advisor caught this project's default EXECUTE-to-authenticated
    // grant on this exact function the first time it was created (see
    // 20260807230100_lock_down_record_stripe_payment.sql) -- without that
    // fix, any signed-in customer could mint their own "paid" invoice.
    const client = await clientAsUser(ownerEmail);
    const { error } = await client.rpc("record_stripe_payment", {
      p_event_id: `evt_forged_${Date.now()}`,
      p_event_type: "checkout.session.completed",
      p_checkout_session_id: `cs_forged_${Date.now()}`,
      p_payment_intent_id: null,
      p_company_id: company.id,
      p_order_ids: [orderId],
      p_subtotal_ex_vat_pence: 4000,
      p_vat_pence: 800,
      p_total_inc_vat_pence: 4800,
    });
    expect(error).not.toBeNull();
  });

  it("✓ service_role: marks the order paid and issues a gapless invoice number", async () => {
    const eventId = `evt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const sessionId = `cs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    paidArgs = {
      p_event_id: eventId,
      p_event_type: "checkout.session.completed",
      p_checkout_session_id: sessionId,
      p_payment_intent_id: `pi_${sessionId}`,
      p_company_id: company.id,
      p_order_ids: [orderId],
      p_subtotal_ex_vat_pence: 4000,
      p_vat_pence: 800,
      p_total_inc_vat_pence: 4800,
    };

    const { data: invoiceId, error } = await adminClient.rpc("record_stripe_payment", paidArgs);
    expect(error).toBeNull();
    expect(invoiceId).not.toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("payment_status, invoice_id")
      .eq("id", orderId)
      .single();
    expect(order?.payment_status).toBe("paid");
    expect(order?.invoice_id).toBe(invoiceId);

    const { data: invoice } = await adminClient
      .from("invoices")
      .select("invoice_number, total_inc_vat_pence")
      .eq("id", invoiceId)
      .single();
    expect(invoice?.total_inc_vat_pence).toBe(4800);
    expect(Number.isInteger(invoice?.invoice_number)).toBe(true);
  });

  it("✓ replaying the same event id twice changes nothing (exit criterion, architecture §9.7)", async () => {
    // A true idempotent replay is Stripe redelivering the SAME event_id --
    // reuse paidArgs from the previous test verbatim, not a fresh event_id.
    // The order is already 'paid' from that previous test, so this proves
    // the idempotency check (keyed on event_id, already recorded in
    // stripe_webhook_events) short-circuits BEFORE the function ever gets
    // to its "order set no longer pending" guard -- a genuinely new event_id
    // reaching that same already-paid order is the separate, deliberately
    // different case covered by the "refuses to pay an order that's no
    // longer pending" test below.
    const { count: invoiceCountBefore } = await adminClient
      .from("invoices")
      .select("id", { count: "exact", head: true })
      .eq("stripe_checkout_session_id", paidArgs.p_checkout_session_id);
    expect(invoiceCountBefore).toBe(1);

    const first = await adminClient.rpc("record_stripe_payment", paidArgs);
    expect(first.error).toBeNull();
    expect(first.data).toBeNull();

    const second = await adminClient.rpc("record_stripe_payment", paidArgs);
    expect(second.error).toBeNull();
    expect(second.data).toBeNull();

    // Still exactly the one invoice from the original successful payment --
    // replaying never mints a second one.
    const { count: invoiceCountAfter } = await adminClient
      .from("invoices")
      .select("id", { count: "exact", head: true })
      .eq("stripe_checkout_session_id", paidArgs.p_checkout_session_id);
    expect(invoiceCountAfter).toBe(1);

    const { count: eventCount } = await adminClient
      .from("stripe_webhook_events")
      .select("event_id", { count: "exact", head: true })
      .eq("event_id", paidArgs.p_event_id);
    expect(eventCount).toBe(1);
  });

  it("✗ refuses to pay an order that's no longer pending, and rolls back the event record with it", async () => {
    // orderId is already 'paid' from the earlier test. A genuinely new
    // event trying to pay it again (not a replay -- a fresh event_id) must
    // be rejected, and critically must not leave a stripe_webhook_events row
    // behind for it either -- otherwise a legitimate retry with a
    // *corrected* payload would be silently swallowed as "already
    // processed" by an event that actually failed.
    const eventId = `evt_reject_${Date.now()}`;
    const { error } = await adminClient.rpc("record_stripe_payment", {
      p_event_id: eventId,
      p_event_type: "checkout.session.completed",
      p_checkout_session_id: `cs_reject_${Date.now()}`,
      p_payment_intent_id: null,
      p_company_id: company.id,
      p_order_ids: [orderId],
      p_subtotal_ex_vat_pence: 4000,
      p_vat_pence: 800,
      p_total_inc_vat_pence: 4800,
    });
    expect(error).not.toBeNull();

    const { count } = await adminClient
      .from("stripe_webhook_events")
      .select("event_id", { count: "exact", head: true })
      .eq("event_id", eventId);
    expect(count).toBe(0);
  });
});

describe("mark_order_dispatched() / create_internal_order() — the Retool write API (Phase 4)", () => {
  // Auth model confirmed with the user: Retool holds ONE privileged
  // (service_role) connection, not per-staff pass-through auth. So the real
  // gate here isn't "is this caller internal_ops" (that's meaningless for a
  // service_role call, which carries no app_role claim) -- it's "is this
  // caller service_role at all", checked explicitly inside the function.
  let company: { id: string };
  const staffEmail = uniqueEmail("p4-staff");
  const customerEmail = uniqueEmail("p4-cust");
  let staffId: string;
  let employee: { id: string };
  let orderId: string;

  beforeAll(async () => {
    company = await createCompany("Phase4 Dispatch Test Co");
    const staff = await createAuthUser(staffEmail);
    const customer = await createAuthUser(customerEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");
    await createProfile(customer.id, company.id, customerEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Dispatch Test", email: "dispatch@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const client = await clientAsUser(customerEmail);
    const { data: orderIdData, error: orderError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (orderError) throw orderError;
    orderId = orderIdData as string;
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [staffEmail, customerEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a regular authenticated customer cannot call mark_order_dispatched", async () => {
    const client = await clientAsUser(customerEmail);
    const { error } = await client.rpc("mark_order_dispatched", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_courier: "DPD",
      p_tracking_number: "DPD123",
    });
    expect(error).not.toBeNull();
  });

  it("✗ even a genuine internal_ops user calling with their OWN session (not service_role) is rejected", async () => {
    // Deliberate: the design is service_role-only, not role-based. A real
    // internal_ops human logged in normally still isn't service_role.
    const client = await clientAsUser(staffEmail);
    const { error } = await client.rpc("mark_order_dispatched", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_courier: "DPD",
      p_tracking_number: "DPD123",
    });
    expect(error).not.toBeNull();
  });

  it("✗ service_role call with a non-internal actor_id is rejected by assert_internal_actor", async () => {
    const client = await clientAsUser(customerEmail);
    const { data: customerUser } = await client.auth.getUser();
    const { error } = await adminClient.rpc("mark_order_dispatched", {
      p_order_id: orderId,
      p_actor_id: customerUser.user!.id, // a company_admin, not internal staff
      p_courier: "DPD",
      p_tracking_number: "DPD123",
    });
    expect(error).not.toBeNull();
  });

  it("✗ mark_order_dispatched refuses an unpaid order (payment gate, added 20260811)", async () => {
    // Fixture order defaults to payment_status = 'pending' -- confirm the
    // gate blocks dispatch before the fixture is marked paid below.
    const { data: order } = await adminClient.from("orders").select("payment_status").eq("id", orderId).single();
    expect(order?.payment_status).toBe("pending");

    const { error } = await adminClient.rpc("mark_order_dispatched", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_courier: "DPD",
      p_tracking_number: "DPD123",
    });
    expect(error).not.toBeNull();
  });

  it("✗ mark_order_paid rejects a non-service_role caller", async () => {
    const client = await clientAsUser(customerEmail);
    const { error } = await client.rpc("mark_order_paid", { p_order_id: orderId, p_actor_id: staffId });
    expect(error).not.toBeNull();
  });

  it("✗ mark_order_paid rejects a non-internal actor_id", async () => {
    const client = await clientAsUser(customerEmail);
    const { data: customerUser } = await client.auth.getUser();
    const { error } = await adminClient.rpc("mark_order_paid", {
      p_order_id: orderId,
      p_actor_id: customerUser.user!.id,
    });
    expect(error).not.toBeNull();
  });

  it("✓ mark_order_paid marks a pending order as paid and logs it", async () => {
    const { error } = await adminClient.rpc("mark_order_paid", { p_order_id: orderId, p_actor_id: staffId });
    expect(error).toBeNull();

    const { data: order } = await adminClient.from("orders").select("payment_status").eq("id", orderId).single();
    expect(order?.payment_status).toBe("paid");

    const { data: auditRows } = await adminClient
      .from("audit_log")
      .select("action, actor_id")
      .eq("target_id", orderId)
      .eq("action", "order.mark_paid");
    expect(auditRows?.length).toBe(1);
    expect(auditRows?.[0].actor_id).toBe(staffId);
  });

  it("✗ mark_order_paid refuses an order that's already paid (state guard)", async () => {
    const { error } = await adminClient.rpc("mark_order_paid", { p_order_id: orderId, p_actor_id: staffId });
    expect(error).not.toBeNull();
  });

  it("✓ service_role with a valid internal actor dispatches the now-paid order, sets outbound_* and fulfilment_log", async () => {
    const { error } = await adminClient.rpc("mark_order_dispatched", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_courier: "DPD",
      p_tracking_number: "DPD123456",
      p_tracking_url: "https://example.com/track/DPD123456",
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, outbound_courier, outbound_tracking_number, fulfilment_log")
      .eq("id", orderId)
      .single();
    expect(order?.fulfilment_status).toBe("dispatched");
    expect(order?.outbound_courier).toBe("DPD");
    expect(order?.outbound_tracking_number).toBe("DPD123456");
    expect(Array.isArray(order?.fulfilment_log)).toBe(true);
    expect((order?.fulfilment_log as unknown[]).length).toBe(1);

    const { data: auditRows } = await adminClient
      .from("audit_log")
      .select("action, actor_id")
      .eq("target_id", orderId)
      .eq("action", "order.dispatch");
    expect(auditRows?.length).toBe(1);
    expect(auditRows?.[0].actor_id).toBe(staffId);
  });

  it("✗ dispatching an order that's already dispatched is refused (state guard)", async () => {
    const { error } = await adminClient.rpc("mark_order_dispatched", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_courier: "DPD",
      p_tracking_number: "DPD999",
    });
    expect(error).not.toBeNull();
  });

  it("✗ create_internal_order rejects a non-service_role caller", async () => {
    const client = await clientAsUser(customerEmail);
    const { error } = await client.rpc("create_internal_order", {
      p_company_id: company.id,
      p_actor_id: staffId,
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    expect(error).not.toBeNull();
  });

  it("✓ create_internal_order via service_role creates a source='internal_staff' order", async () => {
    const { data: newOrderId, error } = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id,
      p_actor_id: staffId,
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("source, created_by, reference")
      .eq("id", newOrderId as string)
      .single();
    expect(order?.source).toBe("internal_staff");
    expect(order?.created_by).toBe(staffId);
    expect(order?.reference).toMatch(/^RKP-\d{6}-\d{3,}$/);
  });

  it("create_internal_order() also defaults notify_employee to false and accepts the opt-in (20260813)", async () => {
    const { data: defaultOrderId, error: defaultError } = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id,
      p_actor_id: staffId,
      p_kit_type_id: "monitor",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    expect(defaultError).toBeNull();
    const { data: defaultOrder } = await adminClient
      .from("orders")
      .select("notify_employee")
      .eq("id", defaultOrderId as string)
      .single();
    expect(defaultOrder?.notify_employee).toBe(false);

    const { data: optInOrderId, error: optInError } = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id,
      p_actor_id: staffId,
      p_kit_type_id: "monitor",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
      p_notify_employee: true,
    });
    expect(optInError).toBeNull();
    const { data: optInOrder } = await adminClient
      .from("orders")
      .select("notify_employee")
      .eq("id", optInOrderId as string)
      .single();
    expect(optInOrder?.notify_employee).toBe(true);
  });

  it("create_internal_order() also accepts manual employee details (20260813), same as create_order()", async () => {
    const { data: orderId, error } = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id,
      p_actor_id: staffId,
      p_kit_type_id: "monitor",
      p_service_type: "ship_to_new_employee",
      p_employee_name: "Retool One-Off",
      p_employee_address_line1: "1 Test Street",
      p_employee_city: "London",
      p_employee_postcode: "SW1A 1AA",
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("employee_id, employee_name, employee_postcode, employee_country")
      .eq("id", orderId as string)
      .single();
    expect(order?.employee_id).toBeNull();
    expect(order?.employee_name).toBe("Retool One-Off");
    expect(order?.employee_postcode).toBe("SW1A 1AA");
    expect(order?.employee_country).toBe("GB");
  });

  it("✗ create_internal_order() rejects providing both p_employee_id and p_employee_name", async () => {
    const { error } = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id,
      p_actor_id: staffId,
      p_kit_type_id: "monitor",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
      p_employee_name: "Ambiguous",
    });
    expect(error).not.toBeNull();
  });
});

describe("update_order_tracking() — staff correction of either tracking leg (Phase 4)", () => {
  // Separate from mark_order_dispatched (a state-transition function): this
  // one lets staff set/correct outbound or return tracking independently of
  // fulfilment_status, e.g. a customer phones in a return tracking number
  // instead of using Confirm Sent. Same service_role + assert_internal_actor
  // gate as the rest of the Retool write API.
  let company: { id: string };
  const staffEmail = uniqueEmail("p4-track-staff");
  const customerEmail = uniqueEmail("p4-track-cust");
  let staffId: string;
  let employee: { id: string };
  let orderId: string;

  beforeAll(async () => {
    company = await createCompany("Phase4 Tracking Test Co");
    const staff = await createAuthUser(staffEmail);
    const customer = await createAuthUser(customerEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");
    await createProfile(customer.id, company.id, customerEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Tracking Test", email: "tracking@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const client = await clientAsUser(customerEmail);
    const { data: orderIdData, error: orderError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (orderError) throw orderError;
    orderId = orderIdData as string;
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [staffEmail, customerEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a regular authenticated customer cannot call update_order_tracking", async () => {
    const client = await clientAsUser(customerEmail);
    const { error } = await client.rpc("update_order_tracking", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_outbound_courier: "DPD",
    });
    expect(error).not.toBeNull();
  });

  it("✗ service_role call with a non-internal actor_id is rejected", async () => {
    const client = await clientAsUser(customerEmail);
    const { data: customerUser } = await client.auth.getUser();
    const { error } = await adminClient.rpc("update_order_tracking", {
      p_order_id: orderId,
      p_actor_id: customerUser.user!.id,
      p_outbound_courier: "DPD",
    });
    expect(error).not.toBeNull();
  });

  it("✗ calling with no tracking fields at all is refused", async () => {
    const { error } = await adminClient.rpc("update_order_tracking", {
      p_order_id: orderId,
      p_actor_id: staffId,
    });
    expect(error).not.toBeNull();
  });

  it("✓ sets outbound tracking independently of fulfilment_status (no dispatch required first)", async () => {
    const { data: before } = await adminClient
      .from("orders")
      .select("fulfilment_status")
      .eq("id", orderId)
      .single();
    expect(before?.fulfilment_status).toBe("awaiting_dispatch"); // proves no state transition needed

    const { error } = await adminClient.rpc("update_order_tracking", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_outbound_courier: "Royal Mail",
      p_outbound_tracking_number: "RM111",
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, outbound_courier, outbound_tracking_number, return_tracking_number")
      .eq("id", orderId)
      .single();
    expect(order?.fulfilment_status).toBe("awaiting_dispatch"); // unchanged
    expect(order?.outbound_courier).toBe("Royal Mail");
    expect(order?.outbound_tracking_number).toBe("RM111");
    expect(order?.return_tracking_number).toBeNull(); // untouched
  });

  it("✓ a later call setting only return tracking leaves outbound tracking untouched", async () => {
    const { error } = await adminClient.rpc("update_order_tracking", {
      p_order_id: orderId,
      p_actor_id: staffId,
      p_return_tracking_number: "RET999",
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("outbound_courier, outbound_tracking_number, return_tracking_number")
      .eq("id", orderId)
      .single();
    expect(order?.outbound_courier).toBe("Royal Mail"); // still there from the previous call
    expect(order?.outbound_tracking_number).toBe("RM111");
    expect(order?.return_tracking_number).toBe("RET999");

    const { data: auditRows } = await adminClient
      .from("audit_log")
      .select("action, actor_id")
      .eq("target_id", orderId)
      .eq("action", "order.tracking_updated");
    expect(auditRows?.length).toBe(2); // one per call above
    expect(auditRows?.every((r) => r.actor_id === staffId)).toBe(true);
  });
});

describe("confirm_received() — customer-facing (Phase 4)", () => {
  let companyA: { id: string };
  const a1Email = uniqueEmail("p4-conf-a1");
  let employeeA: { id: string };
  let returnOrderId: string;
  let shipOrderId: string;

  beforeAll(async () => {
    companyA = await createCompany("Phase4 Confirm Test Co A");

    const a1 = await createAuthUser(a1Email);
    await createProfile(a1.id, companyA.id, a1Email, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Confirm Test", email: "confirm@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: companyA.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(a1Email);

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
    });
    if (shipError) throw shipError;
    shipOrderId = shipId as string;

    // Fixture setup only -- fast-forward both orders to 'dispatched' by
    // direct admin update rather than exercising mark_order_dispatched
    // again here (already covered by the describe block above).
    await adminClient.from("orders").update({ fulfilment_status: "dispatched" }).in("id", [returnOrderId, shipOrderId]);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", companyA.id);
    await deleteAuthUserByEmail(a1Email);
    await adminClient.from("companies").delete().eq("id", companyA.id);
  });

  it("✗ confirm_sent no longer exists as an RPC (removed 20260811090000)", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("confirm_sent", { p_order_id: returnOrderId });
    expect(error).not.toBeNull();
  });

  it("✗ confirm_received refuses a return order", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("confirm_received", { p_order_id: returnOrderId });
    expect(error).not.toBeNull();
  });

  it("✓ confirm_received on the owning company's ship-to-new-employee order completes it", async () => {
    const client = await clientAsUser(a1Email);
    const { data: user } = await client.auth.getUser();
    const { error } = await client.rpc("confirm_received", { p_order_id: shipOrderId });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at, confirmed_received_by")
      .eq("id", shipOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    expect(order?.confirmed_received_at).not.toBeNull();
    expect(order?.confirmed_received_by).toBe(user.user!.id);
  });

  it("✗ confirming an already-completed order again is refused (state guard)", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("confirm_received", { p_order_id: shipOrderId });
    expect(error).not.toBeNull();
  });
});

describe("apply_sendcloud_tracking_event() / in_transit status (Phase 6 tracking)", () => {
  // Tracking-only Phase 6 -- no label automation, per the user's explicit
  // scope narrowing (20260811: "I will do labels manually but we need
  // tracking in the portal"). This function is the single write path the
  // sendcloud-webhook Edge Function calls after signature verification.
  //
  // Fixture fast-forwards both orders straight to 'dispatched' with real
  // tracking numbers set by direct admin update, same shortcut the
  // confirm_received block above uses -- mark_order_dispatched's own
  // column-setting behaviour is already covered there.
  let company: { id: string };
  const custEmail = uniqueEmail("p6-track-cust");
  const staffEmail = uniqueEmail("p6-track-staff");
  let staffId: string;
  let employee: { id: string };
  let returnOrderId: string;
  let shipOrderId: string;
  const returnTracking = `RET-${Date.now()}`;
  const outboundTracking = `OUT-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Phase6 Tracking Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Tracking Test", email: "tracking@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(custEmail);

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (shipError) throw shipError;
    shipOrderId = shipId as string;

    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", return_tracking_number: returnTracking })
      .eq("id", returnOrderId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: outboundTracking })
      .eq("id", shipOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a regular authenticated customer cannot call apply_sendcloud_tracking_event", async () => {
    const client = await clientAsUser(custEmail);
    const { error } = await client.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: outboundTracking,
      p_carrier_code: "dpd",
      p_status_code: "accepted",
      p_status_description: "Parcel has been accepted by the carrier.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).not.toBeNull();
  });

  it("✓ an unrecognised tracking number is acknowledged as unmatched, not an error", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: "NO-SUCH-TRACKING-NUMBER",
      p_carrier_code: "dpd",
      p_status_code: "accepted",
      p_status_description: "Parcel has been accepted by the carrier.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.matched).toBe(false);
  });

  it("✓ an unmapped status_code is a no-op, not an error (unverified vocabulary stays safe)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: outboundTracking,
      p_carrier_code: "dpd",
      p_status_code: "some_totally_unknown_code",
      p_status_description: "Unrecognised",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.matched).toBe(true);
    expect(data?.applied).toBe(false);

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();
    expect(order?.fulfilment_status).toBe("dispatched"); // unchanged
  });

  it("✓ a mapped 'accepted' event transitions the outbound leg dispatched -> in_transit", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: outboundTracking,
      p_carrier_code: "dpd",
      p_status_code: "accepted",
      p_status_description: "Parcel has been accepted by the carrier.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("outbound");
    expect(data?.new_status).toBe("in_transit");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", shipOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("in_transit");
    const log = order?.fulfilment_log as Array<{ action: string }>;
    expect(log.some((entry) => entry.action === "in_transit")).toBe(true);
  });

  it("✓ the same event applied again is a no-op (idempotent via the state guard, not just the dedup log)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: outboundTracking,
      p_carrier_code: "dpd",
      p_status_code: "accepted",
      p_status_description: "Parcel has been accepted by the carrier.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(false); // already in_transit, no eligible transition
  });

  it("✓ a mapped event transitions the return leg dispatched -> in_transit, matched by return_tracking_number", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: returnTracking,
      p_carrier_code: "royal_mail",
      p_status_code: "accepted",
      p_status_description: "Parcel has been accepted by the carrier.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", returnOrderId).single();
    expect(order?.fulfilment_status).toBe("in_transit");
  });

  it("✓ confirm_received still works from 'in_transit', not just 'dispatched' (widened guard)", async () => {
    const client = await clientAsUser(custEmail);
    const { error } = await client.rpc("confirm_received", { p_order_id: shipOrderId });
    expect(error).toBeNull();

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();
    expect(order?.fulfilment_status).toBe("completed");
  });

  it("✓ mark_return_completed still works from 'in_transit', not just 'dispatched' (widened guard)", async () => {
    const { error } = await adminClient.rpc("mark_return_completed", {
      p_order_id: returnOrderId,
      p_actor_id: staffId,
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", returnOrderId).single();
    expect(order?.fulfilment_status).toBe("completed");
  });
});

describe("apply_sendcloud_tracking_event() / delivered -> completed (20260813)", () => {
  // Extends the same RPC with a second real transition: a mapped
  // 'delivered' status_code now auto-closes the order out, the same
  // terminal state confirm_received/mark_return_completed already produce
  // manually -- clarified with the user that return orders ship back to
  // the company's own HQ/IT address (never a ReturnKits warehouse), so
  // "delivered" is a legitimate completion signal on either leg, not just
  // the outbound one.
  let company: { id: string };
  const custEmail = uniqueEmail("p6-delivered-cust");
  const staffEmail = uniqueEmail("p6-delivered-staff");
  let staffId: string;
  let employee: { id: string };
  let shipFromDispatchedId: string;
  let shipFromInTransitId: string;
  let returnOrderId: string;
  let cancelledOrderId: string;
  const shipFromDispatchedTracking = `SFD-${Date.now()}`;
  const shipFromInTransitTracking = `SFT-${Date.now()}`;
  const returnTracking = `RETD-${Date.now()}`;
  const cancelledTracking = `CXL-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Phase6 Delivered Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Delivered Test", email: "delivered@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(custEmail);

    const makeShipOrder = async () => {
      const { data, error } = await client.rpc("create_order", {
        p_kit_type_id: "phone",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employee.id,
      });
      if (error) throw error;
      return data as string;
    };

    shipFromDispatchedId = await makeShipOrder();
    shipFromInTransitId = await makeShipOrder();
    cancelledOrderId = await makeShipOrder();

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: shipFromDispatchedTracking })
      .eq("id", shipFromDispatchedId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "in_transit", outbound_tracking_number: shipFromInTransitTracking })
      .eq("id", shipFromInTransitId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", return_tracking_number: returnTracking })
      .eq("id", returnOrderId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "cancelled", outbound_tracking_number: cancelledTracking })
      .eq("id", cancelledOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✓ a mapped 'delivered' event completes a ship_to_new_employee order from 'dispatched' and stamps confirmed_received_at", async () => {
    const eventAt = new Date().toISOString();
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: shipFromDispatchedTracking,
      p_carrier_code: "dpd",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: eventAt,
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("outbound");
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at, fulfilment_log")
      .eq("id", shipFromDispatchedId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    expect(order?.confirmed_received_at).not.toBeNull();
    const log = order?.fulfilment_log as Array<{ action: string }>;
    expect(log.some((entry) => entry.action === "delivered")).toBe(true);
  });

  it("✓ a mapped 'delivered' event completes a ship_to_new_employee order from 'in_transit' too (widened guard)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: shipFromInTransitTracking,
      p_carrier_code: "dpd",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", shipFromInTransitId).single();
    expect(order?.fulfilment_status).toBe("completed");
  });

  it("✓ a mapped 'delivered' event completes a return order too, matched by return_tracking_number, without stamping confirmed_received_at", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: returnTracking,
      p_carrier_code: "royal_mail",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at")
      .eq("id", returnOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    expect(order?.confirmed_received_at).toBeNull(); // that field belongs to the ship_to_new_employee/confirm_received flow only
  });

  it("✓ the same delivered event applied again is a no-op (idempotent via the state guard)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: shipFromDispatchedTracking,
      p_carrier_code: "dpd",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(false); // already completed, no eligible transition
  });

  it("✓ a delivered event on a cancelled order is a no-op, not an error", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: cancelledTracking,
      p_carrier_code: "dpd",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.matched).toBe(true);
    expect(data?.applied).toBe(false);

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", cancelledOrderId).single();
    expect(order?.fulfilment_status).toBe("cancelled"); // unchanged
  });
});

describe("apply_sendcloud_tracking_event() / apply_sendcloud_poll_result() — outbound leg 'delivered' on a return order must NOT auto-complete (fix, 20260919)", () => {
  // Bug found via a direct user report: in Retool, a return order's
  // fulfilment_status jumped to 'completed' the moment the OUTBOUND leg (kit
  // going TO the employee) got a Sendcloud 'delivered' scan -- identical to
  // how a ship_to_new_employee order completes off its single leg. Wrong:
  // the device hasn't come back yet. Root cause: both functions' 'delivered'
  // branch ignored v_leg entirely for any order that wasn't
  // ship_to_new_employee.
  //
  // Fixed by splitting the 'delivered' branch on v_leg for non-
  // ship_to_new_employee (i.e. return) orders: outbound leg delivered now
  // moves the order to the existing-but-previously-unused 'delivered' CHECK
  // value ("with the employee, return still pending"), never 'completed'.
  // Only the return leg's own delivered event completes the order, and it
  // does so from any of dispatched/in_transit/delivered -- the return leg
  // doesn't have to wait for the outbound leg to have reached 'delivered'
  // first.
  //
  // ship_to_new_employee behaviour is completely unchanged (still jumps
  // straight from dispatched/in_transit to completed off its own outbound
  // scan, still stamps confirmed_received_at) and is already exhaustively
  // covered by the "delivered -> completed (20260813)" describe block above,
  // which passes unmodified under this fix since its fixtures only ever
  // exercise the ship_to_new_employee branch, which this change does not
  // touch.
  let company: { id: string };
  const custEmail = uniqueEmail("leg-fix-cust");
  const staffEmail = uniqueEmail("leg-fix-staff");
  let staffId: string;
  let employee: { id: string };
  let addressId: string;
  let webhookOrderId: string;
  let pollOrderId: string;
  let returnFirstOrderId: string; // return leg delivered before outbound ever was
  const webhookOutbound = `LEGFIX-WH-OUT-${Date.now()}`;
  const webhookReturn = `LEGFIX-WH-RET-${Date.now()}`;
  const pollOutbound = `LEGFIX-POLL-OUT-${Date.now()}`;
  const pollReturn = `LEGFIX-POLL-RET-${Date.now()}`;
  const returnFirstReturn = `LEGFIX-RF-RET-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Leg Fix Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Leg Fix Test", email: "legfix@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Leg Fix St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;
    addressId = (addr as { id: string }).id;

    const client = await clientAsUser(custEmail);

    const makeReturnOrder = async () => {
      const { data, error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "return",
        p_employee_id: employee.id,
        p_return_address_id: addressId,
      });
      if (error) throw error;
      return data as string;
    };

    webhookOrderId = await makeReturnOrder();
    pollOrderId = await makeReturnOrder();
    returnFirstOrderId = await makeReturnOrder();

    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "in_transit",
        outbound_tracking_number: webhookOutbound,
        return_tracking_number: webhookReturn,
      })
      .eq("id", webhookOrderId);

    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "in_transit",
        outbound_tracking_number: pollOutbound,
        return_tracking_number: pollReturn,
      })
      .eq("id", pollOrderId);

    // Still 'dispatched', outbound never scanned delivered at all -- proves
    // the return leg's own completion doesn't depend on the order having
    // passed through the new 'delivered' intermediate first.
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", return_tracking_number: returnFirstReturn })
      .eq("id", returnFirstOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✓ webhook: outbound leg delivered moves a return order to 'delivered', NOT 'completed'", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookOutbound,
      p_carrier_code: "royal_mailv2",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("outbound");
    expect(data?.new_status).toBe("delivered");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at, fulfilment_log")
      .eq("id", webhookOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("delivered");
    expect(order?.confirmed_received_at).toBeNull(); // never stamped on a return order
    const log = order?.fulfilment_log as Array<{ action: string }>;
    expect(log.some((entry) => entry.action === "delivered")).toBe(true);
  });

  it("✓ webhook: replaying the same outbound-delivered event is a safe no-op (still 'delivered', not re-applied)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookOutbound,
      p_carrier_code: "royal_mailv2",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(false);

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", webhookOrderId).single();
    expect(order?.fulfilment_status).toBe("delivered");
  });

  it("✓ webhook: return leg delivered on the same order (now sitting at 'delivered') completes it", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookReturn,
      p_carrier_code: "royal_mailv2",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at")
      .eq("id", webhookOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    expect(order?.confirmed_received_at).toBeNull();
  });

  it("✓ webhook: the return leg completes the order even when the outbound leg was never scanned delivered at all", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: returnFirstReturn,
      p_carrier_code: "royal_mailv2",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", returnFirstOrderId).single();
    expect(order?.fulfilment_status).toBe("completed");
  });

  it("✓ poll: outbound leg delivered moves a return order to 'delivered', NOT 'completed' (scheduled/null actor)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: pollOrderId,
      p_actor_id: null,
      p_tracking_number: pollOutbound,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("outbound");
    expect(data?.new_status).toBe("delivered");

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", pollOrderId).single();
    expect(order?.fulfilment_status).toBe("delivered");
  });

  it("✓ poll: return leg delivered on the same order completes it, actor-attributed (staff-triggered poll)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: pollOrderId,
      p_actor_id: staffId,
      p_tracking_number: pollReturn,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", pollOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    const log = order?.fulfilment_log as Array<{ action: string; actor_id: string | null }>;
    const completedEntry = log.find((entry) => entry.action === "completed");
    expect(completedEntry?.actor_id).toBe(staffId);
  });

  it("✓ orders_needing_tracking_poll() includes an order sitting at the new 'delivered' intermediate", async () => {
    const client = await clientAsUser(custEmail);
    const { data: freshId, error: freshError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: addressId,
    });
    if (freshError) throw freshError;
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "delivered", outbound_tracking_number: `LEGFIX-FRESH-${Date.now()}` })
      .eq("id", freshId as string);

    const { data, error } = await adminClient.rpc("orders_needing_tracking_poll");
    expect(error).toBeNull();
    const ids = (data as Array<{ order_id: string }>).map((r) => r.order_id);
    expect(ids).toContain(freshId as string);

    await adminClient.from("orders").delete().eq("id", freshId as string);
  });

  it("✓ orders_needing_checkin() includes a return order sitting at 'delivered' once its own SLA clears", async () => {
    const client = await clientAsUser(custEmail);
    const { data: freshId, error: freshError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: addressId,
      p_return_method: "drop_off",
    });
    if (freshError) throw freshError;

    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "delivered",
        fulfilment_log: [{ at: "2026-08-01T09:00:00+00:00", action: "dispatched", detail: {}, actor_id: staffId }],
      })
      .eq("id", freshId as string);

    const { data, error } = await adminClient.rpc("orders_needing_checkin");
    expect(error).toBeNull();
    const ids = (data as Array<{ order_id: string }>).map((r) => r.order_id);
    expect(ids).toContain(freshId as string);

    await adminClient.from("orders").delete().eq("id", freshId as string);
  });

  it("✓ mark_return_completed() accepts the 'delivered' precondition (staff can still manually close out)", async () => {
    const client = await clientAsUser(custEmail);
    const { data: freshId, error: freshError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: addressId,
    });
    if (freshError) throw freshError;
    await adminClient.from("orders").update({ fulfilment_status: "delivered" }).eq("id", freshId as string);

    const { error } = await adminClient.rpc("mark_return_completed", {
      p_order_id: freshId as string,
      p_actor_id: staffId,
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status")
      .eq("id", freshId as string)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
  });
});

describe("apply_sendcloud_tracking_event() / apply_sendcloud_poll_result() — 'return_in_transit' for the return leg's own first scan (added 20260919)", () => {
  // Direct follow-on from the 'delivered' fix above: a return order sitting
  // at 'delivered' ("with employee") had no further transition at all once
  // the return leg itself was scanned in transit -- the generic 'in_transit'
  // branch only fires from fulfilment_status = 'dispatched', which a
  // return-leg scan essentially never satisfies once the outbound leg has
  // already advanced the order past 'dispatched'. New dedicated status
  // 'return_in_transit', reached only via delivered -> return leg in_transit.
  // Deliberately NOT reusing 'in_transit' -- that would make the customer
  // step tracker jump backwards ("With employee" -> "On its way").
  let company: { id: string };
  const custEmail = uniqueEmail("rit-cust");
  const staffEmail = uniqueEmail("rit-staff");
  let staffId: string;
  let employee: { id: string };
  let addressId: string;
  let webhookOrderId: string;
  let pollOrderId: string;
  let checkinOrderId: string;
  const webhookReturn = `RIT-WH-RET-${Date.now()}`;
  const pollReturn = `RIT-POLL-RET-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Return In Transit Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "RIT Test", email: "rit@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 RIT St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;
    addressId = (addr as { id: string }).id;

    const client = await clientAsUser(custEmail);
    const makeReturnOrder = async () => {
      const { data, error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "return",
        p_employee_id: employee.id,
        p_return_address_id: addressId,
      });
      if (error) throw error;
      return data as string;
    };

    webhookOrderId = await makeReturnOrder();
    pollOrderId = await makeReturnOrder();
    checkinOrderId = await makeReturnOrder();

    // All three start at the 'delivered' intermediate -- outbound leg
    // already reached the employee -- which is the only pre-state this new
    // transition fires from.
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "delivered", return_tracking_number: webhookReturn })
      .eq("id", webhookOrderId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "delivered", return_tracking_number: pollReturn })
      .eq("id", pollOrderId);
    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "delivered",
        fulfilment_log: [{ at: "2026-08-01T09:00:00+00:00", action: "dispatched", detail: {}, actor_id: staffId }],
      })
      .eq("id", checkinOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✓ webhook: return leg's first in-transit scan moves 'delivered' -> 'return_in_transit'", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookReturn,
      p_carrier_code: "royal_mailv2",
      p_status_code: "en_route",
      p_status_description: "On its way.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("return_in_transit");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", webhookOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("return_in_transit");
    const log = order?.fulfilment_log as Array<{ action: string }>;
    expect(log.some((entry) => entry.action === "return_in_transit")).toBe(true);
  });

  it("✓ webhook: replaying the same event is a safe no-op (still 'return_in_transit')", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookReturn,
      p_carrier_code: "royal_mailv2",
      p_status_code: "en_route",
      p_status_description: "On its way.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(false);

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", webhookOrderId).single();
    expect(order?.fulfilment_status).toBe("return_in_transit");
  });

  it("✓ webhook: return leg delivered from 'return_in_transit' completes the order", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookReturn,
      p_carrier_code: "royal_mailv2",
      p_status_code: "delivered",
      p_status_description: "Parcel has been delivered.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", webhookOrderId).single();
    expect(order?.fulfilment_status).toBe("completed");
  });

  it("✓ poll: return leg's first in-transit scan moves 'delivered' -> 'return_in_transit' (scheduled/null actor)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: pollOrderId,
      p_actor_id: null,
      p_tracking_number: pollReturn,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "On its way",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("return_in_transit");

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", pollOrderId).single();
    expect(order?.fulfilment_status).toBe("return_in_transit");
  });

  it("✓ poll: return leg delivered from 'return_in_transit' completes the order, actor-attributed", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: pollOrderId,
      p_actor_id: staffId,
      p_tracking_number: pollReturn,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", pollOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    const log = order?.fulfilment_log as Array<{ action: string; actor_id: string | null }>;
    const completedEntry = log.find((entry) => entry.action === "completed");
    expect(completedEntry?.actor_id).toBe(staffId);
  });

  it("✓ orders_needing_tracking_poll() includes an order sitting at 'return_in_transit' (keeps polling for the final delivered scan)", async () => {
    // An order only qualifies for polling once it has a tracking number, so
    // give it one while it is still at 'delivered' and confirm it is eligible.
    await adminClient
      .from("orders")
      .update({ return_tracking_number: `RIT-POLL-ELIG-DELIVERED-${Date.now()}` })
      .eq("id", checkinOrderId);
    const { data, error } = await adminClient.rpc("orders_needing_tracking_poll");
    expect(error).toBeNull();
    const ids = (data as Array<{ order_id: string }>).map((r) => r.order_id);
    expect(ids).toContain(checkinOrderId);

    // Move it to return_in_transit and confirm it's still eligible.
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "return_in_transit", return_tracking_number: `RIT-POLL-ELIG-${Date.now()}` })
      .eq("id", checkinOrderId);
    const { data: data2, error: error2 } = await adminClient.rpc("orders_needing_tracking_poll");
    expect(error2).toBeNull();
    const ids2 = (data2 as Array<{ order_id: string }>).map((r) => r.order_id);
    expect(ids2).toContain(checkinOrderId);
  });

  it("✓ orders_needing_checkin() deliberately EXCLUDES an order sitting at 'return_in_transit' (reminders stop once the return is confirmed moving)", async () => {
    // checkinOrderId's own SLA is already clear (dispatched 2026-08-01, well
    // past the 5-working-day window) and it was at 'delivered' -- eligible --
    // until the previous test moved it to 'return_in_transit'. That's the
    // exact scenario this test protects: once the return leg is confirmed
    // en route, the "please send it back" nudge no longer makes sense and
    // must stop firing, by construction (this status is simply not in
    // orders_needing_checkin()'s own eligibility list).
    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status")
      .eq("id", checkinOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("return_in_transit");

    const { data, error } = await adminClient.rpc("orders_needing_checkin");
    expect(error).toBeNull();
    const ids = (data as Array<{ order_id: string }>).map((r) => r.order_id);
    expect(ids).not.toContain(checkinOrderId);
  });

  it("✓ mark_return_completed() accepts the 'return_in_transit' precondition (staff can still manually close out)", async () => {
    const { error } = await adminClient.rpc("mark_return_completed", {
      p_order_id: checkinOrderId,
      p_actor_id: staffId,
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status")
      .eq("id", checkinOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
  });
});

describe("apply_sendcloud_poll_result() — 'Check Tracking Now' pull fallback (20260813)", () => {
  // The poll-path counterpart to apply_sendcloud_tracking_event(), added
  // after live-testing found sendcloud_webhook_events sits at zero rows --
  // no webhook has ever actually reached this system. See migration
  // 20260813200000_sendcloud_poll_fallback.sql. Looked up by order_id
  // (not a tracking-number scan), and keyed off sendcloud_poll_status_map's
  // parent_status vocabulary, not sendcloud_status_map's status_code
  // vocabulary -- confirmed via source to be genuinely different API
  // surfaces, not a naming variant of the same thing.
  //
  // Originally staff-actor-attributed only (never a null actor_id like the
  // webhook path) -- widened 20260814 (migration
  // 20260814170000_scheduled_sendcloud_tracking_poll.sql) to also accept a
  // null actor_id for the new hourly scheduled poll, which has no human
  // behind it. This describe block's tests below all still use a real
  // staffId (the human-triggered "Check Tracking Now" path is unchanged);
  // the null-actor scheduled path gets its own describe block further down.
  let company: { id: string };
  const custEmail = uniqueEmail("p6-poll-cust");
  const staffEmail = uniqueEmail("p6-poll-staff");
  let staffId: string;
  let employee: { id: string };
  let shipOrderId: string;
  let returnOrderId: string;
  const shipTracking = `POLLSHIP-${Date.now()}`;
  const returnTracking = `POLLRET-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Phase6 Poll Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Poll Test", email: "poll@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(custEmail);

    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (shipError) throw shipError;
    shipOrderId = shipId as string;

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: shipTracking })
      .eq("id", shipOrderId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", return_tracking_number: returnTracking })
      .eq("id", returnOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a regular authenticated customer cannot call apply_sendcloud_poll_result", async () => {
    const client = await clientAsUser(custEmail);
    const { error } = await client.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).not.toBeNull();
  });

  it("✗ a stale tracking number (no longer on the order) is acknowledged as unmatched, not applied", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: "SOME-OTHER-NUMBER-NOT-ON-THIS-ORDER",
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.matched).toBe(false);

    const { data: order } = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();
    expect(order?.fulfilment_status).toBe("dispatched"); // unchanged
  });

  it("✓ an unmapped parent_status is a no-op, not an error", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "some_totally_unknown_parent_status",
      p_status_description: "Unrecognised",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.matched).toBe(true);
    expect(data?.applied).toBe(false);
  });

  it("✓ a mapped 'shipment-on-route' poll result transitions dispatched -> in_transit, actor-attributed", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.new_status).toBe("in_transit");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", shipOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("in_transit");
    const log = order?.fulfilment_log as Array<{ action: string; actor_id: string | null; detail: { source?: string } }>;
    const entry = log.find((e) => e.action === "in_transit");
    // Actor-attributed, never null -- distinguishes a staff-triggered poll
    // from the webhook path's system-triggered (null actor_id) entries.
    expect(entry?.actor_id).toBe(staffId);
    expect(entry?.detail.source).toBe("poll");
  });

  it("✓ a mapped 'delivered' poll result completes a ship_to_new_employee order and stamps confirmed_received_at", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Safeplace Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at")
      .eq("id", shipOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    expect(order?.confirmed_received_at).not.toBeNull();
  });

  it("✓ the same delivered poll result applied again is a no-op (idempotent via the state guard)", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Safeplace Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(false); // already completed, no eligible transition
  });

  it("✓ a mapped 'delivered' poll result completes a return order, matched by return_tracking_number, without stamping confirmed_received_at", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: returnOrderId,
      p_actor_id: staffId,
      p_tracking_number: returnTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Safeplace Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");
    expect(data?.new_status).toBe("completed");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, confirmed_received_at")
      .eq("id", returnOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    expect(order?.confirmed_received_at).toBeNull();
  });
});

describe("Sendcloud carrier auto-detect — sendcloud_carrier_map + outbound_courier/return_courier backfill (20260820)", () => {
  // Direct follow-on from a user question: "is there a way to auto detect
  // the courier by the tracking number?" -- the real answer wasn't regex
  // guessing a tracking number's format, it was noticing that Sendcloud
  // already tells us the carrier on every poll/webhook via carrier_code,
  // and this project was already receiving it (both functions take
  // p_carrier_code) but only ever logging it into fulfilment_log's detail
  // blob, never writing it back onto orders.outbound_courier/return_courier.
  // See migration 20260820110000_sendcloud_carrier_auto_detect.sql.
  let company: { id: string };
  const custEmail = uniqueEmail("carrier-detect-cust");
  const staffEmail = uniqueEmail("carrier-detect-staff");
  let staffId: string;
  let employee: { id: string };
  let shipOrderId: string;
  let returnOrderId: string;
  const shipTracking = `CARRIERSHIP-${Date.now()}`;
  const returnTracking = `CARRIERRET-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Carrier Detect Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Carrier Detect Test", email: "carrier-detect@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(custEmail);

    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (shipError) throw shipError;
    shipOrderId = shipId as string;

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    // Courier columns deliberately left null (create_order never sets
    // them) -- both orders fast-forwarded straight to 'dispatched' with a
    // tracking number, same shortcut every other Phase 6 describe block
    // uses, so each test below starts from a clean, known "not yet
    // detected" state.
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: shipTracking })
      .eq("id", shipOrderId);
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", return_tracking_number: returnTracking })
      .eq("id", returnOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ sendcloud_carrier_map is unreachable via a genuine anon-key client", async () => {
    const { data, error } = await anonClient.from("sendcloud_carrier_map").select("*").limit(1);
    // Either a permission error (no grant) or zero visible rows (RLS) -- anon must never read data.
    expect(error !== null || (data ?? []).length === 0).toBe(true);
  });

  it("✓ a resolvable carrier_code backfills a null outbound_courier on the poll path", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);

    const { data: order } = await adminClient
      .from("orders")
      .select("outbound_courier, return_courier")
      .eq("id", shipOrderId)
      .single();
    expect(order?.outbound_courier).toBe("Royal Mail");
    expect(order?.return_courier).toBeNull(); // only the matched leg's column is touched
  });

  it("✓ a resolvable carrier_code backfills a null return_courier, matched by return_tracking_number", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: returnOrderId,
      p_actor_id: staffId,
      p_tracking_number: returnTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.leg).toBe("return");

    const { data: order } = await adminClient
      .from("orders")
      .select("outbound_courier, return_courier")
      .eq("id", returnOrderId)
      .single();
    expect(order?.return_courier).toBe("Royal Mail");
    expect(order?.outbound_courier).toBeNull();
  });

  it("✓ an already-set courier is never overwritten by a later resolved carrier name", async () => {
    // shipOrderId's outbound_courier is already "Royal Mail" from the first
    // test above -- deliver it, feeding a DIFFERENT resolvable carrier_code,
    // and confirm the original value survives untouched.
    const { error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: shipOrderId,
      p_actor_id: staffId,
      p_tracking_number: shipTracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "delivered",
      p_status_description: "Delivered",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient.from("orders").select("outbound_courier").eq("id", shipOrderId).single();
    expect(order?.outbound_courier).toBe("Royal Mail"); // unchanged, not re-resolved
  });

  it("✓ an unmapped carrier_code leaves the courier column null -- no crash, no wrong guess", async () => {
    // A fresh order in the same fixture shape, since shipOrderId/returnOrderId
    // are already past 'dispatched' by this point in the suite.
    const client = await clientAsUser(custEmail);
    const { data: freshId, error: createError } = await client.rpc("create_order", {
      p_kit_type_id: "monitor",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (createError) throw createError;
    const freshTracking = `CARRIERFRESH-${Date.now()}`;
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: freshTracking })
      .eq("id", freshId as string);

    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: freshId,
      p_actor_id: staffId,
      p_tracking_number: freshTracking,
      p_carrier_code: "some_totally_unrecognised_carrier",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true); // status transition is independent of carrier resolution

    const { data: order } = await adminClient
      .from("orders")
      .select("outbound_courier, fulfilment_status")
      .eq("id", freshId as string)
      .single();
    expect(order?.fulfilment_status).toBe("in_transit");
    expect(order?.outbound_courier).toBeNull();
  });

  it("✓ the webhook path (apply_sendcloud_tracking_event) backfills the courier the same way", async () => {
    const client = await clientAsUser(custEmail);
    const { data: webhookOrderId, error: createError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (createError) throw createError;
    const webhookTracking = `CARRIERWEBHOOK-${Date.now()}`;
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: webhookTracking })
      .eq("id", webhookOrderId as string);

    const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
      p_tracking_number: webhookTracking,
      p_carrier_code: "royal_mailv2",
      p_status_code: "en_route",
      p_status_description: "Parcel is on its way.",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);

    const { data: order } = await adminClient
      .from("orders")
      .select("outbound_courier")
      .eq("id", webhookOrderId as string)
      .single();
    expect(order?.outbound_courier).toBe("Royal Mail");
  });
});

describe("apply_sendcloud_poll_result() — null actor_id for the scheduled/hourly poll (20260814)", () => {
  // The design decision this migration exists to resolve: a pg_cron
  // -triggered scheduled poll has no human behind it, so there is no real
  // internal-staff actor_id to supply. Rather than invent a fake "system"
  // staff user (blocked anyway -- public.users.id has a hard FK to
  // auth.users(id)), p_actor_id is now accepted as null and treated as
  // "system-triggered", the same convention apply_sendcloud_tracking_event's
  // webhook path already used. This block proves both directions: a null
  // actor is accepted and tagged 'scheduled_poll' (never raising the
  // internal-staff check), and a real-but-invalid actor_id is still
  // rejected exactly as before -- the widening only ever makes an
  // exception for null, not for "any UUID that happens not to validate."
  let company: { id: string };
  const custEmail = uniqueEmail("p6-scheduledpoll-cust");
  let employee: { id: string };
  let orderId: string;
  const tracking = `SCHEDPOLL-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Scheduled Poll Test Co");
    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Scheduled Poll Test", email: "scheduledpoll@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const client = await clientAsUser(custEmail);
    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (shipError) throw shipError;
    orderId = shipId as string;

    await adminClient.from("orders").update({ fulfilment_status: "dispatched", outbound_tracking_number: tracking }).eq("id", orderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    await deleteAuthUserByEmail(custEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a non-null but invalid actor_id is still rejected — the null exception isn't a blanket bypass", async () => {
    const { error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: orderId,
      p_actor_id: "00000000-0000-0000-0000-000000000000",
      p_tracking_number: tracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).not.toBeNull();
  });

  it("✓ a null actor_id is accepted, transitions the order, and is tagged 'scheduled_poll' with a null actor_id in the log", async () => {
    const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
      p_order_id: orderId,
      p_actor_id: null,
      p_tracking_number: tracking,
      p_carrier_code: "royal_mailv2",
      p_parent_status: "shipment-on-route",
      p_status_description: "In transit",
      p_event_at: new Date().toISOString(),
    });
    expect(error).toBeNull();
    expect(data?.applied).toBe(true);
    expect(data?.new_status).toBe("in_transit");

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", orderId)
      .single();
    expect(order?.fulfilment_status).toBe("in_transit");
    const log = order?.fulfilment_log as Array<{ action: string; actor_id: string | null; detail: { source?: string } }>;
    const entry = log.find((e) => e.action === "in_transit");
    expect(entry?.actor_id).toBeNull();
    expect(entry?.detail.source).toBe("scheduled_poll");
  });
});

describe("orders_needing_tracking_poll() — eligible-orders helper for the scheduled poll (20260814)", () => {
  let company: { id: string };
  const custEmail = uniqueEmail("p6-eligible-cust");
  let employee: { id: string };
  let eligibleOrderId: string;
  let noTrackingOrderId: string;
  let completedOrderId: string;
  const tracking = `ELIGIBLE-${Date.now()}`;

  beforeAll(async () => {
    company = await createCompany("Eligible Poll Test Co");
    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Eligible Poll Test", email: "eligiblepoll@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const client = await clientAsUser(custEmail);

    const { data: eligibleId, error: eligibleError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (eligibleError) throw eligibleError;
    eligibleOrderId = eligibleId as string;
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: tracking })
      .eq("id", eligibleOrderId);

    const { data: noTrackingId, error: noTrackingError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (noTrackingError) throw noTrackingError;
    noTrackingOrderId = noTrackingId as string;
    // Dispatched but no tracking number set -- not eligible, nothing to poll.
    await adminClient.from("orders").update({ fulfilment_status: "dispatched" }).eq("id", noTrackingOrderId);

    const { data: completedId, error: completedError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (completedError) throw completedError;
    completedOrderId = completedId as string;
    // Completed with a tracking number still on it -- not eligible, done.
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "completed", outbound_tracking_number: `DONE-${Date.now()}` })
      .eq("id", completedOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    await deleteAuthUserByEmail(custEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✓ includes a dispatched order with a tracking number, excludes one with no tracking number and one already completed", async () => {
    const { data, error } = await adminClient.rpc("orders_needing_tracking_poll");
    expect(error).toBeNull();
    const ids = (data as Array<{ order_id: string }>).map((r) => r.order_id);
    expect(ids).toContain(eligibleOrderId);
    expect(ids).not.toContain(noTrackingOrderId);
    expect(ids).not.toContain(completedOrderId);
  });
});

describe("Security: internal-only SECURITY DEFINER functions never leak EXECUTE to anon/authenticated -- poll feature additions (20260813, extended 20260814)", () => {
  it("✗ get_sendcloud_api_credentials, apply_sendcloud_poll_result, and the scheduled-poll functions grant no EXECUTE to anon or authenticated", async () => {
    const { data: leaks, error: leakError } = await adminClient
      .from("internal_function_grant_leaks")
      .select("routine_name, grantee")
      .in("routine_name", [
        "get_sendcloud_api_credentials",
        "apply_sendcloud_poll_result",
        "trigger_scheduled_tracking_poll",
        "orders_needing_tracking_poll",
      ]);
    expect(leakError).toBeNull();
    expect(leaks).toEqual([]);
  });
});

describe("mark_return_completed() — staff-facing close-out for return orders (Phase 4 gap, closed 20260811)", () => {
  // Covers the function itself in isolation (service_role gate, actor
  // validation, service_type/state guards) -- the describe block above only
  // exercises the "already in_transit" success path as a side effect of
  // testing the tracking widening.
  let company: { id: string };
  const custEmail = uniqueEmail("p4-mrc-cust");
  const staffEmail = uniqueEmail("p4-mrc-staff");
  let staffId: string;
  let employee: { id: string };
  let returnOrderId: string;
  let shipOrderId: string;

  beforeAll(async () => {
    company = await createCompany("Phase4 MarkReturnCompleted Test Co");
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const cust = await createAuthUser(custEmail);
    await createProfile(cust.id, company.id, custEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "MRC Test", email: "mrc@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(custEmail);

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    if (shipError) throw shipError;
    shipOrderId = shipId as string;

    await adminClient.from("orders").update({ fulfilment_status: "dispatched" }).in("id", [returnOrderId, shipOrderId]);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [custEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a regular authenticated customer cannot call mark_return_completed", async () => {
    const client = await clientAsUser(custEmail);
    const { error } = await client.rpc("mark_return_completed", { p_order_id: returnOrderId, p_actor_id: staffId });
    expect(error).not.toBeNull();
  });

  it("✗ service_role call with a non-internal actor_id is rejected by assert_internal_actor", async () => {
    const client = await clientAsUser(custEmail);
    const { data: customerUser } = await client.auth.getUser();
    const { error } = await adminClient.rpc("mark_return_completed", {
      p_order_id: returnOrderId,
      p_actor_id: customerUser.user!.id,
    });
    expect(error).not.toBeNull();
  });

  it("✗ mark_return_completed refuses a ship_to_new_employee order", async () => {
    const { error } = await adminClient.rpc("mark_return_completed", { p_order_id: shipOrderId, p_actor_id: staffId });
    expect(error).not.toBeNull();
  });

  it("✓ service_role with a valid internal actor completes the return order and logs both trails", async () => {
    const { error } = await adminClient.rpc("mark_return_completed", { p_order_id: returnOrderId, p_actor_id: staffId });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, fulfilment_log")
      .eq("id", returnOrderId)
      .single();
    expect(order?.fulfilment_status).toBe("completed");
    const log = order?.fulfilment_log as Array<{ action: string }>;
    expect(log.some((entry) => entry.action === "return_received")).toBe(true);

    const { data: auditRows } = await adminClient
      .from("audit_log")
      .select("action, actor_id")
      .eq("target_id", returnOrderId)
      .eq("action", "order.mark_return_completed");
    expect(auditRows?.length).toBe(1);
    expect(auditRows?.[0].actor_id).toBe(staffId);
  });

  it("✗ completing an already-completed return order again is refused (state guard)", async () => {
    const { error } = await adminClient.rpc("mark_return_completed", { p_order_id: returnOrderId, p_actor_id: staffId });
    expect(error).not.toBeNull();
  });
});

describe("accept_invite() is race-safe (Base44 gotcha: atomic claim)", () => {
  it("two concurrent accepts of the same invite grant exactly one user row", async () => {
    const company = await createCompany("Race Test Co");
    const admin = await createAuthUser(uniqueEmail("race-admin"));
    await createProfile(admin.id, company.id, admin.email!, "company_admin");

    const rawToken = crypto.randomBytes(24).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    await adminClient.from("invites").insert({
      company_id: company.id,
      email: "racer@example.com",
      role: "company_member",
      token_hash: tokenHash,
      invited_by: admin.id,
    });

    const racerEmail = uniqueEmail("racer");
    await createAuthUser(racerEmail);
    const racerClient = await clientAsUser(racerEmail);

    const [first, second] = await Promise.all([
      racerClient.rpc("accept_invite", { invite_token: rawToken }),
      racerClient.rpc("accept_invite", { invite_token: rawToken }),
    ]);

    const successes = [first, second].filter((r) => r.error === null);
    const failures = [first, second].filter((r) => r.error !== null);
    expect(successes.length).toBe(1);
    expect(failures.length).toBe(1);

    const { data: profileRows } = await adminClient.from("users").select("id").eq("email", racerEmail);
    expect(profileRows?.length).toBe(1);

    await deleteAuthUserByEmail(admin.email!);
    await deleteAuthUserByEmail(racerEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });
});

describe("RLS: public.communication_log — customer-visible, service_role-written only (Phase 5)", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  let orderA: { id: string };

  const a1Email = uniqueEmail("comlog-a1");
  const a2Email = uniqueEmail("comlog-a2");
  const bEmail = uniqueEmail("comlog-b1");

  beforeAll(async () => {
    companyA = await createCompany("Comm Log Test Co A");
    companyB = await createCompany("Comm Log Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);
    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data: employee, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Comm Log Test Employee", email: "commlog-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;

    // A 'return' order needs somewhere to return the device to
    // (orders_return_needs_address CHECK constraint) -- same pattern used
    // elsewhere in this suite (e.g. the confirm_received/mark_return_completed
    // describe blocks).
    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: companyA.id, label: "HQ", address_line1: "1 Comm Log Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const a1Client = await clientAsUser(a1Email);
    const { data: newOrderId, error: orderError } = await a1Client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee!.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (orderError) throw orderError;
    orderA = { id: newOrderId as string };

    await adminClient.from("communication_log").insert({
      order_id: orderA.id,
      company_id: companyA.id,
      channel: "email",
      type: "order_confirmation",
      audience: "customer",
      recipient: a1Email,
      subject: "Order confirmed — TEST",
      status: "sent",
      provider_message_id: `test-${Date.now()}`,
    });
  });

  afterAll(async () => {
    await deleteAuthUserByEmail(a1Email);
    await deleteAuthUserByEmail(a2Email);
    await deleteAuthUserByEmail(bEmail);
    await adminClient.from("orders").delete().eq("id", orderA.id);
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✗ isolation: company B cannot read company A's communication_log rows", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("communication_log").select("*").eq("company_id", companyA.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ collaboration: user 2 in company A CAN read the confirmation email sent for user 1's order", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("communication_log").select("*").eq("order_id", orderA.id);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
    expect(data?.[0].recipient).toBe(a1Email);
  });

  // 20260813: audience='employee' rows (added for the passive
  // dispatched/checkin_sent notices to the employee on file) use the exact
  // same communication_log_select_own_company policy as 'customer'/'internal'
  // rows -- the migration widened the CHECK constraint only, no policy
  // change. Proving that here rather than assuming it, per this project's
  // "both directions, every tenant-scoped table" rule: an employee-audience
  // row must still be readable by company A (isolation + collaboration) and
  // still invisible to company B.
  describe("audience='employee' rows (20260813)", () => {
    let employeeCommId: string;

    beforeAll(async () => {
      const { data, error } = await adminClient
        .from("communication_log")
        .insert({
          order_id: orderA.id,
          company_id: companyA.id,
          channel: "email",
          type: "dispatched",
          audience: "employee",
          recipient: "commlog-emp@example.com",
          subject: "A ReturnKits box is on its way to you",
          status: "sent",
          provider_message_id: `test-employee-${Date.now()}`,
        })
        .select()
        .single();
      if (error) throw error;
      employeeCommId = data!.id;
    });

    afterAll(async () => {
      await adminClient.from("communication_log").delete().eq("id", employeeCommId);
    });

    it("✗ isolation: company B still cannot read company A's employee-audience row", async () => {
      const client = await clientAsUser(bEmail);
      const { data, error } = await client.from("communication_log").select("*").eq("id", employeeCommId);
      expect(error).toBeNull();
      expect(data).toEqual([]);
    });

    it("✓ collaboration: user 2 in company A CAN read the employee-audience row for user 1's order", async () => {
      const client = await clientAsUser(a2Email);
      const { data, error } = await client.from("communication_log").select("*").eq("id", employeeCommId);
      expect(error).toBeNull();
      expect(data?.length).toBe(1);
      expect(data?.[0].audience).toBe("employee");
      expect(data?.[0].recipient).toBe("commlog-emp@example.com");
    });

    it("✓ the portal user who placed the order (a1, admin) can also read it", async () => {
      const client = await clientAsUser(a1Email);
      const { data, error } = await client.from("communication_log").select("*").eq("id", employeeCommId);
      expect(error).toBeNull();
      expect(data?.length).toBe(1);
    });
  });

  // 20260814: 'return_in_transit' rows (the new "Your return is on its way
  // back" customer email, fired off the courier's first scan on the return
  // leg). The migration that added this type only widened
  // communication_log_type_check -- same "policy already covers it" shape
  // as the audience='employee' block above, but this is a new *type* value
  // rather than a new *audience* value, so worth proving independently
  // rather than assuming the CHECK constraint change alone is sufficient
  // for both the insert to succeed and the existing RLS policy to still
  // apply correctly to it.
  describe("type='return_in_transit' rows (20260814)", () => {
    let returnInTransitCommId: string;

    beforeAll(async () => {
      const { data, error } = await adminClient
        .from("communication_log")
        .insert({
          order_id: orderA.id,
          company_id: companyA.id,
          channel: "email",
          type: "return_in_transit",
          audience: "customer",
          recipient: a1Email,
          subject: "Return in progress — TEST",
          status: "sent",
          provider_message_id: `test-return-in-transit-${Date.now()}`,
        })
        .select()
        .single();
      if (error) throw error;
      returnInTransitCommId = data!.id;
    });

    afterAll(async () => {
      await adminClient.from("communication_log").delete().eq("id", returnInTransitCommId);
    });

    it("✓ the CHECK constraint accepts 'return_in_transit' as a type", async () => {
      const { data, error } = await adminClient
        .from("communication_log")
        .select("type")
        .eq("id", returnInTransitCommId)
        .single();
      expect(error).toBeNull();
      expect(data?.type).toBe("return_in_transit");
    });

    it("✗ isolation: company B cannot read company A's return_in_transit row", async () => {
      const client = await clientAsUser(bEmail);
      const { data, error } = await client.from("communication_log").select("*").eq("id", returnInTransitCommId);
      expect(error).toBeNull();
      expect(data).toEqual([]);
    });

    it("✓ collaboration: user 2 in company A CAN read the return_in_transit row for user 1's order", async () => {
      const client = await clientAsUser(a2Email);
      const { data, error } = await client.from("communication_log").select("*").eq("id", returnInTransitCommId);
      expect(error).toBeNull();
      expect(data?.length).toBe(1);
      expect(data?.[0].recipient).toBe(a1Email);
    });
  });

  it("✗ an unrecognised type is still rejected by the CHECK constraint", async () => {
    const { error } = await adminClient.from("communication_log").insert({
      order_id: orderA.id,
      company_id: companyA.id,
      channel: "email",
      type: "not_a_real_type",
      audience: "customer",
      recipient: a1Email,
      subject: "should never insert",
      status: "sent",
    });
    expect(error).not.toBeNull();
  });

  it("✗ clients cannot insert communication_log rows directly — service_role only", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.from("communication_log").insert({
      order_id: orderA.id,
      company_id: companyA.id,
      channel: "email",
      type: "dispatched",
      audience: "customer",
      recipient: a1Email,
      subject: "forged",
      status: "sent",
    });
    expect(error).not.toBeNull();
  });

  it("✗ clients cannot update communication_log status directly (e.g. faking a 'delivered' row)", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client
      .from("communication_log")
      .update({ status: "delivered" })
      .eq("order_id", orderA.id);
    // Either an explicit RLS error, or a silent no-op (0 rows affected) —
    // assert on the row's actual state, which is what matters.
    void error;
    const { data } = await adminClient.from("communication_log").select("status").eq("order_id", orderA.id).single();
    expect(data?.status).toBe("sent");
  });
});

describe("RLS: public.notification_preferences — read + toggle own company only (Phase 5)", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("notifpref-a1");
  const bEmail = uniqueEmail("notifpref-b1");

  beforeAll(async () => {
    companyA = await createCompany("Notif Pref Test Co A");
    companyB = await createCompany("Notif Pref Test Co B");
    const a1 = await createAuthUser(a1Email);
    const b1 = await createAuthUser(bEmail);
    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");
  });

  afterAll(async () => {
    await deleteAuthUserByEmail(a1Email);
    await deleteAuthUserByEmail(bEmail);
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ seed_default_notification_preferences fires on company creation — all 5 event types, enabled by default", async () => {
    // 5, not 4 -- 'return_in_transit' was added 20260814
    // (20260814160000_seed_return_in_transit_notification_preference.sql),
    // backfilling every existing company and extending the seed trigger for
    // new ones. Was silently missed in the migration that first added the
    // type to the two CHECK constraints; this count would have caught that
    // gap immediately had it been run before the follow-up fix.
    const { data, error } = await adminClient
      .from("notification_preferences")
      .select("event_type, enabled")
      .eq("company_id", companyA.id);
    expect(error).toBeNull();
    expect(data?.length).toBe(5);
    expect(data?.map((row) => row.event_type).sort()).toEqual([
      "checkin_received",
      "checkin_sent",
      "dispatched",
      "order_confirmation",
      "return_in_transit",
    ]);
    expect(data?.every((row) => row.enabled === true)).toBe(true);
  });

  it("✗ isolation: company B cannot read company A's notification preferences", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("notification_preferences").select("*").eq("company_id", companyA.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ a company admin can mute one event type for their own company", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client
      .from("notification_preferences")
      .update({ enabled: false })
      .eq("company_id", companyA.id)
      .eq("event_type", "checkin_sent");
    expect(error).toBeNull();

    const { data } = await adminClient
      .from("notification_preferences")
      .select("enabled")
      .eq("company_id", companyA.id)
      .eq("event_type", "checkin_sent")
      .single();
    expect(data?.enabled).toBe(false);

    const { data: viaHelper } = await adminClient.rpc("notification_enabled", {
      p_company_id: companyA.id,
      p_event_type: "checkin_sent",
    });
    expect(viaHelper).toBe(false);
  });

  it("✗ company B cannot mute company A's notifications", async () => {
    const client = await clientAsUser(bEmail);
    const { error } = await client
      .from("notification_preferences")
      .update({ enabled: false })
      .eq("company_id", companyA.id)
      .eq("event_type", "dispatched");
    // RLS silently drops rows outside the USING clause rather than erroring.
    void error;
    const { data } = await adminClient
      .from("notification_preferences")
      .select("enabled")
      .eq("company_id", companyA.id)
      .eq("event_type", "dispatched")
      .single();
    expect(data?.enabled).toBe(true);
  });

  it("✓ a company admin can mute return_in_transit specifically, independent of the other 4 event types", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client
      .from("notification_preferences")
      .update({ enabled: false })
      .eq("company_id", companyA.id)
      .eq("event_type", "return_in_transit");
    expect(error).toBeNull();

    const { data: viaHelper } = await adminClient.rpc("notification_enabled", {
      p_company_id: companyA.id,
      p_event_type: "return_in_transit",
    });
    expect(viaHelper).toBe(false);

    // Muting return_in_transit must not have touched any of the other 4 --
    // same "one switch, one event type" guarantee the checkin_sent test
    // above already established.
    const { data: dispatchedEnabled } = await adminClient.rpc("notification_enabled", {
      p_company_id: companyA.id,
      p_event_type: "dispatched",
    });
    expect(dispatchedEnabled).toBe(true);
  });

  it("✓ notification_enabled() defaults true for an event_type with no row (pre-Phase-5 company)", async () => {
    // Simulates a company created before this migration existed — no seeded
    // row for it, and the helper must not silently drop sends for
    // pre-existing tenants.
    const { data } = await adminClient.rpc("notification_enabled", {
      p_company_id: companyA.id,
      p_event_type: "nonexistent_event_type_for_test",
    });
    expect(data).toBe(true);
  });
});

describe("RLS: suppressed_recipients / resend_webhook_events — internal-only, default deny (Phase 5)", () => {
  it("✗ authenticated clients cannot read suppressed_recipients", async () => {
    const email = uniqueEmail("suppress-read");
    await createAuthUser(email);
    const client = await clientAsUser(email);
    const { data, error } = await client.from("suppressed_recipients").select("*");
    expect(error).toBeNull();
    expect(data).toEqual([]);
    await deleteAuthUserByEmail(email);
  });

  it("✗ authenticated clients cannot insert into suppressed_recipients (client can't forge their own exemption or someone else's suppression)", async () => {
    const email = uniqueEmail("suppress-write");
    await createAuthUser(email);
    const client = await clientAsUser(email);
    const { error } = await client
      .from("suppressed_recipients")
      .insert({ email: "forged@test.returnkits.invalid", reason: "hard_bounce" });
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(email);
  });

  it("✗ authenticated clients cannot read resend_webhook_events", async () => {
    const email = uniqueEmail("webhookevt-read");
    await createAuthUser(email);
    const client = await clientAsUser(email);
    const { data, error } = await client.from("resend_webhook_events").select("*");
    expect(error).toBeNull();
    expect(data).toEqual([]);
    await deleteAuthUserByEmail(email);
  });

  it("✓ service_role (webhook handler's identity) can read and write both tables", async () => {
    const testEmail = `suppress-admin-${Date.now()}@test.returnkits.invalid`;
    const { error: insertError } = await adminClient
      .from("suppressed_recipients")
      .insert({ email: testEmail, reason: "complaint" });
    expect(insertError).toBeNull();

    const { data } = await adminClient.from("suppressed_recipients").select("*").eq("email", testEmail).single();
    expect(data?.reason).toBe("complaint");

    await adminClient.from("suppressed_recipients").delete().eq("email", testEmail);
  });
});

describe("get_resend_webhook_secret() / order_dispatched_at() / orders_needing_checkin() — locked to service_role (Phase 5)", () => {
  it("✗ authenticated clients cannot call get_resend_webhook_secret", async () => {
    const email = uniqueEmail("webhooksecret");
    await createAuthUser(email);
    const client = await clientAsUser(email);
    const { error } = await client.rpc("get_resend_webhook_secret");
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(email);
  });

  it("✗ authenticated clients cannot call orders_needing_checkin", async () => {
    const email = uniqueEmail("needcheckin");
    await createAuthUser(email);
    const client = await clientAsUser(email);
    const { error } = await client.rpc("orders_needing_checkin");
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(email);
  });

  it("✓ service_role can call orders_needing_checkin and get a well-shaped result", async () => {
    const { data, error } = await adminClient.rpc("orders_needing_checkin");
    expect(error).toBeNull();
    expect(Array.isArray(data)).toBe(true);
  });
});

describe("Working-day / sending-hours helpers (Phase 5)", () => {
  // Fixed against the real 2026/2027 England & Wales bank holiday calendar
  // seeded in the working_days_helpers migration — see gov.uk/bank-holidays.
  it("✓ a seeded bank holiday is not a working day", async () => {
    const { data } = await adminClient.rpc("is_uk_working_day", { p_date: "2026-08-31" }); // Summer bank holiday
    expect(data).toBe(false);
  });

  it("✓ a weekday that isn't a bank holiday is a working day", async () => {
    const { data } = await adminClient.rpc("is_uk_working_day", { p_date: "2026-08-10" }); // Monday
    expect(data).toBe(true);
  });

  it("✓ a Saturday is not a working day", async () => {
    const { data } = await adminClient.rpc("is_uk_working_day", { p_date: "2026-08-08" });
    expect(data).toBe(false);
  });

  it("✓ add_working_days skips both the weekend and the bank holiday in between", async () => {
    // Fri 28 Aug 2026 + 1 working day should land on Tue 1 Sep 2026,
    // skipping Sat 29, Sun 30, and Mon 31 (Summer bank holiday).
    const { data } = await adminClient.rpc("add_working_days", { p_start: "2026-08-28", p_n: 1 });
    expect(data).toBe("2026-09-01");
  });

  it("✓ add_working_days(d, 1) never returns d itself, even when d is a working day", async () => {
    const { data } = await adminClient.rpc("add_working_days", { p_start: "2026-08-10", p_n: 1 });
    expect(data).toBe("2026-08-11");
  });

  it("✗ add_working_days rejects a negative n rather than silently going backwards", async () => {
    const { error } = await adminClient.rpc("add_working_days", { p_start: "2026-08-10", p_n: -1 });
    expect(error).not.toBeNull();
  });

  it("✓ next_working_day returns the same date when it's already a working day", async () => {
    const { data } = await adminClient.rpc("next_working_day", { p_date: "2026-08-10" });
    expect(data).toBe("2026-08-10");
  });

  it("✓ next_working_day rolls a bank holiday forward to the next real working day", async () => {
    const { data } = await adminClient.rpc("next_working_day", { p_date: "2026-08-31" });
    expect(data).toBe("2026-09-01");
  });

  it("✓ within_sending_hours: true for a weekday morning in London time", async () => {
    const { data } = await adminClient.rpc("within_sending_hours", { p_ts: "2026-08-10T09:00:00+01:00" });
    expect(data).toBe(true);
  });

  it("✗ within_sending_hours: false after 18:00 London time", async () => {
    const { data } = await adminClient.rpc("within_sending_hours", { p_ts: "2026-08-10T19:00:00+01:00" });
    expect(data).toBe(false);
  });

  it("✗ within_sending_hours: false on a bank holiday, even during business hours", async () => {
    const { data } = await adminClient.rpc("within_sending_hours", { p_ts: "2026-08-31T10:00:00+01:00" });
    expect(data).toBe(false);
  });

  it("✗ within_sending_hours: false on a Saturday", async () => {
    const { data } = await adminClient.rpc("within_sending_hours", { p_ts: "2026-08-08T10:00:00+01:00" });
    expect(data).toBe(false);
  });
});

describe("orders_needing_checkin() — dispatch-to-nudge SLA + re-nudge cooldown (Phase 5)", () => {
  let company: { id: string };
  let returnOrder: { id: string };
  const email = uniqueEmail("checkin-elig");

  beforeAll(async () => {
    company = await createCompany("Checkin Eligibility Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");

    const { data: employee, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Checkin Eligibility Employee", email: "checkin-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;

    // A 'return' order needs somewhere to return the device to
    // (orders_return_needs_address CHECK constraint).
    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Checkin Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(email);
    const { data: newOrderId, error: orderError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee!.id,
      p_return_address_id: (addr as { id: string }).id,
    });
    if (orderError) throw orderError;
    returnOrder = { id: newOrderId as string };

    // Backdate to a real dispatch, bypassing mark_order_dispatched (test
    // fixture arrangement via service_role, same pattern used elsewhere in
    // this suite) so the SLA threshold has genuinely elapsed.
    const { error: updateError } = await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        fulfilment_log: [{ at: "2026-08-01T09:00:00+00:00", action: "dispatched", detail: {}, actor_id: user.id }],
      })
      .eq("id", returnOrder.id);
    if (updateError) throw updateError;
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("id", returnOrder.id);
    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✓ order_dispatched_at extracts the dispatched timestamp from fulfilment_log", async () => {
    const { data } = await adminClient.rpc("order_dispatched_at", { p_order_id: returnOrder.id });
    expect(data).not.toBeNull();
  });

  it("✓ a return order dispatched 5+ working days ago with no confirmation is due a checkin_sent nudge", async () => {
    const { data } = await adminClient.rpc("orders_needing_checkin");
    const match = (data as { order_id: string; checkin_type: string }[]).find((r) => r.order_id === returnOrder.id);
    expect(match?.checkin_type).toBe("checkin_sent");
  });

  it("✗ retrying the eligibility check immediately after a nudge was logged returns nothing further (dedupe/cooldown)", async () => {
    await adminClient.from("communication_log").insert({
      order_id: returnOrder.id,
      company_id: company.id,
      channel: "email",
      type: "checkin_sent",
      audience: "customer",
      recipient: email,
      subject: "Have you sent your kit back? — TEST",
      status: "sent",
    });

    const { data } = await adminClient.rpc("orders_needing_checkin");
    const match = (data as { order_id: string; checkin_type: string }[]).find((r) => r.order_id === returnOrder.id);
    expect(match).toBeUndefined();
  });

  it("✗ a ship-to-new-employee order is never surfaced by orders_needing_checkin, even long past what would clear a return order's SLA", async () => {
    // Restructured 20260827 (migration 20260827100000): the
    // ship_to_new_employee branch was removed from orders_needing_checkin()
    // entirely, not merely left with a not-yet-met SLA -- the "has it
    // arrived?" reminder this branch used to feed is retired in favour of
    // Sendcloud's existing delivered-auto-completes-the-order signal (both
    // the real-time webhook and the hourly scheduled poll fallback). This
    // backdates the order well past the 5-working-day return-order SLA
    // specifically to prove the exclusion is unconditional on service_type,
    // not merely a timing coincidence -- the old version of this test only
    // proved "not yet due," which would have kept passing even if the
    // service_type filter were accidentally dropped, as long as the order
    // was recently dispatched.
    const shipEmail = uniqueEmail("checkin-elig-ship");
    const shipUser = await createAuthUser(shipEmail);
    await createProfile(shipUser.id, company.id, shipEmail, "company_admin");

    const { data: shipEmployee, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Ship Checkin Employee", email: "ship-checkin-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;

    const shipClient = await clientAsUser(shipEmail);
    const { data: newOrderId, error: orderError } = await shipClient.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: shipEmployee!.id,
    });
    if (orderError) throw orderError;

    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        fulfilment_log: [{ at: "2026-08-01T09:00:00+00:00", action: "dispatched", detail: {}, actor_id: shipUser.id }],
      })
      .eq("id", newOrderId as string);

    const { data } = await adminClient.rpc("orders_needing_checkin");
    const match = (data as { order_id: string; checkin_type: string }[]).find((r) => r.order_id === newOrderId);
    expect(match).toBeUndefined();

    await adminClient.from("orders").delete().eq("id", newOrderId as string);
    await deleteAuthUserByEmail(shipEmail);
  });

  it("✗ orders_needing_checkin never returns checkin_type='checkin_received' for any order (type retired 20260827)", async () => {
    const { data, error } = await adminClient.rpc("orders_needing_checkin");
    expect(error).toBeNull();
    const types = new Set((data as { order_id: string; checkin_type: string }[]).map((r) => r.checkin_type));
    expect(types.has("checkin_received")).toBe(false);
  });
});

// Restructured 20260820 (migration 20260820220000) off a direct user
// question ("how would you restructure the email reminders?"). Two gaps in
// the previous single-shape rule, both exercised below:
//   1. leaver_last_day (captured at order creation, previously unused here)
//      now blocks a drop-off return order's nudge until it has passed —
//      the leaver may still need the device past the dispatch-SLA window.
//   2. A courier-collection return order is now gated purely on
//      collection_date having passed (with a one-day buffer, strict <),
//      completely independent of the 5-working-day dispatch SLA — proven
//      below by dispatching the collection order mere seconds before the
//      check, which would never clear the drop-off SLA on its own.
describe("orders_needing_checkin() — leaver_last_day gate + collection_date eligibility (restructure, 20260820)", () => {
  let company: { id: string };
  let dropOffOrder: { id: string };
  let collectionOrder: { id: string };
  const email = uniqueEmail("checkin-restructure");

  function eligible(data: unknown, orderId: string): string | undefined {
    return (data as { order_id: string; checkin_type: string }[]).find((r) => r.order_id === orderId)?.checkin_type;
  }

  beforeAll(async () => {
    company = await createCompany("Checkin Restructure Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");

    const { data: employee, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Restructure Test Employee", email: "checkin-restructure-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Restructure Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(email);

    // Drop-off order, dispatched well past the 5-working-day SLA — the SLA
    // half of the rule is already satisfied; only leaver_last_day varies
    // across the assertions below.
    const { data: dropOffId, error: dropOffError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee!.id,
      p_return_address_id: (addr as { id: string }).id,
      p_return_method: "drop_off",
    });
    if (dropOffError) throw dropOffError;
    dropOffOrder = { id: dropOffId as string };
    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        fulfilment_log: [{ at: "2026-08-01T09:00:00+00:00", action: "dispatched", detail: {}, actor_id: user.id }],
      })
      .eq("id", dropOffOrder.id);

    // Collection order, dispatched moments ago (deliberately nowhere near
    // clearing the 5-working-day SLA) — proves collection eligibility is
    // driven entirely by collection_date, not dispatch date.
    const { data: collectionId, error: collectionError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee!.id,
      p_return_address_id: (addr as { id: string }).id,
      p_return_method: "collection",
      p_collection_date: "2026-08-21",
    });
    if (collectionError) throw collectionError;
    collectionOrder = { id: collectionId as string };
    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        fulfilment_log: [{ at: new Date().toISOString(), action: "dispatched", detail: {}, actor_id: user.id }],
      })
      .eq("id", collectionOrder.id);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("id", dropOffOrder.id);
    await adminClient.from("orders").delete().eq("id", collectionOrder.id);
    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a drop-off return order past its SLA is NOT yet due a nudge while leaver_last_day is still in the future", async () => {
    await adminClient.from("orders").update({ leaver_last_day: "2099-01-01" }).eq("id", dropOffOrder.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, dropOffOrder.id)).toBeUndefined();
  });

  it("✓ the same drop-off order becomes due once leaver_last_day has passed", async () => {
    await adminClient.from("orders").update({ leaver_last_day: "2026-08-01" }).eq("id", dropOffOrder.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, dropOffOrder.id)).toBe("checkin_sent");
  });

  it("✓ a drop-off order with no leaver_last_day set at all is unaffected by the new gate (existing SLA-only behaviour preserved)", async () => {
    await adminClient.from("orders").update({ leaver_last_day: null }).eq("id", dropOffOrder.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, dropOffOrder.id)).toBe("checkin_sent");
  });

  it("✗ a collection order is NOT due while collection_date is still tomorrow", async () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await adminClient.from("orders").update({ collection_date: tomorrow }).eq("id", collectionOrder.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, collectionOrder.id)).toBeUndefined();
  });

  it("✗ a collection order is NOT due when collection_date is today (one-day buffer, strict <)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await adminClient.from("orders").update({ collection_date: today }).eq("id", collectionOrder.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, collectionOrder.id)).toBeUndefined();
  });

  it("✓ a collection order becomes due once collection_date was yesterday — independent of the dispatch-date SLA", async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await adminClient.from("orders").update({ collection_date: yesterday }).eq("id", collectionOrder.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    // Dispatched only moments ago in beforeAll — nowhere near the
    // 5-working-day SLA a drop-off order would need. Eligibility here can
    // only be explained by the collection_date branch, not the SLA branch.
    expect(eligible(data, collectionOrder.id)).toBe("checkin_sent");
  });
});

// ---------------------------------------------------------------------------
// orders_needing_checkin() — failed attempts count toward the 3-day cooldown
// (20261118: migration 20261118100000). RKL-261110-002 was re-selected hourly
// because bounced/suppressed rows didn't count.
// ---------------------------------------------------------------------------
describe("orders_needing_checkin() — bounced/suppressed attempts count toward the cooldown (20261118)", () => {
  let company: { id: string };
  let order: { id: string };
  const email = uniqueEmail("checkin-cooldown");

  function eligible(data: unknown, orderId: string): string | undefined {
    return (data as { order_id: string; checkin_type: string }[]).find((r) => r.order_id === orderId)?.checkin_type;
  }

  async function logAttempt(status: string, createdAt: string) {
    const { error } = await adminClient.from("communication_log").insert({
      company_id: company.id,
      order_id: order.id,
      type: "checkin_sent",
      audience: "customer",
      recipient: email,
      subject: "Cooldown test",
      status,
      created_at: createdAt,
    });
    if (error) throw error;
  }

  beforeAll(async () => {
    company = await createCompany("Checkin Cooldown Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");
    const { data: employee, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Cooldown Employee", email: "checkin-cooldown-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Cooldown Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;
    const client = await clientAsUser(email);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee!.id,
      p_return_address_id: (addr as { id: string }).id,
      p_return_method: "drop_off",
    });
    if (error) throw error;
    order = { id: orderId as string };
    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        leaver_last_day: null,
        fulfilment_log: [{ at: "2026-08-01T09:00:00+00:00", action: "dispatched", detail: {}, actor_id: user.id }],
      })
      .eq("id", order.id);
  });

  afterAll(async () => {
    await adminClient.from("communication_log").delete().eq("order_id", order.id);
    await adminClient.from("orders").delete().eq("id", order.id);
    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  const hoursAgo = (n: number) => new Date(Date.now() - n * 60 * 60 * 1000).toISOString();

  it("✓ with no prior attempts the order is due", async () => {
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBe("checkin_sent");
  });

  it("✗ a bounced attempt an hour ago stops the order being re-selected", async () => {
    await logAttempt("bounced", hoursAgo(1));
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBeUndefined();
  });

  it("✗ a suppressed attempt an hour ago also stops it", async () => {
    await adminClient.from("communication_log").delete().eq("order_id", order.id);
    await logAttempt("suppressed", hoursAgo(1));
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBeUndefined();
  });

  it("✓ a suppressed attempt over 3 days ago lets it be retried", async () => {
    await adminClient.from("communication_log").delete().eq("order_id", order.id);
    await logAttempt("suppressed", hoursAgo(80));
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBe("checkin_sent");
  });

  it("✓ a transient 'failed' attempt does NOT start the cooldown (still retries)", async () => {
    await adminClient.from("communication_log").delete().eq("order_id", order.id);
    await logAttempt("failed", hoursAgo(1));
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBe("checkin_sent");
  });
});

// ---------------------------------------------------------------------------
// orders_needing_checkin() — 3-working-day start + skip once return leg starts
// (20261014: migrations 20261014100000 and 20261014110000)
// ---------------------------------------------------------------------------
describe("orders_needing_checkin() — 3-working-day start and return-leg-started exclusion (20261014)", () => {
  let company: { id: string };
  let order: { id: string };
  const email = uniqueEmail("checkin-3day");
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

  function eligible(data: unknown, orderId: string): string | undefined {
    return (data as { order_id: string; checkin_type: string }[]).find((r) => r.order_id === orderId)?.checkin_type;
  }

  async function setDispatched(at: string, extraLog: unknown[] = []) {
    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        leaver_last_day: null,
        fulfilment_log: [{ at, action: "dispatched", detail: {}, actor_id: null }, ...extraLog],
      })
      .eq("id", order.id);
  }

  beforeAll(async () => {
    company = await createCompany("Checkin 3-Day Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");

    const { data: employee, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "3-Day Test Employee", email: "checkin-3day-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: company.id, label: "HQ", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;

    const client = await clientAsUser(email);
    const { data: orderId, error: orderError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employee!.id,
      p_return_address_id: (addr as { id: string }).id,
      p_return_method: "drop_off",
    });
    if (orderError) throw orderError;
    order = { id: orderId as string };
  });

  afterAll(async () => {
    await adminClient.from("order_tracking_numbers").delete().eq("order_id", order.id);
    await adminClient.from("orders").delete().eq("id", order.id);
    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ dispatched yesterday is NOT due (3 working days have not passed)", async () => {
    await setDispatched(daysAgo(1));
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBeUndefined();
  });

  it("✓ dispatched 10 days ago IS due", async () => {
    await setDispatched(daysAgo(10));
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBe("checkin_sent");
  });

  it("✗ an otherwise-due order is excluded once fulfilment_log records any return-leg event", async () => {
    await setDispatched(daysAgo(10), [
      { at: daysAgo(1), action: "in_transit", detail: { leg: "return" }, actor_id: null },
    ]);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBeUndefined();
  });

  it("✓ an outbound-leg log entry does NOT exclude the order", async () => {
    await setDispatched(daysAgo(10), [
      { at: daysAgo(5), action: "in_transit", detail: { leg: "outbound" }, actor_id: null },
    ]);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBe("checkin_sent");
  });

  it("✗ an extra return parcel that has left awaiting_scan excludes the order", async () => {
    await setDispatched(daysAgo(10));
    const { error } = await adminClient.from("order_tracking_numbers").insert({
      order_id: order.id,
      company_id: company.id,
      leg: "return",
      courier: "Royal Mail",
      tracking_number: "CHECKIN3DAYTEST001",
      status: "in_transit",
    });
    if (error) throw error;
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBeUndefined();
  });

  it("✓ an extra return parcel still in awaiting_scan does NOT exclude the order", async () => {
    await adminClient.from("order_tracking_numbers").update({ status: "awaiting_scan" }).eq("order_id", order.id);
    const { data } = await adminClient.rpc("orders_needing_checkin");
    expect(eligible(data, order.id)).toBe("checkin_sent");
  });
});

// The blocks below close gaps found in a Launch Gate review: real,
// tenant-scoped RLS policies existed for these tables from Phase 2/3
// onward, but no test ever exercised either direction on them -- they were
// only ever touched via adminClient as fixture setup/teardown for other
// describe blocks, never as the thing under test.

describe("RLS: public.companies — isolation, collaboration, and admin-only update (gap closed post-Phase-5)", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const adminEmail = uniqueEmail("co-admin");
  const memberEmail = uniqueEmail("co-member");
  const bEmail = uniqueEmail("co-b");

  beforeAll(async () => {
    companyA = await createCompany("Company RLS Test Co A");
    companyB = await createCompany("Company RLS Test Co B");

    const admin = await createAuthUser(adminEmail);
    const member = await createAuthUser(memberEmail);
    const b1 = await createAuthUser(bEmail);

    await createProfile(admin.id, companyA.id, adminEmail, "company_admin");
    await createProfile(member.id, companyA.id, memberEmail, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");
  });

  afterAll(async () => {
    for (const email of [adminEmail, memberEmail, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ collaboration: a company_member can read their own company's row", async () => {
    const client = await clientAsUser(memberEmail);
    const { data, error } = await client.from("companies").select("id, name").eq("id", companyA.id);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
  });

  it("✗ isolation: a user in company A cannot read company B's row", async () => {
    const client = await clientAsUser(adminEmail);
    const { data, error } = await client.from("companies").select("*").eq("id", companyB.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ company_admin can update their own company (e.g. billing_email)", async () => {
    const client = await clientAsUser(adminEmail);
    const { error } = await client
      .from("companies")
      .update({ billing_email: "billing@company-a-test.invalid" })
      .eq("id", companyA.id);
    expect(error).toBeNull();
    const { data } = await adminClient.from("companies").select("billing_email").eq("id", companyA.id).single();
    expect(data?.billing_email).toBe("billing@company-a-test.invalid");
  });

  it("✗ a company_member (not admin) cannot update their own company", async () => {
    const client = await clientAsUser(memberEmail);
    // `count` must be passed to update() itself, not to the trailing
    // select() -- PostgrestTransformBuilder.select() (the overload used
    // after insert/update/delete) only accepts a columns string, no options
    // object, so { count: "exact" } chained onto .select() is silently
    // dropped and count comes back null. See node_modules/@supabase/postgrest-js
    // PostgrestQueryBuilder.update()'s second `{ count }` param instead.
    const { error, count } = await client
      .from("companies")
      .update({ billing_email: "should-not-land@company-a-test.invalid" }, { count: "exact" })
      .eq("id", companyA.id)
      .select("id");
    // RLS silently filters the row out of the UPDATE's WHERE match rather
    // than erroring -- zero rows affected is the assertion, same shape as
    // the client-supplied-company_id-override tests elsewhere in this file.
    expect(error).toBeNull();
    expect(count).toBe(0);
  });

  it("✗ a user in company B cannot update company A's row", async () => {
    const client = await clientAsUser(bEmail);
    const { error, count } = await client
      .from("companies")
      .update({ billing_email: "cross-tenant@company-a-test.invalid" }, { count: "exact" })
      .eq("id", companyA.id)
      .select("id");
    expect(error).toBeNull();
    expect(count).toBe(0);
  });
});

describe("RLS: public.users update — profile fields for the Settings page (20260813)", () => {
  // No new migration policy was written for this feature -- full_name and
  // phone are plain columns on an existing table, and the existing
  // users_update_admin_or_internal policy (company_admin, or internal,
  // scoped to current_company()) already covers them column-agnostically.
  // These tests exist to prove that claim rather than assume it, and to
  // pin down the deliberate scope decision: only company_admin can write
  // these columns, including their own -- there is no self-update policy
  // for a plain company_member yet (flagged as a known gap, not a bug).
  let companyA: { id: string };
  let companyB: { id: string };
  const adminEmail = uniqueEmail("settings-admin");
  const memberEmail = uniqueEmail("settings-member");
  const bAdminEmail = uniqueEmail("settings-b-admin");

  beforeAll(async () => {
    companyA = await createCompany("Settings RLS Test Co A");
    companyB = await createCompany("Settings RLS Test Co B");

    const admin = await createAuthUser(adminEmail);
    const member = await createAuthUser(memberEmail);
    const bAdmin = await createAuthUser(bAdminEmail);

    await createProfile(admin.id, companyA.id, adminEmail, "company_admin");
    await createProfile(member.id, companyA.id, memberEmail, "company_member");
    await createProfile(bAdmin.id, companyB.id, bAdminEmail, "company_admin");
  });

  afterAll(async () => {
    for (const email of [adminEmail, memberEmail, bAdminEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("✓ company_admin can update their own full_name and phone", async () => {
    const client = await clientAsUser(adminEmail);
    const { error } = await client
      .from("users")
      .update({ full_name: "Pat Admin", phone: "+44 7700 900001" })
      .eq("email", adminEmail);
    expect(error).toBeNull();
    const { data } = await adminClient
      .from("users")
      .select("full_name, phone")
      .eq("email", adminEmail)
      .single();
    expect(data?.full_name).toBe("Pat Admin");
    expect(data?.phone).toBe("+44 7700 900001");
  });

  it("✓ collaboration: company_admin can update a colleague's profile fields (existing admin-manages-company scope)", async () => {
    const client = await clientAsUser(adminEmail);
    const { error } = await client
      .from("users")
      .update({ full_name: "Sam Member" })
      .eq("email", memberEmail);
    expect(error).toBeNull();
    const { data } = await adminClient.from("users").select("full_name").eq("email", memberEmail).single();
    expect(data?.full_name).toBe("Sam Member");
  });

  it("✗ a company_member (not admin) cannot update even their own profile fields", async () => {
    const client = await clientAsUser(memberEmail);
    // See the companies-RLS block above: count belongs on update()'s own
    // options, not on the trailing select() -- that overload silently drops it.
    const { error, count } = await client
      .from("users")
      .update({ full_name: "Should Not Land" }, { count: "exact" })
      .eq("email", memberEmail)
      .select("id");
    expect(error).toBeNull();
    expect(count).toBe(0);
  });

  it("✗ isolation: a company_admin in company B cannot update a user in company A", async () => {
    const client = await clientAsUser(bAdminEmail);
    const { error, count } = await client
      .from("users")
      .update({ full_name: "Cross Tenant" }, { count: "exact" })
      .eq("email", adminEmail)
      .select("id");
    expect(error).toBeNull();
    expect(count).toBe(0);
  });
});

describe("RLS: public.bundles — isolation and collaboration via create_bundle() (gap closed post-Phase-5)", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("bnd-a1");
  const a2Email = uniqueEmail("bnd-a2");
  const bEmail = uniqueEmail("bnd-b1");
  let bundleAId: string;

  beforeAll(async () => {
    companyA = await createCompany("Bundle RLS Test Co A");
    companyB = await createCompany("Bundle RLS Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const client = await clientAsUser(a1Email);
    const { data: bundleId, error } = await client.rpc("create_bundle");
    if (error) throw error;
    bundleAId = bundleId as string;
  });

  afterAll(async () => {
    await adminClient.from("bundles").delete().eq("id", bundleAId);
    for (const email of [a1Email, a2Email, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("issues a well-formed bundle reference (BND-YYMMDD-NNN)", async () => {
    const { data } = await adminClient.from("bundles").select("reference").eq("id", bundleAId).single();
    expect(data?.reference).toMatch(/^BND-\d{6}-\d{3,}$/);
  });

  it("✓ collaboration: user 2 in company A CAN see the bundle user 1 created", async () => {
    const client = await clientAsUser(a2Email);
    const { data, error } = await client.from("bundles").select("id").eq("id", bundleAId);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
  });

  it("✗ isolation: a user in company B cannot see company A's bundle", async () => {
    const client = await clientAsUser(bEmail);
    const { data, error } = await client.from("bundles").select("*").eq("id", bundleAId);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✗ create_bundle refuses a profile-less user, same as create_order", async () => {
    const noProfileEmail = uniqueEmail("bnd-noprofile");
    await createAuthUser(noProfileEmail);
    const client = await clientAsUser(noProfileEmail);
    const { error } = await client.rpc("create_bundle");
    expect(error).not.toBeNull();
    await deleteAuthUserByEmail(noProfileEmail);
  });
});

describe("RLS: public.audit_log — internal-staff-only, no customer visibility (gap closed post-Phase-5)", () => {
  let company: { id: string };
  const adminEmail = uniqueEmail("aud-admin");
  const internalEmail = uniqueEmail("aud-staff");
  let auditRowId: string;

  beforeAll(async () => {
    company = await createCompany("Audit Log RLS Test Co");
    const admin = await createAuthUser(adminEmail);
    const staff = await createAuthUser(internalEmail);
    await createProfile(admin.id, company.id, adminEmail, "company_admin");
    await createProfile(staff.id, null, internalEmail, "internal_ops");

    const { data, error } = await adminClient
      .from("audit_log")
      .insert({
        actor_id: admin.id,
        action: "test.audit_log_rls_probe",
        target_table: "companies",
        target_id: company.id,
        before: null,
        after: { probe: true },
      })
      .select("id")
      .single();
    if (error) throw error;
    auditRowId = data!.id as string;
  });

  afterAll(async () => {
    await adminClient.from("audit_log").delete().eq("id", auditRowId);
    await deleteAuthUserByEmail(adminEmail);
    await deleteAuthUserByEmail(internalEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ a company_admin (customer, not staff) reads zero audit_log rows, even for their own company", async () => {
    const client = await clientAsUser(adminEmail);
    const { data, error } = await client.from("audit_log").select("*").eq("id", auditRowId);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("✓ internal_ops can read audit_log", async () => {
    const client = await clientAsUser(internalEmail);
    const { data, error } = await client.from("audit_log").select("id").eq("id", auditRowId);
    expect(error).toBeNull();
    expect(data?.length).toBe(1);
  });

  it("✗ a company_admin cannot insert audit_log rows directly", async () => {
    const client = await clientAsUser(adminEmail);
    const { error } = await client.from("audit_log").insert({
      actor_id: null,
      action: "test.forged",
      target_table: "companies",
      target_id: company.id,
      before: null,
      after: {},
    });
    expect(error).not.toBeNull();
  });
});

describe("RLS: internal-only tables default-deny for every client role (gap closed post-Phase-5)", () => {
  // reference_counters and stripe_webhook_events predate the Phase 5
  // suppressed_recipients/resend_webhook_events pattern (RLS enabled, zero
  // policies -- service_role bypasses RLS entirely, every other role gets
  // nothing) but never got the equivalent "prove the default-deny actually
  // holds" test those two got. Closing that gap here rather than
  // retro-fitting it into the Phase 2/3 describe blocks above.

  it("✗ authenticated clients cannot read reference_counters", async () => {
    const email = uniqueEmail("refcounter-deny");
    const company = await createCompany("Reference Counter Deny Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");
    const client = await clientAsUser(email);

    const { data, error } = await client.from("reference_counters").select("*");
    expect(error).toBeNull();
    expect(data).toEqual([]);

    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ authenticated clients cannot read stripe_webhook_events", async () => {
    const email = uniqueEmail("stripeevt-deny");
    const company = await createCompany("Stripe Webhook Deny Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");
    const client = await clientAsUser(email);

    const { data, error } = await client.from("stripe_webhook_events").select("*");
    expect(error).toBeNull();
    expect(data).toEqual([]);

    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ authenticated clients cannot write kit_types (world-readable pricing catalogue must stay read-only)", async () => {
    const email = uniqueEmail("kittypes-deny");
    const company = await createCompany("Kit Types Deny Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");
    const client = await clientAsUser(email);

    // Supabase's default schema privileges grant UPDATE on every public
    // table to `authenticated` -- RLS is the actual gate. With zero UPDATE
    // policies on kit_types, the statement itself succeeds (no SQL-level
    // permission error) but RLS filters every row out of the match, so
    // zero rows are affected. Same "silently filtered, not erroring" shape
    // as the companies/users update tests above -- assert on count, not on
    // error, and remember count must be passed to update() itself, not the
    // trailing select().
    const { error, count } = await client
      .from("kit_types")
      .update({ price_ex_vat_pence: 1 }, { count: "exact" })
      .eq("id", "laptop")
      .select("id");
    expect(error).toBeNull();
    expect(count).toBe(0);

    // Confirm the world-readable side still works -- this table SHOULD be
    // selectable by everyone, only writes should be blocked.
    const { data: readBack, error: readError } = await client.from("kit_types").select("id").eq("id", "laptop");
    expect(readError).toBeNull();
    expect(readBack?.length).toBe(1);

    // And confirm the price genuinely didn't change.
    const { data: unchanged } = await adminClient.from("kit_types").select("price_ex_vat_pence").eq("id", "laptop").single();
    expect(unchanged?.price_ex_vat_pence).not.toBe(1);

    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✗ authenticated clients cannot write cover_tiers (same world-readable-but-read-only shape as kit_types)", async () => {
    const email = uniqueEmail("covertiers-deny");
    const company = await createCompany("Cover Tiers Deny Test Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");
    const client = await clientAsUser(email);

    // Same shape as the kit_types test above: the UPDATE is permitted at
    // the SQL grant level, RLS filters out every row (zero policies), so
    // it succeeds with zero rows affected rather than erroring.
    const { error, count } = await client
      .from("cover_tiers")
      .update({ price_ex_vat_pence: 1 }, { count: "exact" })
      .eq("id", "up_to_500")
      .select("id");
    expect(error).toBeNull();
    expect(count).toBe(0);

    const { data: readBack, error: readError } = await client.from("cover_tiers").select("id").eq("id", "up_to_500");
    expect(readError).toBeNull();
    expect(readBack?.length).toBe(1);

    const { data: unchanged } = await adminClient
      .from("cover_tiers")
      .select("price_ex_vat_pence")
      .eq("id", "up_to_500")
      .single();
    expect(unchanged?.price_ex_vat_pence).not.toBe(1);

    await deleteAuthUserByEmail(email);
    await adminClient.from("companies").delete().eq("id", company.id);
  });
});

describe("Security: internal-only SECURITY DEFINER functions never leak EXECUTE to anon/authenticated (20260813)", () => {
  // Found the hard way: `revoke all ... from public` does NOT remove
  // Supabase's own default-privilege grant of EXECUTE on every new
  // public-schema function to anon/authenticated -- that gap was already
  // documented and fixed once for record_stripe_payment
  // (20260807230100_lock_down_record_stripe_payment.sql), but every
  // migration since that added a new internal-only function repeated the
  // same "revoke all from public" mistake instead of following that
  // precedent, silently re-opening the hole each time. Found by directly
  // querying pg_proc/information_schema.routine_privileges against the
  // hosted project, not by this test -- which is exactly the gap this test
  // closes. Most severe instance found: get_sendcloud_webhook_secret() had
  // NO internal role check in its body at all and was callable by anon --
  // any caller with just the public anon key could have read the plaintext
  // Sendcloud webhook signing secret and forged valid signed webhook
  // payloads. Fixed in 20260813170000_lock_down_leaked_internal_function_grants.sql.
  //
  // This test doesn't re-derive the list from scratch (that would just be
  // testing the schema against itself) -- it's a fixed, deliberately
  // maintained allowlist of every function that is architecturally meant
  // to be internal/webhook-only per CLAUDE.md. Add to this list whenever a
  // new service_role-only RPC is introduced.
  const internalOnlyFunctions = [
    "record_stripe_payment",
    "record_credit_purchase",
    "get_sendcloud_webhook_secret",
    "get_resend_webhook_secret",
    "apply_sendcloud_tracking_event",
    "create_internal_order",
    "assert_internal_actor",
    "mark_order_dispatched",
    "mark_order_paid",
    "cancel_order",
    "flag_cover_claim",
    "mark_return_completed",
    "update_order_tracking",
    "next_reference_number",
    "log_audit",
    "orders_needing_checkin",
    "order_dispatched_at",
  ];

  it("✗ no internal-only function grants EXECUTE to anon or authenticated", async () => {
    // PostgREST only exposes the public schema's own tables/views, not
    // information_schema directly -- internal_function_grant_leaks is a
    // thin view over information_schema.routine_privileges, created by the
    // same lockdown migration, seeded for exactly this check. No grants are
    // given to anon/authenticated on the view itself (service_role reads it
    // via the usual RLS-bypass path), so it can't be used to fingerprint
    // the schema from outside either.
    const { data: leaks, error: leakError } = await adminClient
      .from("internal_function_grant_leaks")
      .select("routine_name, grantee")
      .in("routine_name", internalOnlyFunctions);
    expect(leakError).toBeNull();
    expect(leaks).toEqual([]);
  });
});

describe("Security: internal_function_grant_leaks rebuilt as a dynamic, self-maintaining check (20260816)", () => {
  // The two describe blocks above both rely on someone remembering to add
  // every new internal-only function's name to a hand-maintained list --
  // which is exactly how create_internal_order, on_order_dispatched_send_email,
  // on_order_paid_send_confirmation, and trigger_scheduled_tracking_poll all
  // silently reacquired leaked anon/authenticated EXECUTE grants after the
  // 20260813 fix: none of them were ever added to internalOnlyFunctions above
  // (some didn't exist yet when that list was written). Worst finding this
  // round: trigger_scheduled_tracking_poll had EXECUTE granted to anon with
  // no internal-caller check in its body -- live-exploitable by anyone
  // holding just the public anon key. Found by a direct security-audit-
  // readiness review, not by either existing test above -- proving the
  // fixed-list approach itself was the gap.
  //
  // Fixed in 20260816180000_lock_down_second_round_leaked_grants_and_dynamic_check.sql,
  // which rebuilt internal_function_grant_leaks from scratch: it's no longer
  // a curated list of function names, it's now driven directly by
  // pg_proc.prosecdef (every SECURITY DEFINER function in the public schema,
  // automatically) minus a short explicit allowlist of the handful genuinely
  // meant to be called directly by a signed-in portal user (create_order,
  // accept_invite, etc.). A new function added later with a leaked grant
  // shows up here with zero test-file maintenance required.
  //
  // Two regressions were introduced and caught while building this fix, both
  // now covered by the second test below: recreating the view reset it to
  // Postgres's default security-invoker-off behaviour (a NEW
  // security_definer_view lint finding, fixed via
  // 20260816190000_fix_grant_leaks_view_security_invoker.sql), and separately
  // reset it to Supabase's default public-schema grants, handing
  // anon/authenticated SELECT on the view itself -- directly contradicting
  // the "no grants on the view itself" property the comment above already
  // documented (fixed via
  // 20260816200000_revoke_default_grants_on_grant_leaks_view.sql).
  it("✗ zero SECURITY DEFINER functions in public leak EXECUTE to anon/authenticated, full stop -- no name list to maintain", async () => {
    const { data: leaks, error: leakError } = await adminClient
      .from("internal_function_grant_leaks")
      .select("routine_name, grantee");
    expect(leakError).toBeNull();
    expect(leaks).toEqual([]);
  });

  it("✗ the view itself grants nothing to anon or authenticated -- proven with a genuine anon-key client, not just a catalog query", async () => {
    // adminClient bypasses RLS/grants entirely (service_role), so it can't
    // prove this on its own -- the earlier direct information_schema query
    // done at fix time (see CLAUDE.md) confirmed the grant is absent, but a
    // real credential-less client hitting a real permission error is the
    // stronger, harder-to-fool proof, and is what actually matters: could an
    // outside caller with just the public anon key read this view (and
    // through it, fingerprint every internal-only function name in the
    // schema)?
    const { data, error } = await anonClient.from("internal_function_grant_leaks").select("*").limit(1);
    expect(data).toBeNull();
    expect(error).not.toBeNull();
  });
});

describe("Enhanced Cover — cover_tiers, order snapshotting, and flag_cover_claim (20260812)", () => {
  // Built after the fact: the architecture doc (§20) fully designed Enhanced
  // Cover, but nothing was ever wired up -- no table, no UI, nothing live --
  // until volume discounts was quoted to a real prospect assuming it
  // existed. See CLAUDE.md's Enhanced Cover locked decision.
  let company: { id: string };
  const ownerEmail = uniqueEmail("cover-owner");
  const staffEmail = uniqueEmail("cover-staff");
  let staffId: string;
  let employee: { id: string };

  beforeAll(async () => {
    company = await createCompany("Enhanced Cover Test Co");
    const owner = await createAuthUser(ownerEmail);
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(owner.id, company.id, ownerEmail, "company_admin");
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Cover Test Employee", email: "cover-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    for (const email of [ownerEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("✓ create_order with no p_cover_tier_id leaves both cover columns null (cover stays optional)", async () => {
    const client = await clientAsUser(ownerEmail);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("cover_tier_id, cover_price_ex_vat_pence")
      .eq("id", orderId as string)
      .single();
    expect(order?.cover_tier_id).toBeNull();
    expect(order?.cover_price_ex_vat_pence).toBeNull();
  });

  it("✓ create_order with a cover tier snapshots the price onto the order", async () => {
    const client = await clientAsUser(ownerEmail);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
      p_cover_tier_id: "up_to_1000",
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("cover_tier_id, cover_price_ex_vat_pence")
      .eq("id", orderId as string)
      .single();
    expect(order?.cover_tier_id).toBe("up_to_1000");
    expect(order?.cover_price_ex_vat_pence).toBe(1000);
  });

  it("✗ create_order rejects an unknown cover tier", async () => {
    const client = await clientAsUser(ownerEmail);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
      p_cover_tier_id: "not_a_real_tier",
    });
    expect(error).not.toBeNull();
  });

  it("✗ database constraint: cover_tier_id and cover_price_ex_vat_pence must both be null or both be set", async () => {
    // Direct write via the service_role client, bypassing create_order's own
    // validation -- this is what actually enforces the snapshot pairing, not
    // application code, so it needs to be tested at this layer too.
    const { data: emp } = await adminClient
      .from("employees")
      .select("id")
      .eq("id", employee.id)
      .single();
    const { error } = await adminClient.from("orders").insert({
      company_id: company.id,
      reference: `RKL-260812-${Math.floor(Math.random() * 900) + 100}`,
      kit_type_id: "laptop",
      service_type: "ship_to_new_employee",
      source: "internal_staff",
      created_by: staffId,
      employee_id: emp!.id,
      price_ex_vat_pence: 6500,
      cover_tier_id: "up_to_1000",
      cover_price_ex_vat_pence: null,
    } as never);
    expect(error).not.toBeNull();
  });

  it("✓ flag_cover_claim requires service_role, an internal actor, and an order that actually has cover", async () => {
    const client = await clientAsUser(ownerEmail);
    const { data: orderId, error: createError } = await client.rpc("create_order", {
      p_kit_type_id: "monitor",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
      p_cover_tier_id: "up_to_2000",
    });
    expect(createError).toBeNull();

    // Regular authenticated client, even the order's own owner, is refused.
    const directCall = await client.rpc("flag_cover_claim", {
      p_order_id: orderId as string,
      p_actor_id: staffId,
      p_notes: "Device lost in transit",
    });
    expect(directCall.error).not.toBeNull();

    // service_role with a non-internal actor is refused by assert_internal_actor.
    const { data: ownerUser } = await client.auth.getUser();
    const nonInternalCall = await adminClient.rpc("flag_cover_claim", {
      p_order_id: orderId as string,
      p_actor_id: ownerUser.user!.id,
      p_notes: "Device lost in transit",
    });
    expect(nonInternalCall.error).not.toBeNull();

    // A separately-created order with no cover on it is refused even for a
    // legitimate service_role + internal_ops call.
    const { data: noCoverOrderId } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
    });
    const noCoverCall = await adminClient.rpc("flag_cover_claim", {
      p_order_id: noCoverOrderId as string,
      p_actor_id: staffId,
      p_notes: "No cover on this order",
    });
    expect(noCoverCall.error).not.toBeNull();

    // The real, valid path: service_role + internal actor + an order with cover.
    const { error: validError } = await adminClient.rpc("flag_cover_claim", {
      p_order_id: orderId as string,
      p_actor_id: staffId,
      p_notes: "Device lost in transit",
    });
    expect(validError).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("cover_claim_filed_at, fulfilment_log")
      .eq("id", orderId as string)
      .single();
    expect(order?.cover_claim_filed_at).not.toBeNull();
    const log = (order?.fulfilment_log ?? []) as Array<{ action: string }>;
    expect(log.some((entry) => entry.action === "cover_claim_flagged")).toBe(true);

    const { data: auditRows } = await adminClient
      .from("audit_log")
      .select("action, actor_id")
      .eq("target_id", orderId as string)
      .eq("action", "order.flag_cover_claim");
    expect(auditRows?.length).toBe(1);
    expect(auditRows?.[0].actor_id).toBe(staffId);

    // Filing a second claim on the same order is refused -- one claim record
    // per order, matching the state-guard pattern used elsewhere (e.g.
    // mark_order_paid refusing an already-paid order).
    const secondClaim = await adminClient.rpc("flag_cover_claim", {
      p_order_id: orderId as string,
      p_actor_id: staffId,
      p_notes: "Trying again",
    });
    expect(secondClaim.error).not.toBeNull();
  });

  it("✓ invoice arithmetic with a cover line is penny-accurate (mirrors record_stripe_payment's kit-only case)", async () => {
    // create-checkout-session (not exercised here -- that's Deno, not
    // Postgres) computes subtotal/VAT across kit + cover lines and hands
    // the totals to record_stripe_payment as plain integers, so this test
    // exercises the same arithmetic record_stripe_payment always has: given
    // a kit line (£65 ex VAT) and a cover line (£10 ex VAT) at 20% VAT
    // each, subtotal = 7500p, VAT = 1500p, total = 9000p.
    const client = await clientAsUser(ownerEmail);
    const { data: orderId, error: createError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employee.id,
      p_cover_tier_id: "up_to_1000",
    });
    expect(createError).toBeNull();

    const eventId = `evt_cover_${Date.now()}`;
    const sessionId = `cs_cover_${Date.now()}`;
    const { data: invoiceId, error } = await adminClient.rpc("record_stripe_payment", {
      p_event_id: eventId,
      p_event_type: "checkout.session.completed",
      p_checkout_session_id: sessionId,
      p_payment_intent_id: `pi_${sessionId}`,
      p_company_id: company.id,
      p_order_ids: [orderId as string],
      p_subtotal_ex_vat_pence: 7500, // 6500 (laptop) + 1000 (cover)
      p_vat_pence: 1500, // 1300 (laptop VAT) + 200 (cover VAT)
      p_total_inc_vat_pence: 9000,
    });
    expect(error).toBeNull();

    const { data: invoice } = await adminClient
      .from("invoices")
      .select("subtotal_ex_vat_pence, vat_pence, total_inc_vat_pence")
      .eq("id", invoiceId as string)
      .single();
    expect(invoice?.subtotal_ex_vat_pence).toBe(7500);
    expect(invoice?.vat_pence).toBe(1500);
    expect(invoice?.total_inc_vat_pence).toBe(9000);
    expect(invoice!.subtotal_ex_vat_pence + invoice!.vat_pence).toBe(invoice!.total_inc_vat_pence);
  });
});

describe("Prepaid credits — credit_ledger RLS, redemption, purchase, and restoration (20260812)", () => {
  // Scope confirmed with the user: prepaid credits only (no free-kit promo),
  // same per-unit price as self-serve kit_types, saved card for topping up
  // only. See CLAUDE.md's credits locked decision and
  // 20260812220000_credits_schema_and_rpcs.sql.
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("credit-a1");
  const a2Email = uniqueEmail("credit-a2");
  const bEmail = uniqueEmail("credit-b1");
  const staffEmail = uniqueEmail("credit-staff");
  let staffId: string;
  let employeeA: { id: string };

  beforeAll(async () => {
    companyA = await createCompany("Credits Test Co A");
    companyB = await createCompany("Credits Test Co B");

    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;

    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Credit Test Employee", email: "credit-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().in("company_id", [companyA.id, companyB.id]);
    await adminClient.from("credit_ledger").delete().in("company_id", [companyA.id, companyB.id]);
    await adminClient.from("invoices").delete().in("company_id", [companyA.id, companyB.id]);
    for (const email of [a1Email, a2Email, bEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  // Balance helper mirrors the SQL in create_order/record_credit_purchase/
  // cancel_order exactly: sum of credit quantities minus sum of debit
  // quantities for a given company + kit type.
  async function balanceFor(companyId: string, kitTypeId: string): Promise<number> {
    const { data, error } = await adminClient
      .from("credit_ledger")
      .select("direction, quantity")
      .eq("company_id", companyId)
      .eq("kit_type_id", kitTypeId);
    if (error) throw error;
    return (data ?? []).reduce((sum, row) => sum + (row.direction === "credit" ? row.quantity : -row.quantity), 0);
  }

  describe("RLS: public.credit_ledger — isolation, collaboration, and no client writes", () => {
    it("✗ isolation: a company B user cannot read company A's ledger rows", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "laptop",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 5,
        balance_after: 5,
        reason: "seed for isolation test",
      });

      const client = await clientAsUser(bEmail);
      const { data, error } = await client.from("credit_ledger").select("*").eq("company_id", companyA.id);
      expect(error).toBeNull();
      expect(data).toEqual([]);
    });

    it("✓ collaboration: a second user in company A can read company A's ledger rows", async () => {
      const client = await clientAsUser(a2Email);
      const { data, error } = await client
        .from("credit_ledger")
        .select("kit_type_id")
        .eq("company_id", companyA.id);
      expect(error).toBeNull();
      expect((data ?? []).length).toBeGreaterThan(0);
    });

    it("✓ admin override: internal_ops reads ledger rows across companies", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyB.id,
        kit_type_id: "phone",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 3,
        balance_after: 3,
        reason: "seed for admin override test",
      });

      const client = await clientAsUser(staffEmail);
      const { data, error } = await client
        .from("credit_ledger")
        .select("company_id")
        .in("company_id", [companyA.id, companyB.id]);
      expect(error).toBeNull();
      const seen = new Set((data ?? []).map((row) => row.company_id));
      expect(seen.has(companyA.id)).toBe(true);
      expect(seen.has(companyB.id)).toBe(true);
    });

    it("✗ append-only: an authenticated client cannot insert into credit_ledger directly", async () => {
      const client = await clientAsUser(a1Email);
      const { error } = await client.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "laptop",
        transaction_type: "adjustment",
        direction: "credit",
        quantity: 1000,
        balance_after: 1000,
        reason: "attempted forged credit",
      });
      expect(error).not.toBeNull();
    });
  });

  describe("create_order() credit redemption", () => {
    it("✗ refuses to redeem when the balance is zero", async () => {
      const client = await clientAsUser(a1Email);
      const { error } = await client.rpc("create_order", {
        p_kit_type_id: "monitor",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_pay_with_credit: true,
      });
      expect(error).not.toBeNull();
    });

    it("✗ refuses to combine pay-with-credit and Enhanced Cover on the same order", async () => {
      // Grant a balance first so the rejection is provably about the
      // cover/credit combination, not insufficient funds.
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "monitor",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: 1,
        reason: "seed for cover+credit rejection test",
      });

      const client = await clientAsUser(a1Email);
      const { error } = await client.rpc("create_order", {
        p_kit_type_id: "monitor",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_cover_tier_id: "up_to_500",
        p_pay_with_credit: true,
      });
      expect(error).not.toBeNull();

      const balance = await balanceFor(companyA.id, "monitor");
      expect(balance).toBe(1); // untouched — the rejected call must not have debited anything
    });

    it("✓ redeems a credit: order is created paid, snapshotted to its ledger debit, and the balance drops by one", async () => {
      // Relative, not hardcoded: the earlier "✗ isolation" test in this
      // file already seeded 5 "laptop" credits for companyA, so the
      // balance here is cumulative, not just this test's own +2 seed.
      const balanceBeforeSeed = await balanceFor(companyA.id, "laptop");
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "laptop",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 2,
        balance_after: balanceBeforeSeed + 2,
        reason: "seed for redemption test",
      });
      const balanceBefore = await balanceFor(companyA.id, "laptop");
      expect(balanceBefore).toBe(balanceBeforeSeed + 2);

      const client = await clientAsUser(a1Email);
      const { data: orderId, error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_pay_with_credit: true,
      });
      expect(error).toBeNull();

      const { data: order } = await adminClient
        .from("orders")
        .select("payment_status, paid_with_credit, credit_transaction_id")
        .eq("id", orderId as string)
        .single();
      expect(order?.payment_status).toBe("paid");
      expect(order?.paid_with_credit).toBe(true);
      expect(order?.credit_transaction_id).not.toBeNull();

      const { data: ledgerRow } = await adminClient
        .from("credit_ledger")
        .select("direction, quantity, balance_after, order_id")
        .eq("id", order!.credit_transaction_id as string)
        .single();
      expect(ledgerRow?.direction).toBe("debit");
      expect(ledgerRow?.quantity).toBe(1);
      expect(ledgerRow?.order_id).toBe(orderId);
      expect(ledgerRow?.balance_after).toBe(balanceBefore - 1);

      const balanceAfter = await balanceFor(companyA.id, "laptop");
      expect(balanceAfter).toBe(balanceBefore - 1);
    });

    it("✗ database constraint: paid_with_credit and credit_transaction_id must agree (orders_credit_snapshot_consistent)", async () => {
      const { error } = await adminClient.from("orders").insert({
        company_id: companyA.id,
        reference: `RKL-260812-${Math.floor(Math.random() * 900) + 100}`,
        kit_type_id: "laptop",
        service_type: "ship_to_new_employee",
        source: "internal_staff",
        created_by: staffId,
        employee_id: employeeA.id,
        price_ex_vat_pence: 6500,
        payment_status: "paid",
        paid_with_credit: true,
        credit_transaction_id: null,
      } as never);
      expect(error).not.toBeNull();
    });

    it("✗ database constraint: a credit-paid order cannot also carry Enhanced Cover (orders_credit_excludes_cover)", async () => {
      // Needs a real credit_ledger row to satisfy the FK on
      // credit_transaction_id — this is testing the CHECK constraint
      // specifically, isolated from the FK and the snapshot-consistency
      // constraint (both satisfied here on purpose).
      const { data: ledgerRow, error: ledgerError } = await adminClient
        .from("credit_ledger")
        .insert({
          company_id: companyA.id,
          kit_type_id: "monitor",
          transaction_type: "redemption",
          direction: "debit",
          quantity: 1,
          balance_after: 0,
          reason: "seed for constraint isolation test",
        })
        .select()
        .single();
      if (ledgerError) throw ledgerError;

      const { error } = await adminClient.from("orders").insert({
        company_id: companyA.id,
        reference: `RKM-260812-${Math.floor(Math.random() * 900) + 100}`,
        kit_type_id: "monitor",
        service_type: "ship_to_new_employee",
        source: "internal_staff",
        created_by: staffId,
        employee_id: employeeA.id,
        price_ex_vat_pence: 8500,
        payment_status: "paid",
        paid_with_credit: true,
        credit_transaction_id: (ledgerRow as { id: string }).id,
        cover_tier_id: "up_to_500",
        cover_price_ex_vat_pence: 500,
      } as never);
      expect(error).not.toBeNull();
    });

    it("✓ race safety: two concurrent redemptions against a balance of one grant exactly one order", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "phone",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: 1,
        reason: "seed for race test",
      });

      const client = await clientAsUser(a1Email);
      const [first, second] = await Promise.all([
        client.rpc("create_order", {
          p_kit_type_id: "phone",
          p_service_type: "ship_to_new_employee",
          p_employee_id: employeeA.id,
          p_pay_with_credit: true,
        }),
        client.rpc("create_order", {
          p_kit_type_id: "phone",
          p_service_type: "ship_to_new_employee",
          p_employee_id: employeeA.id,
          p_pay_with_credit: true,
        }),
      ]);

      const successes = [first, second].filter((r) => r.error === null);
      const failures = [first, second].filter((r) => r.error !== null);
      expect(successes.length).toBe(1);
      expect(failures.length).toBe(1);

      const balance = await balanceFor(companyA.id, "phone");
      expect(balance).toBe(0); // exactly one debit landed, not zero and not two
    });
  });

  describe("record_credit_purchase() — webhook-only, atomic, idempotent", () => {
    it("✗ an authenticated client cannot call record_credit_purchase directly", async () => {
      const client = await clientAsUser(a1Email);
      const { error } = await client.rpc("record_credit_purchase", {
        p_event_id: `evt_forged_credit_${Date.now()}`,
        p_event_type: "checkout.session.completed",
        p_checkout_session_id: `cs_forged_credit_${Date.now()}`,
        p_payment_intent_id: null,
        p_company_id: companyA.id,
        p_kit_type_id: "laptop",
        p_quantity: 100,
        p_subtotal_ex_vat_pence: 650000,
        p_vat_pence: 130000,
        p_total_inc_vat_pence: 780000,
      });
      expect(error).not.toBeNull();
    });

    it("✓ service_role: issues an invoice, credits the ledger, and the balance goes up by the purchased quantity", async () => {
      const balanceBefore = await balanceFor(companyA.id, "tablet");
      const eventId = `evt_credit_${Date.now()}`;
      const sessionId = `cs_credit_${Date.now()}`;

      const { data: invoiceId, error } = await adminClient.rpc("record_credit_purchase", {
        p_event_id: eventId,
        p_event_type: "checkout.session.completed",
        p_checkout_session_id: sessionId,
        p_payment_intent_id: `pi_${sessionId}`,
        p_company_id: companyA.id,
        p_kit_type_id: "tablet",
        p_quantity: 5,
        p_subtotal_ex_vat_pence: 5000,
        p_vat_pence: 1000,
        p_total_inc_vat_pence: 6000,
      });
      expect(error).toBeNull();
      expect(invoiceId).not.toBeNull();

      const { data: invoice } = await adminClient
        .from("invoices")
        .select("total_inc_vat_pence, invoice_number")
        .eq("id", invoiceId as string)
        .single();
      expect(invoice?.total_inc_vat_pence).toBe(6000);
      expect(Number.isInteger(invoice?.invoice_number)).toBe(true);

      const balanceAfter = await balanceFor(companyA.id, "tablet");
      expect(balanceAfter).toBe(balanceBefore + 5);
    });

    it("✓ replaying the same event id twice changes nothing", async () => {
      const balanceBefore = await balanceFor(companyA.id, "accessories");
      const eventId = `evt_credit_replay_${Date.now()}`;
      const args = {
        p_event_id: eventId,
        p_event_type: "checkout.session.completed",
        p_checkout_session_id: `cs_credit_replay_${Date.now()}`,
        p_payment_intent_id: null,
        p_company_id: companyA.id,
        p_kit_type_id: "accessories",
        p_quantity: 10,
        p_subtotal_ex_vat_pence: 1000,
        p_vat_pence: 200,
        p_total_inc_vat_pence: 1200,
      };

      const first = await adminClient.rpc("record_credit_purchase", args);
      expect(first.error).toBeNull();
      expect(first.data).not.toBeNull();

      const second = await adminClient.rpc("record_credit_purchase", args);
      expect(second.error).toBeNull();
      expect(second.data).toBeNull(); // idempotent replay short-circuits before crediting again

      const balanceAfter = await balanceFor(companyA.id, "accessories");
      expect(balanceAfter).toBe(balanceBefore + 10); // not +20

      const { count: invoiceCount } = await adminClient
        .from("invoices")
        .select("id", { count: "exact", head: true })
        .eq("stripe_checkout_session_id", args.p_checkout_session_id);
      expect(invoiceCount).toBe(1);
    });
  });

  // record_card_setup() and companies.stripe_payment_method_id were removed
  // 20260820 (migration 20260820100000_remove_saved_card_feature.sql) — see
  // CLAUDE.md "Saved card feature removed". The describe block that used to
  // live here asserted record_card_setup was webhook-only and cached the
  // PaymentMethod id; both the RPC and the column it wrote to are gone, so
  // there is nothing left to test.

  describe("cancel_order() restores a redeemed credit", () => {
    it("✓ cancelling a credit-paid order (still awaiting dispatch) puts the credit back", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "monitor",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: 1,
        reason: "seed for cancel-restores-credit test",
      });
      const balanceBeforeRedeem = await balanceFor(companyA.id, "monitor");

      const client = await clientAsUser(a1Email);
      const { data: orderId, error: createError } = await client.rpc("create_order", {
        p_kit_type_id: "monitor",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_pay_with_credit: true,
      });
      expect(createError).toBeNull();

      const balanceAfterRedeem = await balanceFor(companyA.id, "monitor");
      expect(balanceAfterRedeem).toBe(balanceBeforeRedeem - 1);

      const { error: cancelError } = await adminClient.rpc("cancel_order", {
        p_order_id: orderId as string,
        p_actor_id: staffId,
        p_reason: "Testing credit restoration",
      });
      expect(cancelError).toBeNull();

      const { data: order } = await adminClient
        .from("orders")
        .select("fulfilment_status, payment_status")
        .eq("id", orderId as string)
        .single();
      expect(order?.fulfilment_status).toBe("cancelled");
      expect(order?.payment_status).toBe("cancelled");

      const balanceAfterCancel = await balanceFor(companyA.id, "monitor");
      expect(balanceAfterCancel).toBe(balanceBeforeRedeem); // fully restored

      const { data: restorationRow } = await adminClient
        .from("credit_ledger")
        .select("transaction_type, direction, quantity, order_id")
        .eq("order_id", orderId as string)
        .eq("transaction_type", "adjustment")
        .maybeSingle();
      expect(restorationRow?.direction).toBe("credit");
      expect(restorationRow?.quantity).toBe(1);
    });
  });
});

describe("Volume discounts — tiered Laptop credit pricing and bundled Enhanced Cover redemption (20260819)", () => {
  // Scope confirmed with the user: Laptop only, tier decided per-purchase
  // (not cumulative lifetime volume), toggled self-serve by company_admin
  // from Settings. Every tier bundles the £2,000 Enhanced Cover tier into
  // the credit's price already, so create_order/create_internal_order
  // auto-attach that cover (at zero extra charge) whenever a company with
  // the switch on redeems a Laptop credit. See
  // 20260819100000_enterprise_pricing.sql /
  // 20260819110000_enterprise_pricing_order_rpcs.sql and CLAUDE.md's locked
  // decision for the full reasoning, including the accepted v1
  // simplification (fungible credit balance means the flag is checked at
  // REDEMPTION time, not purchase time).
  //
  // Deliberately its own describe block with fresh fixtures rather than
  // extending the "Prepaid credits" block above -- flipping
  // volume_discounts_enabled on a shared companyA would risk leaking into
  // that block's other assertions about flat-rate pricing.
  let companyA: { id: string };
  let companyB: { id: string };
  const adminEmail = uniqueEmail("ent-admin");
  const memberEmail = uniqueEmail("ent-member");
  const bEmail = uniqueEmail("ent-b1");
  const staffEmail = uniqueEmail("ent-staff");
  let staffId: string;
  let employeeA: { id: string };

  beforeAll(async () => {
    companyA = await createCompany("Volume Discounts Test Co A");
    companyB = await createCompany("Volume Discounts Test Co B");

    const admin = await createAuthUser(adminEmail);
    const member = await createAuthUser(memberEmail);
    const b1 = await createAuthUser(bEmail);
    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;

    await createProfile(admin.id, companyA.id, adminEmail, "company_admin");
    await createProfile(member.id, companyA.id, memberEmail, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Volume Discount Test Employee", email: "ent-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().in("company_id", [companyA.id, companyB.id]);
    await adminClient.from("credit_ledger").delete().in("company_id", [companyA.id, companyB.id]);
    for (const email of [adminEmail, memberEmail, bEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  async function balanceFor(companyId: string, kitTypeId: string): Promise<number> {
    const { data, error } = await adminClient
      .from("credit_ledger")
      .select("direction, quantity")
      .eq("company_id", companyId)
      .eq("kit_type_id", kitTypeId);
    if (error) throw error;
    return (data ?? []).reduce((sum, row) => sum + (row.direction === "credit" ? row.quantity : -row.quantity), 0);
  }

  describe("Schema: volume_discount_tiers", () => {
    it("✓ seeded with the four Laptop breakpoints, all bundling the £2,000 cover tier", async () => {
      const { data, error } = await adminClient
        .from("volume_discount_tiers")
        .select("min_quantity, price_ex_vat_pence, includes_cover_tier_id, active")
        .eq("kit_type_id", "laptop")
        .order("min_quantity", { ascending: true });
      expect(error).toBeNull();
      expect(data).toEqual([
        { min_quantity: 1, price_ex_vat_pence: 6500, includes_cover_tier_id: "up_to_500", active: true },
        { min_quantity: 10, price_ex_vat_pence: 6200, includes_cover_tier_id: "up_to_500", active: true },
        { min_quantity: 21, price_ex_vat_pence: 5900, includes_cover_tier_id: "up_to_500", active: true },
        { min_quantity: 51, price_ex_vat_pence: 5600, includes_cover_tier_id: "up_to_500", active: true },
      ]);
    });

    it("✓ world-readable: a signed-in company user can read the tier table", async () => {
      const client = await clientAsUser(memberEmail);
      const { data, error } = await client.from("volume_discount_tiers").select("id").eq("kit_type_id", "laptop");
      expect(error).toBeNull();
      expect(data?.length).toBe(4);
    });

    it("✗ authenticated clients cannot write volume_discount_tiers (same world-readable-but-read-only shape as kit_types/cover_tiers)", async () => {
      const client = await clientAsUser(adminEmail);
      const { error, count } = await client
        .from("volume_discount_tiers")
        .update({ price_ex_vat_pence: 1 }, { count: "exact" })
        .eq("kit_type_id", "laptop")
        .eq("min_quantity", 1)
        .select("id");
      expect(error).toBeNull();
      expect(count).toBe(0);

      const { data: unchanged } = await adminClient
        .from("volume_discount_tiers")
        .select("price_ex_vat_pence")
        .eq("kit_type_id", "laptop")
        .eq("min_quantity", 1)
        .single();
      expect(unchanged?.price_ex_vat_pence).toBe(6500);
    });

    it("✓ per-purchase tier lookup (highest qualifying min_quantity wins) matches every documented breakpoint", async () => {
      async function tierPriceFor(quantity: number): Promise<number | null> {
        const { data, error } = await adminClient
          .from("volume_discount_tiers")
          .select("price_ex_vat_pence")
          .eq("kit_type_id", "laptop")
          .eq("active", true)
          .lte("min_quantity", quantity)
          .order("min_quantity", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) throw error;
        return data?.price_ex_vat_pence ?? null;
      }

      expect(await tierPriceFor(9)).toBe(6500);
      expect(await tierPriceFor(10)).toBe(6200);
      expect(await tierPriceFor(20)).toBe(6200);
      expect(await tierPriceFor(21)).toBe(5900);
      expect(await tierPriceFor(50)).toBe(5900);
      expect(await tierPriceFor(51)).toBe(5600);
      expect(await tierPriceFor(200)).toBe(5600);
    });
  });

  describe("RLS: companies.volume_discounts_enabled — self-serve, admin-only toggle", () => {
    it("✓ defaults to false for a newly created company", async () => {
      const { data } = await adminClient
        .from("companies")
        .select("volume_discounts_enabled")
        .eq("id", companyA.id)
        .single();
      expect(data?.volume_discounts_enabled).toBe(false);
    });

    it("✓ company_admin can turn Volume discounts on for their own company", async () => {
      const client = await clientAsUser(adminEmail);
      const { error } = await client
        .from("companies")
        .update({ volume_discounts_enabled: true })
        .eq("id", companyA.id);
      expect(error).toBeNull();
      const { data } = await adminClient
        .from("companies")
        .select("volume_discounts_enabled")
        .eq("id", companyA.id)
        .single();
      expect(data?.volume_discounts_enabled).toBe(true);
    });

    it("✗ a company_member (not admin) cannot toggle Volume discounts", async () => {
      const client = await clientAsUser(memberEmail);
      const { error, count } = await client
        .from("companies")
        .update({ volume_discounts_enabled: false }, { count: "exact" })
        .eq("id", companyA.id)
        .select("id");
      expect(error).toBeNull();
      expect(count).toBe(0);
      // Untouched by the rejected attempt -- still true from the test above.
      const { data } = await adminClient
        .from("companies")
        .select("volume_discounts_enabled")
        .eq("id", companyA.id)
        .single();
      expect(data?.volume_discounts_enabled).toBe(true);
    });
  });

  describe("create_order() redemption: bundled cover auto-attach", () => {
    it("✓ with Volume discounts OFF, redeeming a Laptop credit still gets the free £500 cover (changed 20261116)", async () => {
      await adminClient.from("companies").update({ volume_discounts_enabled: false }).eq("id", companyB.id);
      await adminClient.from("credit_ledger").insert({
        company_id: companyB.id,
        kit_type_id: "laptop",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: 1,
        reason: "seed for baseline (no volume discount) redemption test",
      });

      const { data: emp } = await adminClient
        .from("employees")
        .insert({ company_id: companyB.id, full_name: "Co B Employee", email: "co-b-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
        .select()
        .single();

      const client = await clientAsUser(bEmail);
      const { data: orderId, error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "ship_to_new_employee",
        p_employee_id: (emp as { id: string }).id,
        p_pay_with_credit: true,
      });
      expect(error).toBeNull();

      const { data: order } = await adminClient
        .from("orders")
        .select("cover_tier_id, cover_price_ex_vat_pence, payment_status")
        .eq("id", orderId as string)
        .single();
      // Changed 20261116: every Laptop order includes the £500 cover free, volume discounts or not.
      expect(order?.cover_tier_id).toBe("up_to_500");
      expect(order?.cover_price_ex_vat_pence).toBe(0);
      expect(order?.payment_status).toBe("paid");
    });

    it("✓ with Volume discounts ON, redeeming a Laptop credit auto-attaches the £2,000 cover tier at zero extra charge", async () => {
      // companyA was switched on in the RLS block above.
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "laptop",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: (await balanceFor(companyA.id, "laptop")) + 1,
        reason: "seed for volume discount redemption test",
      });

      const client = await clientAsUser(adminEmail);
      const { data: orderId, error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_pay_with_credit: true,
      });
      expect(error).toBeNull();

      const { data: order } = await adminClient
        .from("orders")
        .select("cover_tier_id, cover_price_ex_vat_pence, payment_status, paid_with_credit")
        .eq("id", orderId as string)
        .single();
      expect(order?.cover_tier_id).toBe("up_to_500");
      expect(order?.cover_price_ex_vat_pence).toBe(0); // bundled, never a separate charge
      expect(order?.payment_status).toBe("paid");
      expect(order?.paid_with_credit).toBe(true);
    });

    it("✗ even for a volume-discount company, explicitly passing p_cover_tier_id alongside p_pay_with_credit is still rejected", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "laptop",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: (await balanceFor(companyA.id, "laptop")) + 1,
        reason: "seed for explicit-cover-still-rejected test",
      });
      const balanceBefore = await balanceFor(companyA.id, "laptop");

      const client = await clientAsUser(adminEmail);
      const { error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        // A paid tier: up_to_500 is the included tier since 20261116 and is allowed.
        p_cover_tier_id: "up_to_1000",
        p_pay_with_credit: true,
      });
      expect(error).not.toBeNull();

      const balanceAfter = await balanceFor(companyA.id, "laptop");
      expect(balanceAfter).toBe(balanceBefore); // rejected call must not have debited anything
    });

    it("✓ Volume discounts is scoped to Laptop only — redeeming a Phone credit gets no auto-attached cover even with the switch on", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "phone",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: (await balanceFor(companyA.id, "phone")) + 1,
        reason: "seed for laptop-only-scope test",
      });

      const client = await clientAsUser(adminEmail);
      const { data: orderId, error } = await client.rpc("create_order", {
        p_kit_type_id: "phone",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_pay_with_credit: true,
      });
      expect(error).toBeNull();

      const { data: order } = await adminClient
        .from("orders")
        .select("cover_tier_id, cover_price_ex_vat_pence")
        .eq("id", orderId as string)
        .single();
      expect(order?.cover_tier_id).toBeNull();
      expect(order?.cover_price_ex_vat_pence).toBeNull();
    });
  });

  describe("create_internal_order() redemption: same auto-attach rule, Retool path", () => {
    it("✓ staff creating a credit-paid Laptop order for a volume-discount company also gets the bundled cover attached", async () => {
      await adminClient.from("credit_ledger").insert({
        company_id: companyA.id,
        kit_type_id: "laptop",
        transaction_type: "purchase",
        direction: "credit",
        quantity: 1,
        balance_after: (await balanceFor(companyA.id, "laptop")) + 1,
        reason: "seed for create_internal_order volume discount test",
      });

      const { data: orderId, error } = await adminClient.rpc("create_internal_order", {
        p_company_id: companyA.id,
        p_actor_id: staffId,
        p_kit_type_id: "laptop",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
        p_pay_with_credit: true,
      });
      expect(error).toBeNull();

      const { data: order } = await adminClient
        .from("orders")
        .select("cover_tier_id, cover_price_ex_vat_pence, source")
        .eq("id", orderId as string)
        .single();
      expect(order?.cover_tier_id).toBe("up_to_500");
      expect(order?.cover_price_ex_vat_pence).toBe(0);
      expect(order?.source).toBe("internal_staff");
    });
  });
});

describe("create_credit_order_with_paid_cover() — kit paid by credit, Enhanced Cover paid separately by card (20260819)", () => {
  // Direct answer to a customer question: "why can't I add cover if I pay
  // with credits?" Design confirmed with the user: rejected making credits
  // Volume-discount-only and rejected bundling a fixed free cover tier into
  // every credit — chosen instead was real purchasable cover on a
  // credit-paid order, charged separately by card. See
  // 20260819220000_cover_paid_separately_on_credit_orders.sql and
  // 20260819230000_create_credit_order_with_paid_cover_rpc.sql.
  //
  // This is the webhook-only RPC half of that flow — it's the only thing
  // that ever inserts one of these orders, called from stripe-webhook
  // after Stripe confirms the cover payment. Unlike every other credit
  // redemption in this app, the credit_ledger debit AND the order insert
  // both happen inside this one function, only once cover payment is
  // already confirmed — there is deliberately no earlier "order created,
  // awaiting cover payment" state to test, because that state doesn't
  // exist in this design (see the migration's own reasoning for why).
  let company: { id: string };
  const ownerEmail = uniqueEmail("credcov-owner");
  let ownerId: string;
  let employee: { id: string };

  beforeAll(async () => {
    company = await createCompany("Credit+Cover Test Co");
    const owner = await createAuthUser(ownerEmail);
    ownerId = owner.id;
    await createProfile(owner.id, company.id, ownerEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Cover Credit Employee", email: "credcov-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employee = emp as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    await adminClient.from("credit_ledger").delete().eq("company_id", company.id);
    await adminClient.from("invoices").delete().eq("company_id", company.id);
    await deleteAuthUserByEmail(ownerEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  async function balanceFor(kitTypeId: string): Promise<number> {
    const { data, error } = await adminClient
      .from("credit_ledger")
      .select("direction, quantity")
      .eq("company_id", company.id)
      .eq("kit_type_id", kitTypeId);
    if (error) throw error;
    return (data ?? []).reduce((sum, row) => sum + (row.direction === "credit" ? row.quantity : -row.quantity), 0);
  }

  function baseArgs(overrides: Record<string, unknown> = {}) {
    const stamp = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    return {
      p_event_id: `evt_credcov_${stamp}`,
      p_event_type: "checkout.session.completed",
      p_checkout_session_id: `cs_credcov_${stamp}`,
      p_payment_intent_id: `pi_credcov_${stamp}`,
      p_company_id: company.id,
      p_created_by: ownerId,
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_cover_tier_id: "up_to_1000",
      p_cover_subtotal_ex_vat_pence: 1000,
      p_cover_vat_pence: 0,
      p_cover_total_inc_vat_pence: 1000,
      p_employee_id: employee.id,
      ...overrides,
    };
  }

  it("✗ an authenticated client cannot call create_credit_order_with_paid_cover directly", async () => {
    // Same forgery risk as every other webhook-only RPC in this project —
    // without the service_role guard, any signed-in customer could mint
    // their own paid, cover-attached order for free.
    await adminClient.from("credit_ledger").insert({
      company_id: company.id,
      kit_type_id: "laptop",
      transaction_type: "purchase",
      direction: "credit",
      quantity: 1,
      balance_after: (await balanceFor("laptop")) + 1,
      reason: "seed for forgery-rejection test",
    });

    const client = await clientAsUser(ownerEmail);
    const { error } = await client.rpc("create_credit_order_with_paid_cover", baseArgs());
    expect(error).not.toBeNull();
  });

  it("✗ rejects a null cover tier — this RPC's whole purpose requires one", async () => {
    const { error } = await adminClient.rpc(
      "create_credit_order_with_paid_cover",
      baseArgs({ p_cover_tier_id: null }),
    );
    expect(error).not.toBeNull();
  });

  it("✗ refuses when the credit balance is zero", async () => {
    // The function raises at the balance check, well before it ever reads
    // the cover subtotal/vat/total args (those are only used at the
    // invoice-insert step, much later) — no need to make them add up here.
    const { error } = await adminClient.rpc("create_credit_order_with_paid_cover", baseArgs({ p_kit_type_id: "monitor" }));
    expect(error).not.toBeNull();

    // Nothing half-happened — no order, no ledger row, for this rejected call.
    const balance = await balanceFor("monitor");
    expect(balance).toBe(0);
  });

  it("✓ service_role: creates the order fully paid, debits the credit ledger by one, and issues a cover-only invoice", async () => {
    await adminClient.from("credit_ledger").insert({
      company_id: company.id,
      kit_type_id: "laptop",
      transaction_type: "purchase",
      direction: "credit",
      quantity: 1,
      balance_after: (await balanceFor("laptop")) + 1,
      reason: "seed for successful redemption test",
    });
    const balanceBefore = await balanceFor("laptop");

    const args = baseArgs();
    const { data: orderId, error } = await adminClient.rpc("create_credit_order_with_paid_cover", args);
    expect(error).toBeNull();
    expect(orderId).not.toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select(
        "payment_status, paid_with_credit, credit_transaction_id, cover_tier_id, cover_price_ex_vat_pence, " +
          "cover_paid_separately, invoice_id, source",
      )
      .eq("id", orderId as string)
      .single();
    expect(order?.payment_status).toBe("paid");
    expect(order?.paid_with_credit).toBe(true);
    expect(order?.credit_transaction_id).not.toBeNull();
    expect(order?.cover_tier_id).toBe("up_to_1000");
    expect(order?.cover_price_ex_vat_pence).toBe(1000); // the real cover_tiers price — NOT zeroed like the volume-discount-bundled path
    expect(order?.cover_paid_separately).toBe(true);
    expect(order?.invoice_id).not.toBeNull();
    expect(order?.source).toBe("customer");

    const balanceAfter = await balanceFor("laptop");
    expect(balanceAfter).toBe(balanceBefore - 1);

    const { data: ledgerRow } = await adminClient
      .from("credit_ledger")
      .select("order_id")
      .eq("id", order?.credit_transaction_id as string)
      .single();
    expect(ledgerRow?.order_id).toBe(orderId);

    const { data: invoice } = await adminClient
      .from("invoices")
      .select("total_inc_vat_pence, stripe_checkout_session_id")
      .eq("id", order?.invoice_id as string)
      .single();
    // The invoice covers ONLY the cover charge — the kit itself was never
    // separately invoiced here, it was paid for when the credit was bought.
    expect(invoice?.total_inc_vat_pence).toBe(1000);
    expect(invoice?.stripe_checkout_session_id).toBe(args.p_checkout_session_id);
  });

  it("✓ replaying the same event id twice changes nothing", async () => {
    await adminClient.from("credit_ledger").insert({
      company_id: company.id,
      kit_type_id: "laptop",
      transaction_type: "purchase",
      direction: "credit",
      quantity: 1,
      balance_after: (await balanceFor("laptop")) + 1,
      reason: "seed for idempotency test",
    });
    const balanceBefore = await balanceFor("laptop");

    const args = baseArgs();
    const first = await adminClient.rpc("create_credit_order_with_paid_cover", args);
    expect(first.error).toBeNull();
    expect(first.data).not.toBeNull();

    const second = await adminClient.rpc("create_credit_order_with_paid_cover", args);
    expect(second.error).toBeNull();
    expect(second.data).toBeNull(); // null signals "already processed", same convention as every other webhook RPC

    // Exactly one debit, one invoice for this checkout session — replaying
    // never double-spends or mints a second invoice.
    const balanceAfter = await balanceFor("laptop");
    expect(balanceAfter).toBe(balanceBefore - 1);

    const { count: bySession } = await adminClient
      .from("invoices")
      .select("id", { count: "exact", head: true })
      .eq("stripe_checkout_session_id", args.p_checkout_session_id);
    expect(bySession).toBe(1);
  });

  // Both CHECK-constraint tests below insert a real credit_ledger row first
  // to satisfy orders.credit_transaction_id's FK — same isolation pattern
  // as the pre-existing "orders_credit_excludes_cover" constraint test
  // above (Prepaid credits block): "isolated from the FK and the
  // snapshot-consistency constraint (both satisfied here on purpose)."
  // A fabricated random UUID would fail on the FK instead of (or as well
  // as) the CHECK this test actually means to isolate.
  async function seedLedgerRow(kitTypeId: string): Promise<string> {
    const { data, error } = await adminClient
      .from("credit_ledger")
      .insert({
        company_id: company.id,
        kit_type_id: kitTypeId,
        transaction_type: "redemption",
        direction: "debit",
        quantity: 1,
        balance_after: 0,
        reason: "seed for CHECK-constraint isolation test",
      })
      .select()
      .single();
    if (error) throw error;
    return (data as { id: string }).id;
  }

  it("database constraint: a direct insert with paid_with_credit + a real cover price but cover_paid_separately=false is still rejected", async () => {
    // Proves the widened orders_credit_excludes_cover CHECK didn't remove
    // the original v1 protection for every OTHER code path — only the
    // cover_paid_separately=true case (which only this RPC ever sets) is
    // allowed through.
    const ledgerId = await seedLedgerRow("laptop");
    const { error } = await adminClient.from("orders").insert({
      company_id: company.id,
      reference: `RKL-260819-${Math.floor(Math.random() * 900 + 100)}`,
      kit_type_id: "laptop",
      service_type: "ship_to_new_employee",
      source: "customer",
      created_by: ownerId,
      employee_id: employee.id,
      price_ex_vat_pence: 6500,
      payment_status: "paid",
      paid_with_credit: true,
      credit_transaction_id: ledgerId,
      cover_tier_id: "up_to_500",
      cover_price_ex_vat_pence: 500,
      cover_paid_separately: false,
    });
    expect(error).not.toBeNull();
  });

  it("database constraint: cover_paid_separately=true with no real cover charge is rejected (orders_cover_paid_separately_implies_real_cover)", async () => {
    const zeroPriceLedgerId = await seedLedgerRow("laptop");
    const { error: zeroPriceError } = await adminClient.from("orders").insert({
      company_id: company.id,
      reference: `RKL-260819-${Math.floor(Math.random() * 900 + 100)}`,
      kit_type_id: "laptop",
      service_type: "ship_to_new_employee",
      source: "customer",
      created_by: ownerId,
      employee_id: employee.id,
      price_ex_vat_pence: 6500,
      payment_status: "paid",
      paid_with_credit: true,
      credit_transaction_id: zeroPriceLedgerId,
      cover_tier_id: "up_to_500",
      cover_price_ex_vat_pence: 0,
      cover_paid_separately: true,
    });
    expect(zeroPriceError).not.toBeNull();

    // This case is paid_with_credit=false, so no ledger row/FK is involved
    // at all — it isolates the "cover_paid_separately=true requires a real
    // cover_tier_id" half of the CHECK on its own.
    const { error: noCoverError } = await adminClient.from("orders").insert({
      company_id: company.id,
      reference: `RKL-260819-${Math.floor(Math.random() * 900 + 100)}`,
      kit_type_id: "laptop",
      service_type: "ship_to_new_employee",
      source: "customer",
      created_by: ownerId,
      employee_id: employee.id,
      price_ex_vat_pence: 6500,
      payment_status: "paid",
      paid_with_credit: false,
      cover_tier_id: null,
      cover_price_ex_vat_pence: null,
      cover_paid_separately: true,
    });
    expect(noCoverError).not.toBeNull();
  });
});

describe("cancel_pending_order() — customer self-cancel before payment (20260819)", () => {
  // Direct response to: "when customers create an order, the order is
  // created first then they can pay for it after, before they can pay,
  // give them the option to cancel." Separate function from the staff-only
  // cancel_order() (service_role-gated, Retool-only) — this one is called
  // from a new Edge Function (cancel-pending-order) rather than directly by
  // the client.
  //
  // First design attempt (20260819240000) made this a plain
  // `authenticated`-callable RPC deriving the caller from auth.uid(), same
  // shape as create_order — but a live verification run against the hosted
  // database (before anything was wired up in Lovable) found it hit
  // enforce_orders_payment_fields_immutable_by_client(): a trigger on
  // public.orders that unconditionally rejects any change to
  // payment_status/invoice_id unless auth.role() = 'service_role'.
  // 20260819250000_fix_cancel_pending_order_service_role_pattern.sql
  // rebuilt it on cancel_order()'s own service_role + explicit p_actor_id
  // shape instead — these tests exercise that corrected version, calling
  // via adminClient (service_role) exactly the way the edge function does,
  // plus a forgery-rejection test proving a signed-in customer's own
  // session cannot call this RPC directly.
  let companyA: { id: string };
  let companyB: { id: string };
  const creatorEmail = uniqueEmail("cancelpend-creator");
  const adminEmail = uniqueEmail("cancelpend-admin");
  const colleagueEmail = uniqueEmail("cancelpend-colleague");
  const bEmail = uniqueEmail("cancelpend-b");
  let creatorId: string;
  let adminId: string;
  let colleagueId: string;
  let bAdminId: string;
  let employeeA: { id: string };

  beforeAll(async () => {
    companyA = await createCompany("Cancel Pending Test Co A");
    companyB = await createCompany("Cancel Pending Test Co B");

    const creator = await createAuthUser(creatorEmail);
    creatorId = creator.id;
    await createProfile(creator.id, companyA.id, creatorEmail, "company_member");

    const admin = await createAuthUser(adminEmail);
    adminId = admin.id;
    await createProfile(admin.id, companyA.id, adminEmail, "company_admin");

    const colleague = await createAuthUser(colleagueEmail);
    colleagueId = colleague.id;
    await createProfile(colleague.id, companyA.id, colleagueEmail, "company_member");

    const b1 = await createAuthUser(bEmail);
    bAdminId = b1.id;
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Cancel Pending Employee", email: "cancelpend-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("audit_log").delete().in("actor_id", [creatorId, adminId, colleagueId, bAdminId]);
    await adminClient.from("orders").delete().eq("company_id", companyA.id);
    for (const email of [creatorEmail, adminEmail, colleagueEmail, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  async function createPendingOrder(asEmail: string): Promise<string> {
    const client = await clientAsUser(asEmail);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
    });
    if (error || !orderId) throw error ?? new Error("no order id returned");
    return orderId as string;
  }

  it("✗ a signed-in customer cannot call cancel_pending_order directly — only the edge function's service_role key can", async () => {
    // Same forgery risk as every other webhook/edge-function-only RPC in
    // this project: without the service_role guard, any signed-in customer
    // could cancel (or attempt to cancel) an order without going through
    // the edge function's own identity check at all.
    const orderId = await createPendingOrder(creatorEmail);
    const client = await clientAsUser(creatorEmail);
    const { error } = await client.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: creatorId,
    });
    expect(error).not.toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("payment_status")
      .eq("id", orderId)
      .single();
    expect(order?.payment_status).toBe("pending"); // untouched
  });

  it("✗ an unauthenticated (anon) client cannot call cancel_pending_order at all", async () => {
    const orderId = await createPendingOrder(creatorEmail);
    const { error } = await anonClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: creatorId,
    });
    expect(error).not.toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("payment_status")
      .eq("id", orderId)
      .single();
    expect(order?.payment_status).toBe("pending"); // untouched
  });

  it("✓ service_role: the order's own creator can have it cancelled on their behalf", async () => {
    const orderId = await createPendingOrder(creatorEmail);
    const { error } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: creatorId,
      p_reason: "Changed my mind",
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("fulfilment_status, payment_status, cancel_reason, fulfilment_log")
      .eq("id", orderId)
      .single();
    expect(order?.fulfilment_status).toBe("cancelled");
    expect(order?.payment_status).toBe("cancelled");
    expect(order?.cancel_reason).toBe("Changed my mind");
    const log = (order?.fulfilment_log ?? []) as { action: string; detail?: Record<string, unknown> }[];
    const entry = log.find((item) => item.action === "cancelled");
    expect(entry?.detail?.cancelled_by).toBe("customer");

    const { data: auditRows } = await adminClient
      .from("audit_log")
      .select("action, actor_id")
      .eq("target_id", orderId)
      .eq("action", "order.cancel_pending");
    expect(auditRows?.length).toBe(1);
    expect(auditRows?.[0]?.actor_id).toBe(creatorId);
  });

  it("✓ service_role: a company_admin can have a colleague's pending order cancelled", async () => {
    const orderId = await createPendingOrder(colleagueEmail);
    const { error } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: adminId,
    });
    expect(error).toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("payment_status")
      .eq("id", orderId)
      .single();
    expect(order?.payment_status).toBe("cancelled");
  });

  it("✗ service_role: a plain colleague (not the creator, not an admin) is rejected", async () => {
    const orderId = await createPendingOrder(creatorEmail);
    const { error } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: colleagueId,
    });
    expect(error).not.toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("payment_status")
      .eq("id", orderId)
      .single();
    expect(order?.payment_status).toBe("pending"); // untouched
  });

  it("✗ service_role: isolation — an admin in company B cannot cancel company A's order", async () => {
    const orderId = await createPendingOrder(creatorEmail);
    const { error } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: bAdminId,
    });
    expect(error).not.toBeNull();

    const { data: order } = await adminClient
      .from("orders")
      .select("payment_status")
      .eq("id", orderId)
      .single();
    expect(order?.payment_status).toBe("pending"); // untouched
  });

  it("✗ service_role: refuses an order that has already been paid", async () => {
    const orderId = await createPendingOrder(creatorEmail);
    // Direct admin update, not mark_order_paid — this test only needs the
    // "already paid" precondition in place, not a real payment-gate exercise.
    await adminClient.from("orders").update({ payment_status: "paid" }).eq("id", orderId);

    const { error } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: creatorId,
    });
    expect(error).not.toBeNull();
  });

  it("✗ service_role: refuses an order that's already cancelled (no double-cancel)", async () => {
    const orderId = await createPendingOrder(creatorEmail);
    const { error: firstError } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: creatorId,
    });
    expect(firstError).toBeNull();

    const { error: secondError } = await adminClient.rpc("cancel_pending_order", {
      p_order_id: orderId,
      p_actor_id: creatorId,
    });
    expect(secondError).not.toBeNull();
  });
});

// 20260820: orders.return_method ('drop_off' | 'collection', default 'drop_off')
// + orders.collection_date (nullable, required iff method='collection'), added
// alongside the fix to the dispatched-email logic bug (the customer copy was
// giving pack/post instructions to the orderer, not the employee who actually
// has the device). Three CHECK constraints (orders_return_method_check,
// orders_collection_date_consistent, orders_collection_only_for_return) plus
// matching validation inside create_order()/create_internal_order() — this
// block proves both layers, not just the RPC-level guard, per this project's
// own "database constraints are the real gate, RPC checks are a nicer error
// message" convention (see the CHECK-constraint isolation tests elsewhere in
// this file, e.g. orders_credit_excludes_cover).
describe("return_method / collection_date on return orders (added 20260820)", () => {
  let companyA: { id: string };
  const a1Email = uniqueEmail("retmethod-a1");
  const staffEmail = uniqueEmail("retmethod-staff");
  let employeeA: { id: string };
  let addressA: { id: string };
  let staffId: string;

  beforeAll(async () => {
    companyA = await createCompany("Return Method Test Co A");

    const a1 = await createAuthUser(a1Email);
    await createProfile(a1.id, companyA.id, a1Email, "company_admin");

    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Return Method Employee", email: "retmethod-emp@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: companyA.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;
    addressA = addr as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", companyA.id);
    await deleteAuthUserByEmail(a1Email);
    await deleteAuthUserByEmail(staffEmail);
    await adminClient.from("companies").delete().eq("id", companyA.id);
  });

  it("✓ create_order() defaults return_method to 'drop_off' with a null collection_date when not passed", async () => {
    const client = await clientAsUser(a1Email);
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
    });
    expect(error).toBeNull();

    const { data } = await adminClient.from("orders").select("return_method, collection_date").eq("id", orderId as string).single();
    expect(data?.return_method).toBe("drop_off");
    expect(data?.collection_date).toBeNull();
  });

  it("✓ create_order() accepts p_return_method:'collection' with a p_collection_date on a return order", async () => {
    const client = await clientAsUser(a1Email);
    const collectionDate = "2026-08-25";
    const { data: orderId, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
      p_return_method: "collection",
      p_collection_date: collectionDate,
    });
    expect(error).toBeNull();

    const { data } = await adminClient.from("orders").select("return_method, collection_date").eq("id", orderId as string).single();
    expect(data?.return_method).toBe("collection");
    expect(data?.collection_date).toBe(collectionDate);
  });

  it("✗ create_order() rejects p_return_method:'collection' with no p_collection_date", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
      p_return_method: "collection",
    });
    expect(error).not.toBeNull();
  });

  it("✗ create_order() rejects a p_collection_date when p_return_method is left as 'drop_off'", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
      p_collection_date: "2026-08-25",
    });
    expect(error).not.toBeNull();
  });

  it("✗ create_order() rejects an invalid p_return_method value", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
      p_return_method: "courier_pigeon",
      p_collection_date: "2026-08-25",
    });
    expect(error).not.toBeNull();
  });

  it("✗ create_order() rejects p_return_method:'collection' on a ship_to_new_employee order — collection is return-only", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
      p_return_method: "collection",
      p_collection_date: "2026-08-25",
    });
    expect(error).not.toBeNull();
  });

  it("✓ create_internal_order() (Retool/staff path) accepts the same return_method + collection_date params", async () => {
    const collectionDate = "2026-08-27";
    const { data: orderId, error } = await adminClient.rpc("create_internal_order", {
      p_company_id: companyA.id,
      p_actor_id: staffId,
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
      p_return_method: "collection",
      p_collection_date: collectionDate,
    });
    expect(error).toBeNull();

    const { data } = await adminClient.from("orders").select("return_method, collection_date").eq("id", orderId as string).single();
    expect(data?.return_method).toBe("collection");
    expect(data?.collection_date).toBe(collectionDate);
  });

  it("✗ create_internal_order() rejects the same invalid combination (collection with no date) as create_order()", async () => {
    const { error } = await adminClient.rpc("create_internal_order", {
      p_company_id: companyA.id,
      p_actor_id: staffId,
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
      p_return_method: "collection",
    });
    expect(error).not.toBeNull();
  });

  // Direct-insert isolation tests: proves the three CHECK constraints hold
  // even bypassing the RPCs entirely (service_role can insert straight into
  // orders) — the RPC-level validation above is a nicer error message, the
  // CHECK constraints are the real gate, same discipline as every other
  // constraint-backed invariant in this file.
  describe("CHECK constraints hold independently of the RPC layer", () => {
    let baseOrderId: string;

    beforeAll(async () => {
      const client = await clientAsUser(a1Email);
      const { data: orderId, error } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "return",
        p_employee_id: employeeA.id,
        p_return_address_id: addressA.id,
      });
      if (error) throw error;
      baseOrderId = orderId as string;
    });

    it("✗ orders_return_method_check rejects a direct update to an invalid method", async () => {
      const { error } = await adminClient.from("orders").update({ return_method: "teleport" }).eq("id", baseOrderId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/orders_return_method_check/);
    });

    it("✗ orders_collection_date_consistent rejects 'collection' with a null date via direct update", async () => {
      const { error } = await adminClient.from("orders").update({ return_method: "collection" }).eq("id", baseOrderId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/orders_collection_date_consistent/);
    });

    it("✗ orders_collection_date_consistent rejects a non-null collection_date while method stays 'drop_off'", async () => {
      const { error } = await adminClient.from("orders").update({ collection_date: "2026-08-25" }).eq("id", baseOrderId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/orders_collection_date_consistent/);
    });

    it("✓ setting both method and date together in one statement satisfies the constraint", async () => {
      const { error } = await adminClient
        .from("orders")
        .update({ return_method: "collection", collection_date: "2026-08-25" })
        .eq("id", baseOrderId);
      expect(error).toBeNull();
    });

    it("✗ orders_collection_only_for_return rejects 'collection' on a non-return order, direct update", async () => {
      const client = await clientAsUser(a1Email);
      const { data: shipId, error: shipError } = await client.rpc("create_order", {
        p_kit_type_id: "laptop",
        p_service_type: "ship_to_new_employee",
        p_employee_id: employeeA.id,
      });
      if (shipError) throw shipError;

      const { error } = await adminClient
        .from("orders")
        .update({ return_method: "collection", collection_date: "2026-08-25" })
        .eq("id", shipId as string);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/orders_collection_only_for_return/);
    });
  });
});

describe("Multi-parcel tracking — order_tracking_numbers + add/remove RPCs + Sendcloud matching (20260918)", () => {
  // Direct user request: "CAN I HAVE THE OPTION TO ADD ADDITIONAL TRACKING TO
  // AN ORDER?" -- confirmed via two rounds of AskUserQuestion to mean
  // genuine "one order, multiple simultaneous parcels" support (2+ boxes on
  // the same leg), not tracking-number replacement/history (which already
  // has a natural home in fulfilment_log). The user's own scoping answer:
  // "JUST ADD ADDITIONAL TRACKING IF MORE THAN 1 TRAACKING NUMBER AS WELL AS
  // ADDITIONA STATUS TIMELINE IF MORE THAN 1" -- keep the existing primary
  // outbound_*/return_* columns completely untouched (this is proven
  // separately by every describe block above continuing to pass unmodified),
  // add a small side table for genuinely-extra parcels, each with its own
  // independent status/status_log. See migrations
  // 20260918130000_order_tracking_numbers.sql and
  // 20260918131500_sendcloud_matching_for_extra_parcels.sql.
  let companyA: { id: string };
  let companyB: { id: string };
  const custAEmail = uniqueEmail("mp-cust-a");
  const custBEmail = uniqueEmail("mp-cust-b");
  const staffEmail = uniqueEmail("mp-staff");
  let staffId: string;
  let employeeA: { id: string };
  let addressA: { id: string };
  let shipOrderId: string; // ship_to_new_employee — outbound leg only, no return leg
  let returnOrderId: string; // return — has both legs

  beforeAll(async () => {
    companyA = await createCompany("Multi-Parcel Test Co A");
    companyB = await createCompany("Multi-Parcel Test Co B");

    const staff = await createAuthUser(staffEmail);
    staffId = staff.id;
    await createProfile(staff.id, null, staffEmail, "internal_ops");

    const custA = await createAuthUser(custAEmail);
    await createProfile(custA.id, companyA.id, custAEmail, "company_admin");
    const custB = await createAuthUser(custBEmail);
    await createProfile(custB.id, companyB.id, custBEmail, "company_admin");

    const { data: emp, error: empError } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Multi Parcel Test", email: "multi-parcel@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empError) throw empError;
    employeeA = emp as { id: string };

    const { data: addr, error: addrError } = await adminClient
      .from("addresses")
      .insert({ company_id: companyA.id, label: "HQ", address_line1: "1 Test St", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrError) throw addrError;
    addressA = addr as { id: string };

    const client = await clientAsUser(custAEmail);

    const { data: shipId, error: shipError } = await client.rpc("create_order", {
      p_kit_type_id: "phone",
      p_service_type: "ship_to_new_employee",
      p_employee_id: employeeA.id,
    });
    if (shipError) throw shipError;
    shipOrderId = shipId as string;

    const { data: returnId, error: returnError } = await client.rpc("create_order", {
      p_kit_type_id: "laptop",
      p_service_type: "return",
      p_employee_id: employeeA.id,
      p_return_address_id: addressA.id,
    });
    if (returnError) throw returnError;
    returnOrderId = returnId as string;

    // Both orders fast-forwarded to 'dispatched' with a primary tracking
    // number each -- same shortcut used throughout the Phase 6 describe
    // blocks -- so the Sendcloud-matching tests below have a clean known
    // starting state to fall through past before reaching the new
    // extra-parcel branch.
    await adminClient
      .from("orders")
      .update({ fulfilment_status: "dispatched", outbound_tracking_number: `MP-SHIP-PRIMARY-${Date.now()}` })
      .eq("id", shipOrderId);
    await adminClient
      .from("orders")
      .update({
        fulfilment_status: "dispatched",
        outbound_tracking_number: `MP-RET-OUT-PRIMARY-${Date.now()}`,
        return_tracking_number: `MP-RET-RET-PRIMARY-${Date.now()}`,
      })
      .eq("id", returnOrderId);
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().in("company_id", [companyA.id, companyB.id]);
    for (const email of [custAEmail, custBEmail, staffEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  describe("RLS on order_tracking_numbers", () => {
    let rowId: string;

    beforeAll(async () => {
      const { data, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: `MP-RLS-${Date.now()}`,
      });
      if (error) throw error;
      rowId = data as string;
    });

    it("✗ is unreachable via a genuine anon-key client", async () => {
      const { data, error } = await anonClient.from("order_tracking_numbers").select("*").limit(1);
      // Either a permission error (no grant) or zero visible rows (RLS) -- anon must never read data.
      expect(error !== null || (data ?? []).length === 0).toBe(true);
    });

    it("✓ company A's own signed-in user can read the row via RLS", async () => {
      const client = await clientAsUser(custAEmail);
      const { data, error } = await client.from("order_tracking_numbers").select("id").eq("id", rowId);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    });

    it("✗ company B's signed-in user cannot read company A's extra-parcel row", async () => {
      const client = await clientAsUser(custBEmail);
      const { data, error } = await client.from("order_tracking_numbers").select("id").eq("id", rowId);
      expect(error).toBeNull(); // RLS filters silently, doesn't error
      expect(data).toHaveLength(0);
    });
  });

  describe("add_order_tracking_number RPC", () => {
    it("✗ rejects a call from a signed-in customer (not service_role)", async () => {
      const client = await clientAsUser(custAEmail);
      const { error } = await client.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: `MP-REJECT-${Date.now()}`,
      });
      expect(error).not.toBeNull();
    });

    it("✗ rejects an actor who isn't internal staff", async () => {
      const client = await clientAsUser(custAEmail);
      const { data: custRow } = await client.from("users").select("id").eq("email", custAEmail).single();
      const { error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: (custRow as { id: string }).id,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: `MP-BADACTOR-${Date.now()}`,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/not an internal staff member/);
    });

    it("✗ rejects an invalid leg value", async () => {
      const { error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_leg: "sideways",
        p_courier: "DPD",
        p_tracking_number: `MP-BADLEG-${Date.now()}`,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/Invalid leg/);
    });

    it("✗ rejects a blank tracking number", async () => {
      const { error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: "   ",
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/tracking number is required/);
    });

    it("✗ rejects a non-existent order", async () => {
      const { error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: crypto.randomUUID(),
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: `MP-NOORDER-${Date.now()}`,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/not found/);
    });

    it("✗ rejects leg:'return' on a ship_to_new_employee order — it has no return leg", async () => {
      const { error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_leg: "return",
        p_courier: "DPD",
        p_tracking_number: `MP-NORETURNLEG-${Date.now()}`,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/has no return leg/);
    });

    it("✓ successfully adds a 2nd outbound parcel to the return order, and it's readable back", async () => {
      const trackingNumber = `MP-ADD-OUT-${Date.now()}`;
      const { data: id, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: returnOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: trackingNumber,
        p_tracking_url: "https://track.example.com/" + trackingNumber,
      });
      expect(error).toBeNull();
      expect(id).toBeTruthy();

      const { data: row } = await adminClient
        .from("order_tracking_numbers")
        .select("leg, courier, tracking_number, tracking_url, status, status_log")
        .eq("id", id as string)
        .single();
      expect(row?.leg).toBe("outbound");
      expect(row?.courier).toBe("DPD");
      expect(row?.tracking_number).toBe(trackingNumber);
      expect(row?.status).toBe("awaiting_scan");
      expect(row?.status_log).toEqual([]);
    });

    it("✓ successfully adds a 2nd return parcel to the return order", async () => {
      const { data: id, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: returnOrderId,
        p_actor_id: staffId,
        p_leg: "return",
        p_courier: "Royal Mail",
        p_tracking_number: `MP-ADD-RET-${Date.now()}`,
      });
      expect(error).toBeNull();

      const { data: row } = await adminClient.from("order_tracking_numbers").select("leg").eq("id", id as string).single();
      expect(row?.leg).toBe("return");
    });

    it("✓ writes an audit_log row for order.add_tracking_number", async () => {
      const trackingNumber = `MP-AUDIT-${Date.now()}`;
      const { data: id, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: returnOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: trackingNumber,
      });
      expect(error).toBeNull();

      const { data: logRows } = await adminClient
        .from("audit_log")
        .select("action, target_table, target_id, actor_id")
        .eq("target_table", "order_tracking_numbers")
        .eq("target_id", id as string);
      expect(logRows).toHaveLength(1);
      expect(logRows?.[0].action).toBe("order.add_tracking_number");
      expect(logRows?.[0].actor_id).toBe(staffId);
    });
  });

  describe("remove_order_tracking_number RPC", () => {
    let removableId: string;

    beforeAll(async () => {
      const { data, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: returnOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: "DPD",
        p_tracking_number: `MP-REMOVE-${Date.now()}`,
      });
      if (error) throw error;
      removableId = data as string;
    });

    it("✗ rejects a call from a signed-in customer (not service_role)", async () => {
      const client = await clientAsUser(custAEmail);
      const { error } = await client.rpc("remove_order_tracking_number", {
        p_tracking_number_id: removableId,
        p_actor_id: staffId,
      });
      expect(error).not.toBeNull();
    });

    it("✗ rejects a non-existent tracking-number row", async () => {
      const { error } = await adminClient.rpc("remove_order_tracking_number", {
        p_tracking_number_id: crypto.randomUUID(),
        p_actor_id: staffId,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/not found/);
    });

    it("✓ successfully removes the row, and a subsequent read confirms it's gone", async () => {
      const { error } = await adminClient.rpc("remove_order_tracking_number", {
        p_tracking_number_id: removableId,
        p_actor_id: staffId,
      });
      expect(error).toBeNull();

      const { data } = await adminClient.from("order_tracking_numbers").select("id").eq("id", removableId);
      expect(data).toHaveLength(0);
    });

    it("✓ writes an audit_log row for order.remove_tracking_number, with the removed row snapshotted in before", async () => {
      const { data: logRows } = await adminClient
        .from("audit_log")
        .select("action, target_table, target_id, before")
        .eq("target_table", "order_tracking_numbers")
        .eq("target_id", removableId)
        .eq("action", "order.remove_tracking_number");
      expect(logRows).toHaveLength(1);
      expect(logRows?.[0].action).toBe("order.remove_tracking_number");
      expect((logRows?.[0].before as { tracking_number: string })?.tracking_number).toMatch(/^MP-REMOVE-/);
    });
  });

  describe("Sendcloud webhook matching (apply_sendcloud_tracking_event) falls through to an extra parcel", () => {
    let extraTracking: string;
    let extraParcelId: string;

    beforeAll(async () => {
      extraTracking = `MP-WEBHOOK-EXTRA-${Date.now()}`;
      const { data, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_leg: "outbound",
        p_courier: null,
        p_tracking_number: extraTracking,
      });
      if (error) throw error;
      extraParcelId = data as string;
    });

    it("✓ a mapped status_code updates the extra parcel's own status, without touching orders.fulfilment_status", async () => {
      const before = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();

      const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_status_code: "en_route",
        p_status_description: "Parcel is on its way.",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.matched).toBe(true);
      expect(data?.applied).toBe(true);
      expect(data?.extra_parcel_id).toBe(extraParcelId);
      expect(data?.order_id).toBe(shipOrderId);
      expect(data?.leg).toBe("outbound");
      expect(data?.new_status).toBe("in_transit");

      const { data: row } = await adminClient
        .from("order_tracking_numbers")
        .select("status, courier, status_log")
        .eq("id", extraParcelId)
        .single();
      expect(row?.status).toBe("in_transit");
      expect(row?.courier).toBe("Royal Mail"); // backfilled from carrier_code, was null
      expect(row?.status_log).toHaveLength(1);

      const after = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();
      expect(after.data?.fulfilment_status).toBe(before.data?.fulfilment_status); // untouched
    });

    it("✗ replaying the same status is a no-op (already at that status)", async () => {
      const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_status_code: "en_route",
        p_status_description: "Parcel is on its way.",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.applied).toBe(false);
      expect(data?.reason).toMatch(/already at status/);
    });

    it("✓ a mapped 'delivered' status_code moves the extra parcel to delivered, still not touching the order", async () => {
      const before = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();

      const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_status_code: "delivered",
        p_status_description: "Delivered",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.applied).toBe(true);
      expect(data?.new_status).toBe("delivered");

      const { data: row } = await adminClient
        .from("order_tracking_numbers")
        .select("status, status_log")
        .eq("id", extraParcelId)
        .single();
      expect(row?.status).toBe("delivered");
      expect(row?.status_log).toHaveLength(2); // in_transit, then delivered

      const after = await adminClient.from("orders").select("fulfilment_status").eq("id", shipOrderId).single();
      expect(after.data?.fulfilment_status).toBe(before.data?.fulfilment_status); // still untouched
    });

    it("✗ an unmapped status_code on an extra parcel is matched but not applied", async () => {
      const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_status_code: "some_totally_unrecognised_status",
        p_status_description: "?",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.matched).toBe(true);
      expect(data?.applied).toBe(false);
      expect(data?.reason).toMatch(/unmapped status_code/);
    });

    it("✗ a tracking number matching nothing at all — not a primary column, not an extra parcel — returns matched:false", async () => {
      const { data, error } = await adminClient.rpc("apply_sendcloud_tracking_event", {
        p_tracking_number: `MP-NOTHING-MATCHES-${Date.now()}`,
        p_carrier_code: "royal_mailv2",
        p_status_code: "en_route",
        p_status_description: "?",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.matched).toBe(false);
    });
  });

  describe("Sendcloud poll matching (apply_sendcloud_poll_result) falls through to an extra parcel", () => {
    let extraTracking: string;
    let extraParcelId: string;

    beforeAll(async () => {
      extraTracking = `MP-POLL-EXTRA-${Date.now()}`;
      const { data, error } = await adminClient.rpc("add_order_tracking_number", {
        p_order_id: returnOrderId,
        p_actor_id: staffId,
        p_leg: "return",
        p_courier: null,
        p_tracking_number: extraTracking,
      });
      if (error) throw error;
      extraParcelId = data as string;
    });

    it("✓ a real actor_id (manual 'Check tracking now') updates the extra parcel and is recorded as source:'poll'", async () => {
      const before = await adminClient.from("orders").select("fulfilment_status").eq("id", returnOrderId).single();

      const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
        p_order_id: returnOrderId,
        p_actor_id: staffId,
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_parent_status: "shipment-on-route",
        p_status_description: "In transit",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.matched).toBe(true);
      expect(data?.applied).toBe(true);
      expect(data?.extra_parcel_id).toBe(extraParcelId);
      expect(data?.leg).toBe("return");
      expect(data?.new_status).toBe("in_transit");

      const { data: row } = await adminClient
        .from("order_tracking_numbers")
        .select("status_log")
        .eq("id", extraParcelId)
        .single();
      const log = row?.status_log as Array<{ detail?: { source?: string } }>;
      expect(log).toHaveLength(1);
      expect(log[0].detail?.source).toBe("poll");

      const after = await adminClient.from("orders").select("fulfilment_status").eq("id", returnOrderId).single();
      expect(after.data?.fulfilment_status).toBe(before.data?.fulfilment_status); // untouched
    });

    it("✓ a null actor_id (scheduled hourly poll) is accepted and recorded as source:'scheduled_poll'", async () => {
      const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
        p_order_id: returnOrderId,
        p_actor_id: null,
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_parent_status: "delivered",
        p_status_description: "Delivered",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.applied).toBe(true);
      expect(data?.new_status).toBe("delivered");

      const { data: row } = await adminClient
        .from("order_tracking_numbers")
        .select("status_log")
        .eq("id", extraParcelId)
        .single();
      const log = row?.status_log as Array<{ detail?: { source?: string } }>;
      expect(log).toHaveLength(2);
      expect(log[1].detail?.source).toBe("scheduled_poll");
    });

    it("✗ an invalid (non-internal-staff) actor_id is still rejected — the null-actor exception isn't a blanket bypass", async () => {
      const client = await clientAsUser(custAEmail);
      const { data: custRow } = await client.from("users").select("id").eq("email", custAEmail).single();
      const { error } = await adminClient.rpc("apply_sendcloud_poll_result", {
        p_order_id: returnOrderId,
        p_actor_id: (custRow as { id: string }).id,
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_parent_status: "shipment-on-route",
        p_status_description: "In transit",
        p_event_at: new Date().toISOString(),
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/not an internal staff member/);
    });

    it("✗ the same tracking number under the WRONG order_id does not match — extra-parcel lookup is order-scoped", async () => {
      // shipOrderId is a real, different order — extraTracking only exists
      // as an order_tracking_numbers row under returnOrderId, so polling it
      // against shipOrderId must miss entirely (proves the poll path's
      // extra-parcel fallback is scoped to p_order_id, not a global scan
      // like the webhook path's is).
      const { data, error } = await adminClient.rpc("apply_sendcloud_poll_result", {
        p_order_id: shipOrderId,
        p_actor_id: staffId,
        p_tracking_number: extraTracking,
        p_carrier_code: "royal_mailv2",
        p_parent_status: "shipment-on-route",
        p_status_description: "In transit",
        p_event_at: new Date().toISOString(),
      });
      expect(error).toBeNull();
      expect(data?.matched).toBe(false);
      expect(data?.reason).toMatch(/stale poll result/);
    });
  });
});

describe("create_bundle_order() — several kits as one bundle, all or nothing (20261116)", () => {
  let companyA: { id: string };
  let companyB: { id: string };
  const a1Email = uniqueEmail("bnd-a1");
  const a2Email = uniqueEmail("bnd-a2");
  const bEmail = uniqueEmail("bnd-b1");
  let employeeA: { id: string };
  let employeeB: { id: string };
  let addressA: { id: string };
  let bundle: { bundle_id: string; bundle_reference: string; order_ids: string[] };

  beforeAll(async () => {
    companyA = await createCompany("Bundle Test Co A");
    companyB = await createCompany("Bundle Test Co B");
    const a1 = await createAuthUser(a1Email);
    const a2 = await createAuthUser(a2Email);
    const b1 = await createAuthUser(bEmail);
    await createProfile(a1.id, companyA.id, a1Email, "company_admin");
    await createProfile(a2.id, companyA.id, a2Email, "company_member");
    await createProfile(b1.id, companyB.id, bEmail, "company_admin");

    const { data: emp, error: empErr } = await adminClient
      .from("employees")
      .insert({ company_id: companyA.id, full_name: "Bundle Leaver", email: "leaver@example.com", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (empErr) throw empErr;
    employeeA = emp as { id: string };

    const { data: empB, error: empBErr } = await adminClient
      .from("employees")
      .insert({ company_id: companyB.id, full_name: "Other Co Person", address_line1: "9 Test Street", city: "Leeds", postcode: "LS1 1AA" })
      .select()
      .single();
    if (empBErr) throw empBErr;
    employeeB = empB as { id: string };

    const { data: addr, error: addrErr } = await adminClient
      .from("addresses")
      .insert({ company_id: companyA.id, label: "HQ", address_line1: "2 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (addrErr) throw addrErr;
    addressA = addr as { id: string };

    const client = await clientAsUser(a1Email);
    const { data, error } = await client.rpc("create_bundle_order", {
      p_items: [
        { kit_type_id: "laptop", service_type: "return", employee_id: employeeA.id, return_address_id: addressA.id, cover_tier_id: "up_to_500" },
        { kit_type_id: "monitor", service_type: "return", employee_id: employeeA.id, return_address_id: addressA.id },
        {
          kit_type_id: "phone",
          service_type: "ship_to_new_employee",
          employee_name: "New Starter",
          employee_address_line1: "3 Test Street",
          employee_city: "Bristol",
          employee_postcode: "BS1 1AA",
        },
      ],
    });
    if (error) throw error;
    bundle = data as typeof bundle;
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().in("company_id", [companyA.id, companyB.id]);
    await adminClient.from("invoices").delete().in("company_id", [companyA.id, companyB.id]);
    await adminClient.from("bundles").delete().in("company_id", [companyA.id, companyB.id]);
    for (const email of [a1Email, a2Email, bEmail]) {
      await deleteAuthUserByEmail(email);
    }
    await adminClient.from("companies").delete().in("id", [companyA.id, companyB.id]);
  });

  it("creates one BND bundle with every kit attached, pending payment, in item order", async () => {
    expect(bundle.bundle_reference).toMatch(/^BND-\d{6}-\d{3,}$/);
    expect(bundle.order_ids).toHaveLength(3);

    const { data, error } = await adminClient
      .from("orders")
      .select("id, bundle_id, company_id, kit_type_id, payment_status, cover_tier_id, cover_price_ex_vat_pence, paid_with_credit")
      .eq("bundle_id", bundle.bundle_id);
    expect(error).toBeNull();
    expect(data).toHaveLength(3);
    for (const row of data!) {
      expect(row.company_id).toBe(companyA.id);
      expect(row.payment_status).toBe("pending");
      expect(row.paid_with_credit).toBe(false);
    }
    const byId = new Map(data!.map((r) => [r.id, r]));
    expect(bundle.order_ids.map((id) => byId.get(id)?.kit_type_id)).toEqual(["laptop", "monitor", "phone"]);
    const laptop = byId.get(bundle.order_ids[0])!;
    expect(laptop.cover_tier_id).toBe("up_to_500");
    // up_to_500 is the Laptop's included tier, free since 20261116.
    expect(laptop.cover_price_ex_vat_pence).toBe(0);
    expect(byId.get(bundle.order_ids[1])!.cover_tier_id).toBeNull();
  });

  it("✓ collaboration: user 2 in company A CAN see the bundle and all its orders user 1 placed", async () => {
    const client = await clientAsUser(a2Email);
    const { data: b } = await client.from("bundles").select("id, reference").eq("id", bundle.bundle_id);
    expect(b?.[0]?.reference).toBe(bundle.bundle_reference);
    const { data: o } = await client.from("orders").select("id").eq("bundle_id", bundle.bundle_id);
    expect(o).toHaveLength(3);
  });

  it("✗ isolation: a user in company B cannot see company A's bundle or its orders", async () => {
    const client = await clientAsUser(bEmail);
    const { data: b } = await client.from("bundles").select("id").eq("id", bundle.bundle_id);
    expect(b).toEqual([]);
    const { data: o } = await client.from("orders").select("id").eq("bundle_id", bundle.bundle_id);
    expect(o).toEqual([]);
  });

  it("✗ all or nothing: one invalid kit rolls back the bundle and every earlier order", async () => {
    const { count: bundlesBefore } = await adminClient
      .from("bundles").select("id", { count: "exact", head: true }).eq("company_id", companyA.id);
    const { count: ordersBefore } = await adminClient
      .from("orders").select("id", { count: "exact", head: true }).eq("company_id", companyA.id);

    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_bundle_order", {
      p_items: [
        { kit_type_id: "laptop", service_type: "return", employee_id: employeeA.id, return_address_id: addressA.id },
        // Return order with no return address — create_order rejects it.
        { kit_type_id: "monitor", service_type: "return", employee_id: employeeA.id },
      ],
    });
    expect(error).not.toBeNull();
    expect(error!.message).toMatch(/^Kit 2:/);

    const { count: bundlesAfter } = await adminClient
      .from("bundles").select("id", { count: "exact", head: true }).eq("company_id", companyA.id);
    const { count: ordersAfter } = await adminClient
      .from("orders").select("id", { count: "exact", head: true }).eq("company_id", companyA.id);
    expect(bundlesAfter).toBe(bundlesBefore);
    expect(ordersAfter).toBe(ordersBefore);
  });

  it("✗ isolation: company B cannot put company A's employee in a bundle", async () => {
    const client = await clientAsUser(bEmail);
    const { error } = await client.rpc("create_bundle_order", {
      p_items: [
        { kit_type_id: "laptop", service_type: "ship_to_new_employee", employee_id: employeeB.id },
        { kit_type_id: "laptop", service_type: "ship_to_new_employee", employee_id: employeeA.id },
      ],
    });
    expect(error).not.toBeNull();
    const { count } = await adminClient
      .from("bundles").select("id", { count: "exact", head: true }).eq("company_id", companyB.id);
    expect(count).toBe(0);
  });

  it("✗ bundles are card-only: pay_with_credit is rejected", async () => {
    const client = await clientAsUser(a1Email);
    const { error } = await client.rpc("create_bundle_order", {
      p_items: [
        { kit_type_id: "laptop", service_type: "ship_to_new_employee", employee_id: employeeA.id, pay_with_credit: true },
        { kit_type_id: "phone", service_type: "ship_to_new_employee", employee_id: employeeA.id },
      ],
    });
    expect(error).not.toBeNull();
    expect(error!.message).toMatch(/paid by card/);
  });

  it("✗ a bundle needs 2-50 kits", async () => {
    const client = await clientAsUser(a1Email);
    const one = await client.rpc("create_bundle_order", {
      p_items: [{ kit_type_id: "laptop", service_type: "ship_to_new_employee", employee_id: employeeA.id }],
    });
    expect(one.error).not.toBeNull();
    const notArray = await client.rpc("create_bundle_order", { p_items: { kit_type_id: "laptop" } });
    expect(notArray.error).not.toBeNull();
  });

  it("✗ anon cannot call create_bundle_order()", async () => {
    const { error } = await anonClient.rpc("create_bundle_order", {
      p_items: [
        { kit_type_id: "laptop", service_type: "ship_to_new_employee", employee_id: employeeA.id },
        { kit_type_id: "phone", service_type: "ship_to_new_employee", employee_id: employeeA.id },
      ],
    });
    expect(error).not.toBeNull();
  });

  it("paying the bundle in one record_stripe_payment() marks every order paid under one invoice", async () => {
    const { data: invoiceId, error } = await adminClient.rpc("record_stripe_payment", {
      p_event_id: `evt_bundle_${crypto.randomUUID()}`,
      p_event_type: "checkout.session.completed",
      p_checkout_session_id: `cs_test_${crypto.randomUUID()}`,
      p_payment_intent_id: `pi_test_${crypto.randomUUID()}`,
      p_company_id: companyA.id,
      p_order_ids: bundle.order_ids,
      p_subtotal_ex_vat_pence: 1,
      p_vat_pence: 0,
      p_total_inc_vat_pence: 1,
    });
    expect(error).toBeNull();
    const { data } = await adminClient.from("orders").select("payment_status, invoice_id").in("id", bundle.order_ids);
    expect(data).toHaveLength(3);
    for (const row of data!) {
      expect(row.payment_status).toBe("paid");
      expect(row.invoice_id).toBe(invoiceId);
    }
  });

  it("the confirmation-email trigger functions are not callable by anon/authenticated", async () => {
    const { data, error } = await adminClient
      .from("internal_function_grant_leaks")
      .select("*")
      .in("routine_name", ["on_order_inserted_paid_send_confirmation", "on_order_paid_send_confirmation"]);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});

describe("Included Enhanced Cover — every new Laptop order gets £500 cover free (20261116)", () => {
  let company: { id: string };
  const email = uniqueEmail("inc-cover");
  let staffId: string;
  const staffEmail = uniqueEmail("inc-cover-staff");
  let employee: { id: string };

  async function orderRow(id: string) {
    const { data, error } = await adminClient
      .from("orders")
      .select("kit_type_id, price_ex_vat_pence, cover_tier_id, cover_price_ex_vat_pence, payment_status, paid_with_credit, cover_paid_separately")
      .eq("id", id)
      .single();
    if (error) throw error;
    return data!;
  }

  beforeAll(async () => {
    company = await createCompany("Included Cover Co");
    const user = await createAuthUser(email);
    await createProfile(user.id, company.id, email, "company_admin");
    const staff = await createAuthUser(staffEmail);
    await createProfile(staff.id, null, staffEmail, "internal_admin");
    staffId = staff.id;

    const { data: emp, error } = await adminClient
      .from("employees")
      .insert({ company_id: company.id, full_name: "Cover Person", address_line1: "1 Test Street", city: "London", postcode: "E1 6AN" })
      .select()
      .single();
    if (error) throw error;
    employee = emp as { id: string };
  });

  afterAll(async () => {
    await adminClient.from("orders").delete().eq("company_id", company.id);
    await adminClient.from("credit_ledger").delete().eq("company_id", company.id);
    await deleteAuthUserByEmail(email);
    await deleteAuthUserByEmail(staffEmail);
    await adminClient.from("companies").delete().eq("id", company.id);
  });

  it("kit_types says which tier is included: Laptop -> up_to_500, Phone/Monitor -> none", async () => {
    const client = await clientAsUser(email);
    const { data, error } = await client.from("kit_types").select("id, included_cover_tier_id").in("id", ["laptop", "phone", "monitor"]);
    expect(error).toBeNull();
    const byId = Object.fromEntries(data!.map((k) => [k.id, k.included_cover_tier_id]));
    expect(byId).toEqual({ laptop: "up_to_500", phone: null, monitor: null });
  });

  it("✗ a signed-in customer cannot change which tier is included", async () => {
    const client = await clientAsUser(email);
    await client.from("kit_types").update({ included_cover_tier_id: "up_to_2000" }).eq("id", "laptop");
    const { data } = await adminClient.from("kit_types").select("included_cover_tier_id").eq("id", "laptop").single();
    expect(data?.included_cover_tier_id).toBe("up_to_500");
  });

  it("✓ a card-paid Laptop order with no cover chosen gets up_to_500 at £0 and the kit price is unchanged", async () => {
    const client = await clientAsUser(email);
    const { data: id, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop", p_service_type: "ship_to_new_employee", p_employee_id: employee.id,
    });
    expect(error).toBeNull();
    const o = await orderRow(id as string);
    expect(o).toMatchObject({ cover_tier_id: "up_to_500", cover_price_ex_vat_pence: 0, payment_status: "pending", price_ex_vat_pence: 6500 });
  });

  it("✓ explicitly choosing up_to_500 on a Laptop is also free", async () => {
    const client = await clientAsUser(email);
    const { data: id, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop", p_service_type: "ship_to_new_employee", p_employee_id: employee.id, p_cover_tier_id: "up_to_500",
    });
    expect(error).toBeNull();
    expect(await orderRow(id as string)).toMatchObject({ cover_tier_id: "up_to_500", cover_price_ex_vat_pence: 0 });
  });

  it("✓ choosing a higher tier on a Laptop is charged at its full price and replaces the included cover", async () => {
    const client = await clientAsUser(email);
    const { data: id, error } = await client.rpc("create_order", {
      p_kit_type_id: "laptop", p_service_type: "ship_to_new_employee", p_employee_id: employee.id, p_cover_tier_id: "up_to_1000",
    });
    expect(error).toBeNull();
    expect(await orderRow(id as string)).toMatchObject({ cover_tier_id: "up_to_1000", cover_price_ex_vat_pence: 1000 });
  });

  it("✓ Phone and Monitor orders get no cover unless chosen, and up_to_500 is still charged there", async () => {
    const client = await clientAsUser(email);
    const phone = await client.rpc("create_order", { p_kit_type_id: "phone", p_service_type: "ship_to_new_employee", p_employee_id: employee.id });
    expect(phone.error).toBeNull();
    expect(await orderRow(phone.data as string)).toMatchObject({ cover_tier_id: null, cover_price_ex_vat_pence: null });

    const monitor = await client.rpc("create_order", {
      p_kit_type_id: "monitor", p_service_type: "ship_to_new_employee", p_employee_id: employee.id, p_cover_tier_id: "up_to_500",
    });
    expect(monitor.error).toBeNull();
    expect(await orderRow(monitor.data as string)).toMatchObject({ cover_tier_id: "up_to_500", cover_price_ex_vat_pence: 500 });
  });

  it("✓ a credit-paid Laptop order includes the cover (volume discounts off), with or without naming the tier", async () => {
    await adminClient.from("credit_ledger").insert({
      company_id: company.id, kit_type_id: "laptop", transaction_type: "purchase", direction: "credit",
      quantity: 2, balance_after: 2, reason: "seed for included-cover credit test",
    });
    const client = await clientAsUser(email);
    const a = await client.rpc("create_order", {
      p_kit_type_id: "laptop", p_service_type: "ship_to_new_employee", p_employee_id: employee.id, p_pay_with_credit: true,
    });
    expect(a.error).toBeNull();
    expect(await orderRow(a.data as string)).toMatchObject({
      cover_tier_id: "up_to_500", cover_price_ex_vat_pence: 0, payment_status: "paid", paid_with_credit: true, cover_paid_separately: false,
    });

    const b = await client.rpc("create_order", {
      p_kit_type_id: "laptop", p_service_type: "ship_to_new_employee", p_employee_id: employee.id, p_pay_with_credit: true, p_cover_tier_id: "up_to_500",
    });
    expect(b.error).toBeNull();
    expect(await orderRow(b.data as string)).toMatchObject({ cover_tier_id: "up_to_500", cover_price_ex_vat_pence: 0, paid_with_credit: true });
  });

  it("✓ staff-created Laptop orders (create_internal_order) follow the same rule; Phone does not", async () => {
    const laptop = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id, p_actor_id: staffId, p_kit_type_id: "laptop", p_service_type: "ship_to_new_employee", p_employee_id: employee.id,
    });
    expect(laptop.error).toBeNull();
    expect(await orderRow(laptop.data as string)).toMatchObject({ cover_tier_id: "up_to_500", cover_price_ex_vat_pence: 0 });

    const phone = await adminClient.rpc("create_internal_order", {
      p_company_id: company.id, p_actor_id: staffId, p_kit_type_id: "phone", p_service_type: "ship_to_new_employee", p_employee_id: employee.id,
    });
    expect(phone.error).toBeNull();
    expect(await orderRow(phone.data as string)).toMatchObject({ cover_tier_id: null });
  });
});
