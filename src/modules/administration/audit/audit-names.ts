import type { PoolClient } from "pg";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Records an audit entry may refer to, with the column that names each. */
const NAMED: ReadonlyArray<[table: string, name: string]> = [
  ["users", "name"],
  ["leads", "name->>'en'"],
  ["contacts", "name->>'en'"],
  ["tasks", "title->>'en'"],
  ["teams", "name"],
  ["projects", "name->>'en'"],
  ["brokerage_developers", "name"],
  ["brokerage_deals", "client_name"],
  ["cold_calls", "name"],
  ["contracts", "title->>'en'"],
  ["documents", "title"],
  ["units", "code"],
  ["office_clients", "name"],
  ["office_properties", "title"],
];

function collect(value: unknown, into: Set<string>, depth = 0) {
  if (depth > 6) return;
  if (typeof value === "string") {
    if (UUID.test(value)) into.add(value.toLowerCase());
  } else if (value && typeof value === "object")
    for (const inner of Object.values(value)) collect(inner, into, depth + 1);
}

/** Display names for the ids found in audit rows, within one company. */
export async function auditNames(
  c: PoolClient,
  companyId: string,
  rows: any[],
): Promise<Record<string, string>> {
  const ids = new Set<string>();
  for (const row of rows)
    collect([row.resource_id, row.before, row.after], ids);
  if (!ids.size) return {};
  const found = (
    await c.query(
      NAMED.map(
        ([table, name]) =>
          `SELECT id,${name} AS name FROM tenant.${table} WHERE company_id=$1 AND id=ANY($2::uuid[])`,
      ).join(" UNION ALL "),
      [companyId, [...ids].slice(0, 2000)],
    )
  ).rows;
  return Object.fromEntries(
    found.filter((r) => r.name).map((r) => [r.id, r.name]),
  );
}
