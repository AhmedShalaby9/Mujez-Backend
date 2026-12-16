import type { PoolClient } from "pg";

/** Cold-call numbers for the company analytics, per person and per team.
 *
 * Workload (assigned, called, not called yet, callbacks due) is the current
 * open queue of each current owner. Period figures (received, pulled, calls,
 * reached, interested, converted) count what happened in the selected Cairo
 * days: calls and conversions credit the person who did them; received and
 * pulled credit the person the cold calls went to. */
export const COLD_FIELDS = [
  "assigned",
  "actioned",
  "untouched",
  "callbacksDue",
  "received",
  "pulled",
  "pulls",
  "calls",
  "reached",
  "interested",
  "converted",
] as const;
export type ColdField = (typeof COLD_FIELDS)[number];
export type ColdRow = Record<ColdField, number>;
export const emptyCold = (): ColdRow =>
  Object.fromEntries(COLD_FIELDS.map((k) => [k, 0])) as ColdRow;
export function sumCold(rows: ColdRow[]) {
  const t = emptyCold();
  for (const r of rows) for (const k of COLD_FIELDS) t[k] += r[k];
  return t;
}
/** Share of the current queue that has been worked on, as "12.5". */
export const actionRate = (r: ColdRow) =>
  r.assigned ? ((r.actioned * 100) / r.assigned).toFixed(1) : "0";

const FROM = "($2::date::timestamp AT TIME ZONE 'Africa/Cairo')";
const TO = "(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')";
export const COLD_OPEN =
  "cc.lead_id IS NULL AND cc.returned_at IS NULL AND coalesce(cc.outcome,'') NOT IN ('not_interested','wrong_number','closed_outside') AND coalesce(cc.pipeline_status,'') NOT IN ('closed_outside','wrong_number','non_potential')";
export const COLD_TOUCHED =
  "(cc.last_called_at IS NOT NULL OR cc.outcome IS NOT NULL OR cc.pipeline_status IS NOT NULL OR cc.follow_up_at IS NOT NULL)";

export async function coldCallStats(
  c: PoolClient,
  companyId: string,
  since: string,
  today: string,
) {
  const args = [companyId, since, today];
  const queue = (
    await c.query(
      `SELECT cc.owner_user_id AS id,count(*)::int AS assigned,
        count(*) FILTER(WHERE ${COLD_TOUCHED})::int AS actioned,
        count(*) FILTER(WHERE NOT ${COLD_TOUCHED})::int AS untouched,
        count(*) FILTER(WHERE cc.follow_up_at<=now())::int AS "callbacksDue"
       FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.owner_user_id IS NOT NULL AND ${COLD_OPEN}
       GROUP BY cc.owner_user_id`,
      [companyId],
    )
  ).rows;
  const work = (
    await c.query(
      `SELECT actor_id AS id,count(*) FILTER(WHERE kind='call')::int AS calls,
        count(*) FILTER(WHERE kind='call' AND outcome IN ('answered','whatsapp','interested','callback','not_interested','closed_outside'))::int AS reached,
        count(*) FILTER(WHERE kind='call' AND outcome='interested')::int AS interested,
        count(*) FILTER(WHERE kind='converted' OR (kind='pipeline_status' AND coalesce(details->>'from','')=''))::int AS converted
       FROM tenant.cold_call_activities WHERE company_id=$1 AND actor_id IS NOT NULL
        AND kind IN ('call','converted','pipeline_status') AND created_at>=${FROM} AND created_at<${TO}
       GROUP BY actor_id`,
      args,
    )
  ).rows;
  const received = (
    await c.query(
      `SELECT (details->>'ownerId')::uuid AS id,count(DISTINCT cold_call_id)::int AS received
       FROM tenant.cold_call_activities WHERE company_id=$1 AND kind='assigned'
        AND details->>'ownerId' ~ '^[0-9a-f-]{36}$' AND created_at>=${FROM} AND created_at<${TO}
       GROUP BY 1`,
      args,
    )
  ).rows;
  const pulls = (
    await c.query(
      `SELECT user_id AS id,count(*)::int AS pulls,coalesce(sum(cardinality(cold_call_ids)),0)::int AS pulled
       FROM tenant.cold_call_pulls WHERE company_id=$1 AND created_at>=${FROM} AND created_at<${TO}
       GROUP BY user_id`,
      args,
    )
  ).rows;
  const company = (
    await c.query(
      `SELECT count(*) FILTER(WHERE ${COLD_OPEN})::int AS open,
        count(*) FILTER(WHERE ${COLD_OPEN.replace("cc.returned_at IS NULL", "true")} AND (cc.owner_user_id IS NULL OR cc.returned_at IS NOT NULL))::int AS waiting,
        count(*) FILTER(WHERE cc.created_at>=${FROM} AND cc.created_at<${TO})::int AS added,
        (SELECT coalesce(bool_or(pull_enabled),false) FROM tenant.cold_call_settings WHERE company_id=$1) AS "pullEnabled"
       FROM tenant.cold_calls cc WHERE cc.company_id=$1`,
      args,
    )
  ).rows[0];
  const ids = new Set<string>(
    [...queue, ...work, ...received, ...pulls].map((r) => r.id),
  );
  const byUser = new Map<string, ColdRow>();
  for (const id of ids)
    byUser.set(id, {
      ...emptyCold(),
      ...queue.find((r) => r.id === id),
      ...work.find((r) => r.id === id),
      ...received.find((r) => r.id === id),
      ...pulls.find((r) => r.id === id),
    });
  for (const r of byUser.values()) delete (r as any).id;
  return {
    byUser,
    open: company.open as number,
    waiting: company.waiting as number,
    added: company.added as number,
    pullEnabled: !!company.pullEnabled,
  };
}
