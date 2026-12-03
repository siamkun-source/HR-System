/**
 * Daily probation evaluation schedule (both cron triggers; idempotent).
 *
 * - Creates the 7/15/30/60/90-day checkpoints for employees whose status is `probation` and who were hired at most
 *   120 days ago (day N = hire date + N − 1; the hire date is day 1). The unique index (employee, checkpoint) of
 *   non-cancelled rows makes a rerun a no-op, so no checkpoint is ever created twice. A checkpoint that exists in any
 *   status, cancelled included, is never created again by the job: a cancellation by HR (or by the job) is final for
 *   the schedule; HR can still create that checkpoint again by hand.
 * - Evaluator: the direct supervisor's active account, else the first active HR Staff / HR Manager account whose
 *   company scope covers the employee (employees.all, or an employee record of the same company).
 * - Cancels draft (never submitted) evaluations that can no longer happen: the employee resigned or was terminated,
 *   or the employee is no longer on probation and the checkpoint is still in the future. Submitted, approved and
 *   completed evaluations are never touched.
 * Annual reviews are created by HR or the supervisor for the company cycle, not by this job.
 */
import { PROBATION_CHECKPOINTS, probationDueDate } from '../../shared/performance';
import { addDays } from '../../shared/payroll';

export interface PerformanceScheduleResult { created: number; cancelled: number; skippedNoEvaluator: number }

export async function runPerformanceEvaluationSchedule(db: D1Database, today: string): Promise<PerformanceScheduleResult> {
  const { results: templates } = await db.prepare(
    "SELECT id, code FROM performance_eval_templates WHERE active = 1 AND code IN ('PROBATION_7_15', 'PROBATION_30_60_90')",
  ).all<{ id: number; code: string }>();
  const byCode = new Map(templates.map((t) => [t.code, t.id]));
  const early = byCode.get('PROBATION_7_15');
  const later = byCode.get('PROBATION_30_60_90');

  const cancelled = await db.prepare(
    `UPDATE performance_evaluations SET status = 'cancelled', version = version + 1, updated_at = datetime('now'),
       cancel_reason = CASE WHEN (SELECT status FROM employees WHERE id = performance_evaluations.employee_id) IN ('resigned', 'terminated')
         THEN 'ยกเลิกอัตโนมัติ: พนักงานพ้นสภาพ' ELSE 'ยกเลิกอัตโนมัติ: พนักงานไม่อยู่ในสถานะทดลองงานแล้ว' END
     WHERE evaluation_type = 'probation' AND status = 'draft' AND round = 0 AND (
       employee_id IN (SELECT id FROM employees WHERE status IN ('resigned', 'terminated'))
       OR (due_date > ? AND employee_id IN (SELECT id FROM employees WHERE status <> 'probation')))`,
  ).bind(today).run();

  let created = 0;
  let skippedNoEvaluator = 0;
  if (early && later) {
    // fallback evaluator per company: an active HR Staff / HR Manager account whose company scope covers the employee
    // (organisation-wide employees.all, or linked to an employee of that company), so no evaluation crosses companies
    const fallbackByCompany = new Map<number, { id: number } | null>();
    const fallbackFor = async (companyId: number) => {
      if (!fallbackByCompany.has(companyId)) {
        fallbackByCompany.set(companyId, await db.prepare(
          `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
           WHERE r.code IN ('hr_staff', 'hr_manager') AND u.active = 1
             AND (EXISTS (SELECT 1 FROM user_roles ur2 JOIN role_permissions rp ON rp.role_id = ur2.role_id
                          WHERE ur2.user_id = u.id AND rp.permission IN ('*', 'employees.*', '*.all', 'employees.all'))
                  OR EXISTS (SELECT 1 FROM employees me WHERE me.user_id = u.id AND me.company_id = ?))
           ORDER BY CASE r.code WHEN 'hr_staff' THEN 0 ELSE 1 END, u.id LIMIT 1`,
        ).bind(companyId).first<{ id: number }>());
      }
      return fallbackByCompany.get(companyId) ?? null;
    };
    const { results: employees } = await db.prepare(
      `SELECT e.id, e.company_id, e.hire_date, e.user_id, su.id AS supervisor_user_id
       FROM employees e
       LEFT JOIN employees sup ON sup.id = e.manager_id
       LEFT JOIN users su ON su.id = sup.user_id AND su.active = 1
       WHERE e.status = 'probation' AND e.hire_date <= ? AND e.hire_date >= ?`,
    ).bind(today, addDays(today, -119)).all<{ id: number; company_id: number; hire_date: string; user_id: number | null; supervisor_user_id: number | null }>();

    const statements: D1PreparedStatement[] = [];
    for (const e of employees) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(e.hire_date)) continue;
      const fallback = await fallbackFor(e.company_id);
      const candidate = e.supervisor_user_id ?? fallback?.id ?? null;
      const evaluator = candidate !== null && candidate !== e.user_id ? candidate : (fallback && fallback.id !== e.user_id ? fallback.id : null);
      if (evaluator === null) {
        skippedNoEvaluator++;
        continue;
      }
      for (const day of PROBATION_CHECKPOINTS) {
        statements.push(db.prepare(
          `INSERT INTO performance_evaluations (employee_id, company_id, template_id, evaluation_type, checkpoint_day, due_date, evaluator_user_id)
           SELECT ?, ?, ?, 'probation', ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM performance_evaluations WHERE employee_id = ? AND evaluation_type = 'probation' AND checkpoint_day = ?)`,
        ).bind(e.id, e.company_id, day <= 15 ? early : later, day, probationDueDate(e.hire_date, day), evaluator, e.id, day));
      }
    }
    for (let i = 0; i < statements.length; i += 50) {
      const res = await db.batch(statements.slice(i, i + 50));
      created += res.reduce((a, r) => a + (r.meta.changes ?? 0), 0);
    }
  }
  const result = { created, cancelled: cancelled.meta.changes ?? 0, skippedNoEvaluator };
  if (result.created || result.cancelled || result.skippedNoEvaluator) {
    await db.prepare("INSERT INTO audit_logs (user_id, username, action, entity, details) VALUES (NULL, 'system', 'performance_evaluation.schedule', 'performance_evaluation', ?)")
      .bind(JSON.stringify({ today, ...result })).run();
  }
  return result;
}
