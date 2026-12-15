import { SetMetadata } from "@nestjs/common";
export const ACCESS = "mujez:access";
export type Pool = "company_admin" | "company_user" | "platform";
export type Access = { public: true } | { pools: Pool[]; permission?: string };
export const Public = () =>
  SetMetadata(ACCESS, { public: true } satisfies Access);
/** `permission` may list alternatives as "a|b": any one of them is enough. */
export const RequireAccess = (pools: Pool[], permission?: string) =>
  SetMetadata(ACCESS, { pools, permission } satisfies Access);
export interface Principal {
  id: string;
  subject: string;
  pool: Pool;
  companyId?: string;
  name: string;
  email: string;
  role: string;
  /** All assigned roles; role is the backwards-compatible primary role. */
  roles?: string[];
  rolesVersion?: number;
  permissions: string[];
  company?: { type?: string };
  scope: "own" | "team" | "company" | "platform";
  teamId?: string;
  /** Team scope: the people whose sales records this user may work with. */
  teamUserIds?: string[];
  mustChangePassword?: boolean;
  roleName?: { en: string; ar: string };
  /** Present only when this principal is a platform admin inside a controlled workspace session. */
  workspace?: {
    sessionId: string;
    mode: "read" | "manage";
    reason: string | null;
    startedAt: string;
    manageExpiresAt: string | null;
    platformUserName: string;
    platformRoleName?: { en: string; ar: string };
    company: {
      id: string;
      uuid: string;
      type?: string;
      slug: string;
      name: { en: string; ar: string };
      status: string;
    };
  };
}
