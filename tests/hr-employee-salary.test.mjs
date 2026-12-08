import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
let h, owner, employee;
const body = (b = {}) => ({ requestId: randomUUID(), ...b });
const modules = (hr, finance) =>
  h.db.query(
    "UPDATE platform.companies SET hr_enabled=$2, finance_enabled=$3 WHERE id=$1",
    [owner.companyId, hr, finance],
  );
const fields = (e) => ({
  name: e.name,
  email: e.email,
  phone: e.phone,
  jobTitle: e.jobTitle,
  departmentId: e.departmentId,
  managerId: e.managerId,
  workLocation: e.workLocation,
  employmentType: e.employmentType,
  status: e.status,
  joiningDate: e.joiningDate,
  endDate: e.endDate,
  notes: e.notes,
});
const profile = async (id) =>
  (
    await h.db.query(
      "SELECT base_minor::text AS base,allowance_minor::text AS allowance,active FROM tenant.fin_salary_profiles WHERE company_id=$1 AND employee_id=$2",
      [owner.companyId, id],
    )
  ).rows[0];
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  await modules(true, true);
  employee = (
    await h.post(
      "hr/employees",
      body({ name: "Salaried Employee", email: "salaried@example.test" }),
    )
  ).body;
});
after(async () => h?.close());
afterEach(() => {
  h.state.principal = owner;
});
test("the company admin sets and edits an employee's salary from HR, without Finance being set up", async () => {
  assert.equal(employee.salaryMinor, null);
  const saved = (
    await h.post(
      "hr/employees/" + employee.id,
      body({
        ...fields(employee),
        version: employee.version,
        salaryMinor: "1500000",
      }),
    )
  ).body;
  assert.equal(saved.salaryMinor, "1500000");
  assert.deepEqual(await profile(employee.id), {
    base: "1500000",
    allowance: "0",
    active: true,
  });
  // A profile edited in Finance keeps its allowance when HR changes the base.
  await h.db.query(
    "UPDATE tenant.fin_salary_profiles SET allowance_minor=20000 WHERE company_id=$1 AND employee_id=$2",
    [owner.companyId, employee.id],
  );
  const edited = (
    await h.post(
      "hr/employees/" + employee.id,
      body({
        ...fields(saved),
        version: saved.version,
        salaryMinor: "1800000",
      }),
    )
  ).body;
  assert.equal(edited.salaryMinor, "1800000");
  assert.equal((await profile(employee.id)).allowance, "20000");
  const listed = (await h.get("hr/employees?q=Salaried")).body.items[0];
  assert.equal(listed.salaryMinor, "1800000");
  // Saving without a salary leaves it unchanged.
  const untouched = (
    await h.post(
      "hr/employees/" + employee.id,
      body({ ...fields(edited), version: edited.version, jobTitle: "Broker" }),
    )
  ).body;
  assert.equal(untouched.salaryMinor, "1800000");
  employee = untouched;
});
test("salaries must be positive, above deductions, need HR and Finance on, and are for the company admin only", async () => {
  for (const salaryMinor of ["0", "-5", "12.5", "abc"])
    await h.post(
      "hr/employees/" + employee.id,
      body({ ...fields(employee), version: employee.version, salaryMinor }),
      400,
    );
  await h.db.query(
    "UPDATE tenant.fin_salary_profiles SET deduction_minor=100000,deduction_note='Loan' WHERE company_id=$1 AND employee_id=$2",
    [owner.companyId, employee.id],
  );
  await h.post(
    "hr/employees/" + employee.id,
    body({
      ...fields(employee),
      version: employee.version,
      salaryMinor: "50000",
    }),
    400,
  );
  await modules(true, false);
  await h.post(
    "hr/employees/" + employee.id,
    body({
      ...fields(employee),
      version: employee.version,
      salaryMinor: "2000000",
    }),
    400,
  );
  await modules(true, true);
  h.state.principal = {
    ...owner,
    pool: "company_user",
    role: "hr_manager",
    roles: ["employee", "hr_manager"],
    permissions: [...owner.permissions, "hr.read", "hr.manage"],
  };
  await h.post(
    "hr/employees/" + employee.id,
    body({
      ...fields(employee),
      version: employee.version,
      salaryMinor: "2000000",
    }),
    403,
  );
  const seen = (await h.get("hr/employees?q=Salaried")).body.items[0];
  assert.equal(seen.salaryMinor, undefined);
  assert.equal((await profile(employee.id)).base, "1800000");
});
