import type { Principal } from "./access.js";

/** Whose sales records a person may work with. Null means the whole company;
 * otherwise only records belonging to these users: yourself for own scope, and
 * yourself with everyone below you in the sales hierarchy for team scope.
 * Records with no owner are visible only company-wide. */
export function visibleUsers(p: Principal): string[] | null {
  if (p.scope === "own") return [p.id];
  if (p.scope === "team") return p.teamUserIds ?? [p.id];
  return null;
}
export function canSee(p: Principal, userId: string | null | undefined) {
  const ids = visibleUsers(p);
  return !ids || (!!userId && ids.includes(userId));
}
export const isRestricted = (p: Principal) => visibleUsers(p) !== null;
