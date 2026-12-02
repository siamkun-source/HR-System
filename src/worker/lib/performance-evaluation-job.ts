import type { D1Database } from '@cloudflare/workers-types';

/**
 * Idempotently creates the five probation checkpoints for recent hires.
 * Annual reviews are intentionally created by HR against the configured company cycle,
 * because the annual cycle date is company-wide and is not the same as each hire anniversary.
 */
export async function runPerformanceEvaluationSchedule(db: D1Database, today: string): Promise<number> {
  const { results: templates } = await db.prepare(
    "SELECT id,code FROM performance_eval_templates WHERE active=1 AND code IN ('PROBATION_7_15','PROBATION_30_60_90')",
  ).all<{ id: number; code: string }>();
  const templateIds = new Map(templates.map((t) => [t.code, t.id]));
  const first = templateIds.get('PROBATION_7_15');
  const later = templateIds.get('PROBATION_30_60_90');
  if (!first || !later) return 0;

  const fallback = await db.prepare(
    `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
     WHERE r.code IN ('hr_admin','hr_manager','super_admin') AND u.active=1
     ORDER BY CASE r.code WHEN 'hr_admin' THEN 0 WHEN 'hr_manager' THEN 1 ELSE 2 END,u.id LIMIT 1`,
  ).first<{ id: number }>();
  if (!fallback) return 0;

  const { results: employees } = await db.prepare(
    `SELECT e.id,e.company_id,e.hire_date,e.status,
       (SELECT m.user_id FROM employees m JOIN user_roles ur ON ur.user_id=m.user_id
        JOIN role_permissions rp ON rp.role_id=ur.role_id AND rp.permission='performance_evaluation.update'
        WHERE m.id=e.manager_id AND m.user_id IS NOT NULL LIMIT 1) AS manager_user_id
     FROM employees e
     WHERE e.status IN ('active','probation') AND e.hire_date<=?
       AND (e.status='probation' OR e.hire_date>=date(?,'-120 days'))`,
  ).bind(today,today).all<{ id:number; company_id:number; hire_date:string; status:string; manager_user_id:number|null }>();

  const checkpoints = [7,15,30,60,90];
  const statements: D1PreparedStatement[] = [];
  for (const employee of employees) {
    const hire = new Date(employee.hire_date + 'T00:00:00Z');
    if (Number.isNaN(hire.getTime())) continue;
    const evaluator = employee.manager_user_id ?? fallback.id;
    for (const day of checkpoints) {
      const due = new Date(hire);
      due.setUTCDate(due.getUTCDate() + day);
      const dueDate = due.toISOString().slice(0,10);
      statements.push(db.prepare(
        `INSERT OR IGNORE INTO performance_evaluations
         (employee_id,company_id,template_id,evaluation_type,checkpoint_day,due_date,evaluator_user_id,created_by)
         VALUES(?,?,?,'probation',?,?,?,?)`,
      ).bind(employee.id,employee.company_id,day<=15?first:later,day,dueDate,evaluator,evaluator));
    }
  }
  if (statements.length) await db.batch(statements);
  return statements.length;
}
