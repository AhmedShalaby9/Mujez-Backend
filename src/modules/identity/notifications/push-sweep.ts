import type { DatabaseService } from "../../../infrastructure/database/database.service.js";
import type {
  FcmClient,
  PushMessage,
} from "../../../infrastructure/push/fcm.client.js";

/** Notification kinds that also go to the phone. Everything else stays in
 * the bell only. */
export const PUSH_KINDS = new Set([
  "lead.assigned",
  "lead.status_changed_by_other",
  "lead.commented",
  "task.assigned",
  "cold_calls.assigned",
  "cold_call.commented",
  "cold_call.callback_due",
  "brokerage.deal.created",
  "brokerage.deal.updated",
  "brokerage.deal.approved",
  "brokerage.deal.rejected",
  "leave.requested",
  "leave.decided",
  "advance.requested",
  "advance.decided",
  "push.test",
]);

const HEADINGS: Record<string, [string, string]> = {
  "lead.assigned": ["New lead", "عميل جديد"],
  "lead.status_changed_by_other": ["Lead status changed", "تغيرت حالة العميل"],
  "lead.commented": ["New comment", "تعليق جديد"],
  "task.assigned": ["New task", "مهمة جديدة"],
  "cold_calls.assigned": ["Cold calls", "كولد كولز"],
  "cold_call.commented": ["New comment", "تعليق جديد"],
  "cold_call.callback_due": ["Callback due", "موعد معاودة"],
  "brokerage.deal.created": ["Deals", "الصفقات"],
  "brokerage.deal.updated": ["Deals", "الصفقات"],
  "brokerage.deal.approved": ["Deal approved", "تمت الموافقة على الصفقة"],
  "brokerage.deal.rejected": ["Deal rejected", "تم رفض الصفقة"],
  "leave.requested": ["Leave request", "طلب إجازة"],
  "leave.decided": ["Your leave", "إجازتك"],
  "advance.requested": ["Salary advance", "سلفة"],
  "advance.decided": ["Your salary advance", "سلفتك"],
  "push.test": ["Mujez", "موجز"],
};

/** Mujez's own sales team (platform.sales_notifications); all of them go to the phone. */
const SALES_HEADINGS: Record<string, [string, string]> = {
  "sales.lead.assigned": ["New lead", "عميل جديد"],
  "sales.lead.website": ["New demo request", "طلب ديمو جديد"],
  "sales.lead.stage_changed": ["Lead stage changed", "تغيرت مرحلة العميل"],
  "sales.lead.commented": ["New comment", "تعليق جديد"],
  "sales.task.assigned": ["New task", "مهمة جديدة"],
  "sales.activity.booked": ["New booking", "موعد جديد"],
  "sales.activity.soon": ["Starting soon", "قرّب الموعد"],
  "sales.task.due": ["Tasks for today", "مهام النهارده"],
  "sales.task.overdue": ["Overdue tasks", "مهام متأخرة"],
  "push.test": ["Mujez", "موجز"],
};

/** Reminds the owner 15 minutes before a call, meeting or demo, once per start time. */
export async function queueSalesReminders(db: DatabaseService) {
  return db.platform(async (c) => {
    const r = await c.query(
      `INSERT INTO platform.sales_notifications(user_id,event_id,kind,title,route)
       SELECT a.owner_user_id,md5(a.id::text||a.starts_at::text)::uuid,'sales.activity.soon',
         left(initcap(replace(a.kind,'_','-'))||' with '||l.full_name||' at '||to_char(a.starts_at AT TIME ZONE 'Africa/Cairo','HH24:MI')||' · '||a.title,300),
         '/admin/sales-calendar'
       FROM platform.sales_activities a JOIN platform.sales_leads l ON l.id=a.lead_id
       JOIN platform.users u ON u.id=a.owner_user_id AND u.status='active'
       WHERE a.done_at IS NULL AND a.cancelled_at IS NULL AND a.starts_at>now() AND a.starts_at<=now()+interval '15 minutes'
       ON CONFLICT DO NOTHING`,
    );
    return r.rowCount ?? 0;
  });
}

/**
 * Once a day from 9:00 Cairo time: each person hears about their open tasks due today,
 * and separately about the ones already overdue. `now` is for tests.
 */
export async function queueSalesTaskReminders(db: DatabaseService, now?: Date) {
  return db.platform(async (c) => {
    const r = await c.query(
      `WITH d AS (SELECT (COALESCE($1::timestamptz,now()) AT TIME ZONE 'Africa/Cairo') AS t),
       x AS (
         SELECT t.assignee_user_id AS u, CASE WHEN t.due_date=(SELECT t::date FROM d) THEN 'due' ELSE 'overdue' END AS k,
           count(*)::int AS n, string_agg(t.title, ', ' ORDER BY t.due_date, t.created_at) AS titles
         FROM platform.sales_tasks t JOIN platform.users u ON u.id=t.assignee_user_id AND u.status='active'
         WHERE t.status='open' AND t.due_date<=(SELECT t::date FROM d)
         GROUP BY 1,2)
       INSERT INTO platform.sales_notifications(user_id,event_id,kind,title,route,created_at)
       SELECT x.u, md5(x.u::text||(SELECT t::date FROM d)::text||x.k)::uuid, 'sales.task.'||x.k,
         left(CASE
           WHEN x.k='due' AND x.n=1 THEN 'Due today: '||x.titles
           WHEN x.k='due' THEN x.n||' tasks due today: '||x.titles
           WHEN x.n=1 THEN 'Overdue: '||x.titles
           ELSE x.n||' overdue tasks: '||x.titles END,300),
         '/admin/sales-tasks', COALESCE($1::timestamptz,now())
       FROM x WHERE extract(hour FROM (SELECT t FROM d))>=9
       ON CONFLICT DO NOTHING`,
      [now ?? null],
    );
    return r.rowCount ?? 0;
  });
}

/** Sends the sales team's queued notifications. Without Firebase the queue is cleared. */
export async function runSalesPushSweep(db: DatabaseService, fcm: FcmClient | null) {
  let sent = 0,
    removed = 0;
  const work = await db.platform(async (c) => {
    const rows = (
      await c.query(
        `UPDATE platform.sales_notifications n SET pushed_at=now()
         WHERE n.id IN (SELECT id FROM platform.sales_notifications WHERE pushed_at IS NULL ORDER BY created_at LIMIT 200 FOR UPDATE SKIP LOCKED)
         RETURNING n.id,n.user_id,n.kind,n.title,n.route,n.created_at>now()-make_interval(mins=>$1) AS fresh`,
        [MAX_AGE_MINUTES],
      )
    ).rows as Array<{ id: string; user_id: string; kind: string; title: string; route: string; fresh: boolean }>;
    const wanted = rows.filter((r) => r.fresh);
    if (!fcm || !wanted.length) return [];
    const devices = (
      await c.query("SELECT user_id,token,lang FROM platform.sales_push_devices WHERE user_id=ANY($1::uuid[])", [
        [...new Set(wanted.map((r) => r.user_id))],
      ])
    ).rows as Array<{ user_id: string; token: string; lang: string }>;
    return wanted.flatMap((n) =>
      devices
        .filter((d) => d.user_id === n.user_id)
        .map((d) => {
          const [en, ar] = SALES_HEADINGS[n.kind] ?? ["Mujez", "موجز"];
          const message: PushMessage = {
            title: d.lang === "ar" ? ar : en,
            body: n.title,
            data: { notificationId: n.id, kind: n.kind, route: n.route },
          };
          return { token: d.token, message };
        }),
    );
  });
  const invalid: string[] = [];
  for (const w of work) {
    try {
      const r = await fcm!.send(w.token, w.message);
      if (r === "sent") sent++;
      else if (r === "invalid_token") invalid.push(w.token);
    } catch {
      // Not retried, as for company pushes.
    }
  }
  if (invalid.length)
    removed = await db.platform(
      async (c) => (await c.query("DELETE FROM platform.sales_push_devices WHERE token=ANY($1::text[])", [invalid])).rowCount ?? 0,
    );
  return { sent, removed };
}

/** Older than this, a queued notification is not pushed any more. */
const MAX_AGE_MINUTES = 60;

/** Turns due cold-call callbacks into notifications for their owners, once
 * per callback time. */
export async function queueCallbacksDue(db: DatabaseService) {
  const companies = await db.platform(
    async (c) =>
      (
        await c.query(
          "SELECT company_id FROM platform.cold_callback_due_companies LIMIT 500",
        )
      ).rows as { company_id: string }[],
  );
  let queued = 0;
  for (const { company_id } of companies)
    queued += await db.tenant(company_id, async (c) => {
      const r = await c.query(
        `INSERT INTO tenant.notifications(company_id,user_id,event_id,kind,required_permission,title,route)
         SELECT cc.company_id,cc.owner_user_id,md5(cc.id::text||cc.follow_up_at::text)::uuid,'cold_call.callback_due','leads.read',
           left('Time to call back '||cc.name||' · '||cc.phone,300),'/company/cold-calls'
         FROM tenant.cold_calls cc JOIN tenant.users u ON u.company_id=cc.company_id AND u.id=cc.owner_user_id AND u.status='active' AND u.deleted_at IS NULL
         WHERE cc.company_id=$1 AND cc.follow_up_at<=now() AND cc.follow_up_at>now()-interval '1 day'
           AND cc.lead_id IS NULL AND cc.pipeline_status IS NULL
         ON CONFLICT DO NOTHING`,
        [company_id],
      );
      return r.rowCount ?? 0;
    });
  return queued;
}

/** Sends the queued notifications to the recipients' phones. Without Firebase
 * configured the queue is simply cleared. */
export async function runPushSweep(
  db: DatabaseService,
  fcm: FcmClient | null,
  stopping = () => false,
) {
  let sent = 0,
    skipped = 0,
    removed = 0;
  const companies = await db.platform(
    async (c) =>
      (
        await c.query(
          "SELECT company_id FROM platform.push_pending_companies LIMIT 500",
        )
      ).rows as { company_id: string }[],
  );
  for (const { company_id } of companies) {
    if (stopping()) break;
    const work = await db.tenant(company_id, async (c) => {
      const rows = (
        await c.query(
          `UPDATE tenant.notifications n SET pushed_at=now()
           WHERE n.id IN (SELECT id FROM tenant.notifications WHERE company_id=$1 AND pushed_at IS NULL ORDER BY created_at LIMIT 200 FOR UPDATE SKIP LOCKED)
           RETURNING n.id,n.user_id,n.kind,n.title,n.route,n.created_at>now()-make_interval(mins=>$2) AS fresh`,
          [company_id, MAX_AGE_MINUTES],
        )
      ).rows as Array<{
        id: string;
        user_id: string;
        kind: string;
        title: string;
        route: string;
        fresh: boolean;
      }>;
      const wanted = rows.filter((r) => r.fresh && PUSH_KINDS.has(r.kind));
      skipped += rows.length - wanted.length;
      if (!fcm || !wanted.length) return [];
      const devices = (
        await c.query(
          "SELECT user_id,token,lang FROM tenant.push_devices WHERE company_id=$1 AND user_id=ANY($2::uuid[])",
          [company_id, [...new Set(wanted.map((r) => r.user_id))]],
        )
      ).rows as Array<{ user_id: string; token: string; lang: string }>;
      return wanted.flatMap((n) =>
        devices
          .filter((d) => d.user_id === n.user_id)
          .map((d) => {
            const [en, ar] = HEADINGS[n.kind] ?? ["Mujez", "موجز"];
            const message: PushMessage = {
              title: d.lang === "ar" ? ar : en,
              body: n.title,
              data: { notificationId: n.id, kind: n.kind, route: n.route },
            };
            return { token: d.token, message };
          }),
      );
    });
    const invalid: string[] = [];
    for (const w of work) {
      try {
        const r = await fcm!.send(w.token, w.message);
        if (r === "sent") sent++;
        else if (r === "invalid_token") invalid.push(w.token);
      } catch {
        // A failed send is not retried: a late push is worse than none.
      }
    }
    if (invalid.length)
      removed += await db.tenant(
        company_id,
        async (c) =>
          (
            await c.query(
              "DELETE FROM tenant.push_devices WHERE company_id=$1 AND token=ANY($2::text[])",
              [company_id, invalid],
            )
          ).rowCount ?? 0,
      );
  }
  return { sent, skipped, removed };
}
