import type { Principal } from "./access.js";

/**
 * Finance staff (an accountant or finance manager with finance.read) read the
 * company's brokerage deals and deal commissions, which Finance books from,
 * without being able to change them.
 */
export function financeReader(p: Principal) {
  return (
    p.pool === "company_user" &&
    !p.workspace &&
    (p.roles ?? [p.role]).some(
      (r) => r === "accountant" || r === "finance_manager",
    ) &&
    p.permissions.includes("finance.read")
  );
}
/** Reading through Finance (no sales permission of their own). */
export const readsThroughFinance = (p: Principal) =>
  financeReader(p) && !p.permissions.includes("leads.read");
/** Who finance staff read sales records as: the whole company. */
export function readAs(p: Principal): Principal {
  return readsThroughFinance(p)
    ? { ...p, scope: "company", teamUserIds: undefined }
    : p;
}
