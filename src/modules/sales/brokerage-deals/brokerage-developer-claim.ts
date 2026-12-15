import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import type { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { AccountingCore } from "../../finance/accounting/accounting.core.js";
import { AccountingObligationsService } from "../../finance/accounting/accounting-obligations.service.js";
import { quoteCommission } from "../../finance/accounting/accounting.schema.js";

/** A separate platform-schema connection, so callers must fetch this before
 * opening (and never from inside) a tenant transaction -- nesting the two
 * deadlocks against this harness's/driver's single serialized connection. */
export async function companyFinanceEnabled(
  db: DatabaseService,
  companyId: string,
) {
  return !!(
    await db.platform(
      async (pc) =>
        (
          await pc.query(
            "SELECT finance_enabled FROM platform.companies WHERE id=$1",
            [companyId],
          )
        ).rows[0],
    )
  )?.finance_enabled;
}

/**
 * Why a deal's finance step did not happen. Stored on the deal / commission
 * entry (finance_note) so the dashboard can say so instead of failing
 * silently. `posting_failed` and `reversal_failed` carry the finance error.
 */
export type FinanceNote =
  | "finance_not_setup"
  | "no_developer_agreement"
  | "zero_commission"
  | `posting_failed: ${string}`
  | `reversal_failed: ${string}`;

/** Runs a finance step in its own savepoint: any failure (a database error
 * or a finance rule such as a closed period) rolls back only that step, so
 * the deal or commission it belongs to still saves, and the error comes
 * back as text. Without this a failed query would abort the whole deal
 * transaction, and a rule error after an insert would leave half a record. */
async function inSavepoint<T>(
  c: PoolClient,
  name: string,
  fn: () => Promise<T>,
): Promise<{ ok: T } | { error: string }> {
  await c.query(`SAVEPOINT ${name}`);
  try {
    const ok = await fn();
    await c.query(`RELEASE SAVEPOINT ${name}`);
    return { ok };
  } catch (e) {
    await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
    return {
      error: (e instanceof Error ? e.message : String(e)).slice(0, 300),
    };
  }
}

async function financeConfigured(c: PoolClient, p: Principal) {
  return !!(
    await c.query("SELECT 1 FROM tenant.fin_settings WHERE company_id=$1", [
      p.companyId,
    ])
  ).rowCount;
}

async function today(c: PoolClient) {
  return (
    await c.query(
      `SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text AS today`,
    )
  ).rows[0].today as string;
}

/**
 * When a brokerage deal is approved as a signed contract and the company has
 * Finance, post the developer's claim from their agreement. Returns the
 * posted obligation id, or a note saying why nothing was posted. Finance is
 * off: nothing to do and no note.
 */
export async function bookDeveloperClaim(
  db: DatabaseService,
  c: PoolClient,
  p: Principal,
  deal: {
    id: string;
    developerId: string;
    unitValueMinor: string;
    developerClaimObligationId: string | null;
    /** The commission the approver entered on the deal, in basis points. */
    commissionBps?: number | null;
  },
  financeEnabled: boolean,
): Promise<{ obligationId?: string; note?: FinanceNote | null }> {
  if (deal.developerClaimObligationId || !financeEnabled) return {};
  if (!(await financeConfigured(c, p))) return { note: "finance_not_setup" };
  const result = await inSavepoint(c, "developer_claim", async () => {
    const developer = (
      await c.query(
        "SELECT name FROM tenant.brokerage_developers WHERE company_id=$1 AND id=$2",
        [p.companyId, deal.developerId],
      )
    ).rows[0];
    if (!developer) return { note: "no_developer_agreement" as const };
    let party = (
      await c.query(
        "SELECT id FROM tenant.fin_parties WHERE company_id=$1 AND kind='developer' AND reference_id=$2",
        [p.companyId, deal.developerId],
      )
    ).rows[0];
    if (!party)
      party = (
        await c.query(
          "INSERT INTO tenant.fin_parties(company_id,kind,name,reference_id) VALUES($1,'developer',$2,$3) RETURNING id",
          [p.companyId, developer.name, deal.developerId],
        )
      ).rows[0];
    const agreement = (
      await c.query(
        "SELECT * FROM tenant.fin_agreements WHERE company_id=$1 AND developer_id=$2 AND active LIMIT 1",
        [p.companyId, party.id],
      )
    ).rows[0];
    // The deal's own percentage wins; without one, the developer's agreement.
    if (!agreement && !deal.commissionBps)
      return { note: "no_developer_agreement" as const };
    const gross = deal.commissionBps
      ? String(
          (BigInt(deal.unitValueMinor) * BigInt(deal.commissionBps) + 5000n) /
            10000n,
        )
      : quoteCommission(deal.unitValueMinor, agreement);
    if (BigInt(gross) <= 0n) return { note: "zero_commission" as const };
    const dates = (
      await c.query(
        `SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text AS today,
                ((now() AT TIME ZONE 'Africa/Cairo')::date + $1 * interval '1 day')::date::text AS due`,
        [agreement?.due_days ?? 30],
      )
    ).rows[0];
    const vat =
      (
        await c.query(
          "SELECT vat_bps FROM tenant.fin_settings WHERE company_id=$1",
          [p.companyId],
        )
      ).rows[0]?.vat_bps ?? 0;
    const obligations = new AccountingObligationsService(
      new AccountingCore(db),
    );
    const row = await obligations.insert(
      c,
      p,
      {
        kind: "developer_claim",
        partyId: party.id,
        netMinor: gross,
        taxBps: vat,
        date: dates.today,
        dueDate: dates.due,
        description: "Brokerage deal commission claim",
      },
      "approved",
    );
    await obligations.posting(c, p, row);
    await c.query(
      "UPDATE tenant.brokerage_deals SET developer_claim_obligation_id=$2 WHERE company_id=$1 AND id=$3",
      [p.companyId, row.id, deal.id],
    );
    return { obligationId: row.id as string, note: null };
  });
  return "error" in result
    ? { note: `posting_failed: ${result.error}` }
    : result.ok;
}

/** Posts a person's deal commission as a payable to that employee. */
export async function postCommissionObligation(
  db: DatabaseService,
  c: PoolClient,
  p: Principal,
  userId: string,
  amountMinor: string,
  financeEnabled: boolean,
): Promise<{ obligationId?: string; note?: FinanceNote | null }> {
  if (!financeEnabled) return {};
  if (!(await financeConfigured(c, p))) return { note: "finance_not_setup" };
  const result = await inSavepoint(c, "deal_commission", async () => {
    const user = (
      await c.query(
        "SELECT name FROM tenant.users WHERE company_id=$1 AND id=$2",
        [p.companyId, userId],
      )
    ).rows[0];
    let party = (
      await c.query(
        "SELECT id FROM tenant.fin_parties WHERE company_id=$1 AND kind='employee' AND reference_id=$2",
        [p.companyId, userId],
      )
    ).rows[0];
    if (!party)
      party = (
        await c.query(
          "INSERT INTO tenant.fin_parties(company_id,kind,name,reference_id) VALUES($1,'employee',$2,$3) RETURNING id",
          [p.companyId, user.name, userId],
        )
      ).rows[0];
    const date = await today(c);
    const obligations = new AccountingObligationsService(
      new AccountingCore(db),
    );
    const row = await obligations.insert(
      c,
      p,
      {
        kind: "commission_payable",
        partyId: party.id,
        netMinor: amountMinor,
        taxBps: 0,
        date,
        dueDate: date,
        description: "Brokerage deal commission",
      },
      "approved",
    );
    await obligations.posting(c, p, row);
    return row.id as string;
  });
  return "error" in result
    ? { note: `posting_failed: ${result.error}` }
    : { obligationId: result.ok, note: null };
}

/**
 * An approved contract was cancelled (or moved back out of "contracted"):
 * undo what finance booked for it. The developer claim gets a credit note
 * for whatever is not credited yet; each posted commission is reversed --
 * the unpaid part by an adjustment back to commission expense, any part
 * already paid out as an employee recovery to collect. Returns a note when
 * the reversal could not be booked (nothing is half-reversed).
 */
export async function reverseDealFinance(
  db: DatabaseService,
  c: PoolClient,
  p: Principal,
  dealId: string,
  reason: string,
): Promise<FinanceNote | null> {
  const deal = (
    await c.query(
      "SELECT id,developer_claim_obligation_id,finance_reversed_at FROM tenant.brokerage_deals WHERE company_id=$1 AND id=$2",
      [p.companyId, dealId],
    )
  ).rows[0];
  const entries = (
    await c.query(
      "SELECT id,obligation_id FROM tenant.deal_commission_entries WHERE company_id=$1 AND deal_id=$2 AND obligation_id IS NOT NULL AND reversed_at IS NULL",
      [p.companyId, dealId],
    )
  ).rows;
  if (!deal?.developer_claim_obligation_id && !entries.length) return null;
  const core = new AccountingCore(db);
  const obligations = new AccountingObligationsService(core);
  const result = await inSavepoint(c, "deal_reversal", async () => {
    const date = await today(c);
    if (deal.developer_claim_obligation_id) {
      const claim = await core.row(
        c,
        p,
        "obligations",
        deal.developer_claim_obligation_id,
      );
      const credited = (
        await c.query(
          "SELECT coalesce(sum(net_minor),0)::text AS n FROM tenant.fin_obligations WHERE company_id=$1 AND credit_for=$2 AND status='posted'",
          [p.companyId, claim.id],
        )
      ).rows[0].n;
      const remaining = BigInt(claim.net_minor) - BigInt(credited);
      if (claim.status === "posted" && remaining > 0n) {
        const credit = await obligations.insert(
          c,
          p,
          {
            kind: "credit_note",
            partyId: claim.party_id,
            creditFor: claim.id,
            netMinor: String(remaining),
            taxBps: claim.tax_bps,
            date,
            dueDate: date,
            description: reason,
          },
          "approved",
        );
        await obligations.posting(c, p, credit);
      }
      // A later re-approval as a contract books a fresh claim.
      await c.query(
        "UPDATE tenant.brokerage_deals SET developer_claim_obligation_id=NULL WHERE company_id=$1 AND id=$2",
        [p.companyId, dealId],
      );
    }
    for (const e of entries) {
      const o = await core.row(c, p, "obligations", e.obligation_id);
      if (o.status === "posted") {
        const bal = await core.obligationBalance(c, p, o);
        const total = BigInt(o.net_minor);
        const unpaid =
          BigInt(bal.remainingMinor) < total
            ? BigInt(bal.remainingMinor)
            : total;
        const paid = total - unpaid;
        let journalId: string | undefined;
        if (unpaid > 0n)
          journalId = await core.makeJournal(c, p, {
            date,
            memo: reason,
            sourceKind: "commission_adjustment",
            sourceId: o.id,
            lines: [
              {
                accountId: await core.system(c, p, "commission_ap"),
                partyId: o.party_id,
                debitMinor: String(unpaid),
              },
              {
                accountId: await core.system(c, p, "commission_expense"),
                creditMinor: String(unpaid),
              },
            ],
          });
        if (paid > 0n) {
          const recovery = await obligations.insert(
            c,
            p,
            {
              kind: "employee_recovery",
              partyId: o.party_id,
              netMinor: String(paid),
              taxBps: 0,
              date,
              dueDate: date,
              description: reason,
            },
            "approved",
          );
          await obligations.posting(c, p, recovery);
          journalId = (await core.row(c, p, "obligations", recovery.id))
            .journal_id;
        }
        if (journalId)
          await c.query(
            "INSERT INTO tenant.fin_adjustments(company_id,obligation_id,amount_minor,journal_id,reason) VALUES($1,$2,$3,$4,$5)",
            [p.companyId, o.id, String(total), journalId, reason],
          );
      }
      await c.query(
        "UPDATE tenant.deal_commission_entries SET reversed_at=now() WHERE company_id=$1 AND id=$2",
        [p.companyId, e.id],
      );
    }
    await c.query(
      "UPDATE tenant.brokerage_deals SET finance_reversed_at=now() WHERE company_id=$1 AND id=$2",
      [p.companyId, dealId],
    );
  });
  return "error" in result ? `reversal_failed: ${result.error}` : null;
}
