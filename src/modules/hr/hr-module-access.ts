import { ForbiddenException } from "@nestjs/common";
import type { DatabaseService } from "../../infrastructure/database/database.service.js";

/** Check persisted company configuration, never client roles or cached session flags. */
export async function requireHrModule(db: DatabaseService, companyId: string) {
  const enabled = await db.platform(
    async (c) =>
      (
        await c.query("SELECT hr_enabled FROM platform.companies WHERE id=$1", [
          companyId,
        ])
      ).rows[0]?.hr_enabled,
  );
  if (!enabled)
    throw new ForbiddenException({
      code: "hr_module_disabled",
      message: "The HR module is disabled for this company",
    });
}

/**
 * Attendance runs with the HR module or on its own. With the Attendance
 * module every active company user records their own attendance and the
 * company admin manages it, without HR roles.
 */
export async function requireAttendanceModule(
  db: DatabaseService,
  companyId: string,
) {
  const row = await db.platform(
    async (c) =>
      (
        await c.query(
          "SELECT hr_enabled,attendance_enabled FROM platform.companies WHERE id=$1",
          [companyId],
        )
      ).rows[0],
  );
  if (!row?.hr_enabled && !row?.attendance_enabled)
    throw new ForbiddenException({
      code: "attendance_module_disabled",
      message: "Attendance is disabled for this company",
    });
  return {
    hr: !!row.hr_enabled,
    attendance: !!row.attendance_enabled,
  };
}
