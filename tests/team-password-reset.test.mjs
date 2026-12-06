import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";
import {
  isStrongPassword,
  verifyPassword,
} from "../dist/common/auth/password.js";

let h, owner;
const STRONG = "First-Agent-pass-2026";

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  h.state.principal = owner;
});
after(() => h?.close());

const hashOf = async (accountId) =>
  (
    await h.db.query(
      "SELECT password_hash FROM platform.company_employee_credentials WHERE account_id=$1",
      [accountId],
    )
  ).rows[0]?.password_hash;

test("new passwords need 12+ characters with upper, lower, number and symbol", async () => {
  for (const weak of [
    "short-A1",
    "alllowercase-123",
    "ALLUPPERCASE-123",
    "No-numbers-here",
    "NoSymbols12345",
    "x".repeat(250) + "A1-aaaaaaa",
  ])
    assert.equal(isStrongPassword(weak), false, weak);
  assert.equal(isStrongPassword(STRONG), true);
  assert.equal(isStrongPassword("كلمة-مرور-Aa1-قوية"), true);

  const i = (
    await h.post("team/invite", {
      name: "weakactivation",
      email: "weakactivation@example.test",
      role: "agent",
    })
  ).body;
  const res = await h.post(
    "team/activate",
    { token: i.token, password: "long-but-weak-password" },
    400,
  );
  assert.match(JSON.stringify(res.body), /upper-case letter/);
  await h.post("team/activate", { token: i.token, password: STRONG }, 200);
});

test("an admin creates a one-time reset link; it sets a strong password and ends sessions", async () => {
  const i = (
    await h.post("team/invite", {
      name: "resetagent",
      email: "resetagent@example.test",
      role: "agent",
    })
  ).body;
  // An invited member uses their invitation, not a reset link.
  await h.post(`team/${i.accountId}/password-reset`, {}, 409);
  await h.post("team/activate", { token: i.token, password: STRONG }, 200);
  await h.db.query(
    "INSERT INTO platform.company_employee_sessions(digest,account_id,expires_at) VALUES('reset-test-session',$1,now()+interval '1 hour')",
    [i.accountId],
  );

  const first = (await h.post(`team/${i.accountId}/password-reset`, {})).body;
  assert.equal(first.status, "reset_link");
  assert.match(first.token, /^[a-f0-9]{64}$/);
  const second = (await h.post(`team/${i.accountId}/password-reset`, {}))
    .body;
  // A newer link replaces the earlier one.
  await h.post(
    "team/reset-password",
    { token: first.token, password: "Second-Agent-pass-2026" },
    400,
  );
  await h.post(
    "team/reset-password",
    { token: second.token, password: "too-weak-password" },
    400,
  );
  const next = "Second-Agent-pass-2026";
  assert.deepEqual(
    (
      await h.post(
        "team/reset-password",
        { token: second.token, password: next },
        200,
      )
    ).body,
    { status: "password_reset" },
  );
  const hash = await hashOf(i.accountId);
  assert.ok(await verifyPassword(next, hash));
  assert.equal(await verifyPassword(STRONG, hash), false);
  assert.equal(
    (
      await h.db.query(
        "SELECT count(*)::int AS n FROM platform.company_employee_sessions WHERE account_id=$1",
        [i.accountId],
      )
    ).rows[0].n,
    0,
  );
  // Single use.
  await h.post(
    "team/reset-password",
    { token: second.token, password: "Third-Agent-pass-2026" },
    400,
  );
  const audit = (
    await h.db.query(
      "SELECT action FROM tenant.audit_logs WHERE action LIKE 'employee.password_reset%' ORDER BY at, action DESC",
    )
  ).rows.map((r) => r.action);
  assert.deepEqual(audit, [
    "employee.password_reset_link",
    "employee.password_reset_link",
    "employee.password_reset",
  ]);
  assert.ok(!JSON.stringify(audit).includes(second.token));
});

test("reset links are company-scoped and need team.manage", async () => {
  await h.post(
    "team/00000000-0000-4000-8000-000000000000/password-reset",
    {},
    404,
  );
  const saved = owner.permissions.slice();
  owner.permissions.splice(owner.permissions.indexOf("team.manage"), 1);
  try {
    const any = (
      await h.db.query(
        "SELECT id FROM platform.company_employee_accounts WHERE status='active' LIMIT 1",
      )
    ).rows[0];
    await h.post(`team/${any.id}/password-reset`, {}, 403);
  } finally {
    owner.permissions.splice(0, owner.permissions.length, ...saved);
  }
});
