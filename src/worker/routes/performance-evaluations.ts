/**
 * Employee performance evaluation API (probation checkpoints and the annual review). Rules: src/shared/performance.ts.
 *
 * Access is decided per evaluation on the server, never by hidden buttons:
 * - HR (performance_evaluation.manage) and the Managing Director role see every evaluation;
 * - the direct supervisor and the department manager (the supervisor's supervisor) see their reports' evaluations;
 * - the assigned evaluator and every approver of a step see that evaluation;
 * - the evaluated employee sees their own evaluation only once it is approved, and never edits or approves it.
 * Every state change is guarded by the evaluation's version inside one D1 batch (a transaction), so a concurrent
 * edit, submission or decision changes nothing and returns 409.
 */
import { Hono } from 'hono';
import type { AppEnv, AuthUser } from '../env';
import { can, currentUser, requireAuth, requirePerm, requireSuperAdmin } from '../auth';
import { audit, notify } from '../lib/audit';
import { DATE_RE, badRequest, conflict, forbidden, intParam, notFound, readJson, str } from '../lib/http';
import { bangkokNow } from '../lib/time';
import { runPerformanceEvaluationSchedule } from '../lib/performance-evaluation-job';
import {
  EDITABLE_STATUSES,
  KPI_COMPONENTS,
  STEP_LABELS,
  STEP_ROLE,
  annualScore,
  approvalSteps,
  bandFor,
  isProbationCheckpoint,
  normaliseBands,
  parseWeights,
  probationResult,
  scorePercent,
  type AnnualBreakdown,
  type ApprovalStep,
  type EvaluationStatus,
  type KpiComponent,
  type PolicyBand,
} from '../../shared/performance';

export const performanceEvaluationRoutes = new Hono<AppEnv>();
performanceEvaluationRoutes.use('*', requireAuth);
// The module itself needs the permission behind its menu entry (employee role: view; HR: manage); per-row access is decided below.
performanceEvaluationRoutes.use('*', requirePerm('performance_evaluation.view', 'performance_evaluation.manage'));

type Body = Record<string, unknown>;

interface EvalRow {
  id: number;
  employee_id: number;
  company_id: number;
  template_id: number;
  evaluation_type: 'probation' | 'annual';
  checkpoint_day: number | null;
  cycle_year: number | null;
  due_date: string;
  status: EvaluationStatus;
  round: number;
  version: number;
  evaluator_user_id: number;
  submitted_by: number | null;
  submitted_at: string | null;
  kpi_json: string | null;
  performance_percent: number | null;
  total_score: number | null;
  breakdown_json: string | null;
  grade: string | null;
  result: string | null;
  probation_decision: 'pass' | 'extend' | 'fail' | null;
  probation_extend_days: number | null;
  strengths: string | null;
  improvements: string | null;
  recommendation: string | null;
  comment: string | null;
  employee_comment: string | null;
  salary_policy_id: number | null;
  salary_adjustment_type: 'percent' | 'amount' | null;
  salary_adjustment_value: number | null;
  cancel_reason: string | null;
  created_at: string;
  updated_at: string;
  emp_code: string;
  first_name: string;
  last_name: string;
  employee_user_id: number | null;
  employee_status: string;
  department_id: number | null;
  supervisor_employee_id: number | null;
  supervisor_user_id: number | null;
  dept_manager_user_id: number | null;
  company_name: string;
  template_code: string;
  template_name: string;
  score_scale_json: string;
  pass_percent: number;
  excellent_percent: number | null;
  weights_json: string | null;
}
interface ApprovalRow {
  id: number;
  round: number;
  step: number;
  step_code: ApprovalStep;
  approver_user_id: number | null;
  role_code: string | null;
  decision: 'pending' | 'approved' | 'rejected' | 'skipped';
  actor_user_id: number | null;
  comment: string | null;
  decided_at: string | null;
}
interface CriterionRow { id: number; category: string; criterion: string; sort_order: number }

const SALARY_FIELDS = ['salary_policy_id', 'salary_adjustment_type', 'salary_adjustment_value'] as const;
const SIGNATURE_TYPES = ['evaluator', 'supervisor', 'department_manager', 'hr', 'md', 'employee_ack'] as const;
type SignatureType = (typeof SIGNATURE_TYPES)[number];

const isHr = (u: AuthUser) => can(u, 'performance_evaluation.manage');
const isMd = (u: AuthUser) => u.roles.includes('managing_director');

/**
 * Company scope of the organisation-wide (HR / MD) access. As everywhere in this system the role is the job function
 * and company scope is a separate grant: employees.all = every company, otherwise the user's own company only.
 * Person-based access (supervisor, department manager, evaluator, assigned approver, the employee) is not limited by it.
 */
interface Scope { all: boolean; companyId: number | null }
async function scopeOf(db: D1Database, u: AuthUser): Promise<Scope> {
  if (can(u, 'employees.all')) return { all: true, companyId: null };
  const own = u.employeeId === null ? null : await db.prepare('SELECT company_id FROM employees WHERE id = ?').bind(u.employeeId).first<{ company_id: number }>();
  return { all: false, companyId: own?.company_id ?? null };
}
const inScope = (s: Scope, companyId: number) => s.all || s.companyId === companyId;
const hrFor = (u: AuthUser, s: Scope, companyId: number) => isHr(u) && inScope(s, companyId);
const mdFor = (u: AuthUser, s: Scope, companyId: number) => isMd(u) && inScope(s, companyId);
const isSelf = (u: AuthUser, row: Pick<EvalRow, 'employee_id' | 'employee_user_id'>) =>
  (u.employeeId !== null && u.employeeId === row.employee_id) || (row.employee_user_id !== null && row.employee_user_id === u.id);
const isEditable = (s: EvaluationStatus) => (EDITABLE_STATUSES as readonly string[]).includes(s);

function num(v: unknown, label: string, min: number, max: number, integer = false): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw badRequest(`${label} ไม่ถูกต้อง (${min}–${max})`);
  return n;
}
const parseScale = (json: string) => JSON.parse(json) as number[];

const EVAL_SQL = `SELECT v.*, e.emp_code, e.first_name, e.last_name, e.user_id AS employee_user_id, e.status AS employee_status,
    e.department_id, e.manager_id AS supervisor_employee_id, su.id AS supervisor_user_id, du.id AS dept_manager_user_id,
    c.name AS company_name, t.code AS template_code, t.name AS template_name, t.score_scale_json, t.pass_percent,
    t.excellent_percent, t.weights_json
  FROM performance_evaluations v
  JOIN employees e ON e.id = v.employee_id
  JOIN companies c ON c.id = v.company_id
  JOIN performance_eval_templates t ON t.id = v.template_id
  LEFT JOIN employees sup ON sup.id = e.manager_id
  LEFT JOIN users su ON su.id = sup.user_id AND su.active = 1
  LEFT JOIN employees dm ON dm.id = sup.manager_id
  LEFT JOIN users du ON du.id = dm.user_id AND du.active = 1`;

async function loadEvaluation(db: D1Database, id: number): Promise<EvalRow> {
  const row = await db.prepare(`${EVAL_SQL} WHERE v.id = ?`).bind(id).first<EvalRow>();
  if (!row) throw notFound('ไม่พบแบบประเมิน');
  return row;
}
async function approvalsOf(db: D1Database, id: number): Promise<ApprovalRow[]> {
  const { results } = await db.prepare(`SELECT id, round, step, step_code, approver_user_id, role_code, decision, actor_user_id, comment, decided_at
    FROM performance_eval_approvals WHERE evaluation_id = ? ORDER BY round, step`).bind(id).all<ApprovalRow>();
  return results;
}
const pendingStep = (row: EvalRow, approvals: ApprovalRow[]) =>
  approvals.filter((a) => a.round === row.round && a.decision === 'pending').sort((a, b) => a.step - b.step)[0] ?? null;

interface Access { view: boolean; edit: boolean; cancel: boolean; decide: boolean; sign: SignatureType[]; seeSalary: boolean }

/** What the user may do with this evaluation. A 404 (not 403) is returned for evaluations outside the user's scope. */
function accessOf(u: AuthUser, scope: Scope, row: EvalRow, approvals: ApprovalRow[]): Access {
  const self = isSelf(u, row);
  const hr = hrFor(u, scope, row.company_id);
  const md = mdFor(u, scope, row.company_id);
  const supervisor = row.supervisor_user_id === u.id;
  const deptManager = row.dept_manager_user_id === u.id;
  const evaluator = row.evaluator_user_id === u.id;
  const approver = approvals.some((a) => a.approver_user_id === u.id || a.actor_user_id === u.id);
  const view = self ? row.status === 'approved' || row.status === 'completed' : hr || md || supervisor || deptManager || evaluator || approver;
  const edit = view && !self && isEditable(row.status) && (hr || supervisor || evaluator);
  const cancel = view && !self && hr && ['draft', 'rejected', 'pending_approval'].includes(row.status);
  const pending = row.status === 'pending_approval' ? pendingStep(row, approvals) : null;
  const decide = !!pending && !self && decisionBlock(u, scope, row, approvals, pending) === null;
  const sign: SignatureType[] = [];
  if (view && !self && row.status !== 'cancelled' && row.round > 0) {
    const current = approvals.filter((a) => a.round === row.round);
    if (row.submitted_by === u.id && row.status !== 'rejected') sign.push('evaluator');
    for (const a of current) if (a.decision === 'approved' && a.actor_user_id === u.id) sign.push(a.step_code);
  }
  if (self && row.status === 'approved') sign.push('employee_ack');
  return { view, edit, cancel, decide, sign, seeSalary: hr || md || u.roles.includes('super_admin') };
}

/** Why this user may not decide the pending step, or null when they may. */
function decisionBlock(u: AuthUser, scope: Scope, row: EvalRow, approvals: ApprovalRow[], pending: ApprovalRow): string | null {
  if (isSelf(u, row)) return 'ไม่สามารถอนุมัติแบบประเมินของตนเองได้';
  if (pending.approver_user_id !== null) {
    if (pending.approver_user_id !== u.id) return 'ขั้นตอนนี้ต้องอนุมัติโดยผู้บังคับบัญชาที่กำหนดเท่านั้น';
  } else if (!pending.role_code || !u.roles.includes(pending.role_code)) {
    return 'ไม่มีบทบาทที่อนุมัติขั้นตอนนี้';
  } else if (!inScope(scope, row.company_id)) {
    // a role-based step (HR Manager / MD) is decided only within the approver's company scope
    return 'ไม่มีสิทธิ์อนุมัติแบบประเมินของบริษัทนี้';
  }
  if (row.submitted_by === u.id) return 'ผู้ส่งแบบประเมินไม่สามารถอนุมัติรายการที่ตนเองส่งได้';
  if (pending.approver_user_id === null && row.evaluator_user_id === u.id) return 'ผู้ประเมินไม่สามารถอนุมัติในขั้นตอน HR / MD ได้';
  if (approvals.some((a) => a.round === row.round && a.actor_user_id === u.id && a.decision !== 'pending')) return 'อนุมัติได้เพียงหนึ่งขั้นตอนต่อการส่งหนึ่งครั้ง';
  return null;
}

function publicEvaluation(row: EvalRow, access: Access): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row, breakdown: row.breakdown_json ? (JSON.parse(row.breakdown_json) as AnnualBreakdown) : null, kpi: row.kpi_json ? (JSON.parse(row.kpi_json) as Record<string, number>) : null };
  delete out.breakdown_json;
  delete out.kpi_json;
  if (!access.seeSalary) for (const k of SALARY_FIELDS) delete out[k];
  return out;
}

// ---------- templates and eligible employees ----------

performanceEvaluationRoutes.get('/templates', async (c) => {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT id, code, name, evaluation_type, checkpoint_days_json, employee_group, score_scale_json, pass_percent,
      excellent_percent, weights_json, source FROM performance_eval_templates WHERE active = 1 ORDER BY id`).all<{
    id: number; code: string; name: string; evaluation_type: string; checkpoint_days_json: string; employee_group: string; score_scale_json: string;
    pass_percent: number; excellent_percent: number | null; weights_json: string | null; source: string;
  }>();
  const criteria = await db.prepare('SELECT id, template_id, category, criterion, sort_order FROM performance_eval_criteria WHERE active = 1 ORDER BY template_id, sort_order')
    .all<CriterionRow & { template_id: number }>();
  return c.json({
    templates: results.map((t) => ({
      id: t.id, code: t.code, name: t.name, evaluationType: t.evaluation_type, employeeGroup: t.employee_group, source: t.source,
      checkpointDays: JSON.parse(t.checkpoint_days_json) as number[], scoreScale: parseScale(t.score_scale_json),
      passPercent: t.pass_percent, excellentPercent: t.excellent_percent, weights: t.weights_json ? parseWeights(t.weights_json) : null,
      criteria: criteria.results.filter((x) => x.template_id === t.id).map((x) => ({ id: x.id, category: x.category, criterion: x.criterion, sort_order: x.sort_order })),
    })),
    stepLabels: STEP_LABELS,
  });
});

// registered before GET /:id so that the static path wins
performanceEvaluationRoutes.get('/salary-policy', requireSuperAdmin, async (c) => {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT p.id, p.company_id, co.name AS company_name, p.name, p.effective_from, p.active, p.created_at, p.deactivated_at
    FROM salary_adjustment_policies p LEFT JOIN companies co ON co.id = p.company_id ORDER BY p.active DESC, p.effective_from DESC, p.id DESC`).all<{ id: number }>();
  const ranges = await db.prepare('SELECT policy_id, min_score, max_score, grade, adjustment_type, value FROM salary_adjustment_ranges ORDER BY policy_id, min_score')
    .all<{ policy_id: number }>();
  return c.json({ policies: results.map((p) => ({ ...p, ranges: ranges.results.filter((r) => r.policy_id === p.id) })) });
});

/** Employees the user may create an evaluation for: everyone active for HR, otherwise direct reports. Never oneself. */
performanceEvaluationRoutes.get('/eligible-employees', async (c) => {
  const u = currentUser(c);
  const hr = isHr(u);
  if (!hr && u.employeeId === null) return c.json([]);
  const scope = await scopeOf(c.env.DB, u);
  const { results } = await c.env.DB.prepare(`SELECT e.id, e.emp_code, e.first_name, e.last_name, e.status, e.hire_date, co.name AS company_name
    FROM employees e JOIN companies co ON co.id = e.company_id
    WHERE e.status IN ('active', 'probation') AND ((? = 1 AND (? = 1 OR e.company_id = ?)) OR e.manager_id = ?) AND e.id <> ?
    ORDER BY e.emp_code LIMIT 2000`).bind(hr ? 1 : 0, scope.all ? 1 : 0, scope.companyId ?? -1, u.employeeId ?? -1, u.employeeId ?? -1).all();
  return c.json(results);
});

// ---------- list / create / read ----------

performanceEvaluationRoutes.get('/', async (c) => {
  const u = currentUser(c);
  const scope = await scopeOf(c.env.DB, u);
  const all = isHr(u) || isMd(u) ? 1 : 0;
  const status = c.req.query('status');
  const type = c.req.query('type');
  const where: string[] = [
    `((? = 1 AND (? = 1 OR v.company_id = ?)) OR v.evaluator_user_id = ? OR su.id = ? OR du.id = ?
      OR EXISTS (SELECT 1 FROM performance_eval_approvals a WHERE a.evaluation_id = v.id AND (a.approver_user_id = ? OR a.actor_user_id = ?))
      OR (v.employee_id = ? AND v.status IN ('approved', 'completed')))`,
    // the evaluated employee never sees their own evaluation before approval, whatever other access they have
    // COALESCE: an employee without a user account (user_id NULL) must not turn the whole condition into NULL
    `NOT ((v.employee_id = ? OR COALESCE(e.user_id, -1) = ?) AND v.status NOT IN ('approved', 'completed'))`,
  ];
  const me = u.employeeId ?? -1;
  const binds: unknown[] = [all, scope.all ? 1 : 0, scope.companyId ?? -1, u.id, u.id, u.id, u.id, u.id, me, me, u.id];
  if (status) {
    if (!['draft', 'pending_approval', 'rejected', 'approved', 'completed', 'cancelled'].includes(status)) throw badRequest('สถานะไม่ถูกต้อง');
    where.push('v.status = ?');
    binds.push(status);
  }
  if (type) {
    if (type !== 'probation' && type !== 'annual') throw badRequest('ประเภทไม่ถูกต้อง');
    where.push('v.evaluation_type = ?');
    binds.push(type);
  }
  const { results } = await c.env.DB.prepare(`SELECT v.id, v.employee_id, v.company_id, v.evaluation_type, v.checkpoint_day, v.cycle_year, v.due_date,
      v.status, v.round, v.total_score, v.grade, v.result, e.emp_code, e.first_name, e.last_name, c.name AS company_name, t.name AS template_name,
      (SELECT a.step_code FROM performance_eval_approvals a WHERE a.evaluation_id = v.id AND a.round = v.round AND a.decision = 'pending' ORDER BY a.step LIMIT 1) AS pending_step,
      (SELECT CASE WHEN a.approver_user_id = ? THEN 1 WHEN a.role_code IS NOT NULL AND a.role_code IN (SELECT r.code FROM roles r JOIN user_roles ur ON ur.role_id = r.id WHERE ur.user_id = ?) THEN 1 ELSE 0 END
         FROM performance_eval_approvals a WHERE a.evaluation_id = v.id AND a.round = v.round AND a.decision = 'pending' ORDER BY a.step LIMIT 1) AS awaiting_me
    FROM performance_evaluations v
    JOIN employees e ON e.id = v.employee_id
    JOIN companies c ON c.id = v.company_id
    JOIN performance_eval_templates t ON t.id = v.template_id
    LEFT JOIN employees sup ON sup.id = e.manager_id
    LEFT JOIN users su ON su.id = sup.user_id AND su.active = 1
    LEFT JOIN employees dm ON dm.id = sup.manager_id
    LEFT JOIN users du ON du.id = dm.user_id AND du.active = 1
    WHERE ${where.join(' AND ')}
    ORDER BY v.due_date DESC, v.id DESC LIMIT 500`).bind(u.id, u.id, ...binds).all();
  return c.json(results);
});

performanceEvaluationRoutes.post('/', async (c) => {
  const u = currentUser(c);
  const body = await readJson<Body>(c);
  const db = c.env.DB;
  const employeeId = num(body.employeeId, 'พนักงาน', 1, 1e9, true);
  const templateId = num(body.templateId, 'แบบประเมิน', 1, 1e9, true);
  const dueDate = str(body, 'dueDate', { required: true, max: 10 }) as string;
  if (!DATE_RE.test(dueDate)) throw badRequest('วันครบกำหนดไม่ถูกต้อง');
  if (u.employeeId === employeeId) throw forbidden('ไม่สามารถสร้างแบบประเมินของตนเองได้');
  const emp = await db.prepare(`SELECT e.id, e.company_id, e.manager_id, e.user_id, su.id AS supervisor_user_id FROM employees e
      LEFT JOIN employees sup ON sup.id = e.manager_id LEFT JOIN users su ON su.id = sup.user_id AND su.active = 1
      WHERE e.id = ? AND e.status IN ('active', 'probation')`).bind(employeeId)
    .first<{ id: number; company_id: number; manager_id: number | null; user_id: number | null; supervisor_user_id: number | null }>();
  const hr = !!emp && hrFor(u, await scopeOf(db, u), emp.company_id);
  const supervisor = !!emp && u.employeeId !== null && emp.manager_id === u.employeeId;
  // the same answer for "no such employee" and "not your report": the endpoint does not reveal who exists
  if (!emp || (!hr && !supervisor)) throw notFound('ไม่พบพนักงานที่ยังปฏิบัติงานในสายบังคับบัญชาของคุณ');
  if (emp.user_id === u.id) throw forbidden('ไม่สามารถสร้างแบบประเมินของตนเองได้');
  const template = await db.prepare('SELECT id, code, evaluation_type, checkpoint_days_json FROM performance_eval_templates WHERE id = ? AND active = 1')
    .bind(templateId).first<{ id: number; code: string; evaluation_type: 'probation' | 'annual'; checkpoint_days_json: string }>();
  if (!template) throw notFound('ไม่พบแบบประเมิน');
  let checkpoint: number | null = null;
  let year: number | null = null;
  if (template.evaluation_type === 'probation') {
    checkpoint = num(body.checkpointDay, 'รอบทดลองงาน', 1, 120, true);
    if (!isProbationCheckpoint(checkpoint) || !(JSON.parse(template.checkpoint_days_json) as number[]).includes(checkpoint)) throw badRequest('รอบประเมินไม่ตรงกับแบบประเมิน');
  } else {
    year = num(body.cycleYear, 'ปีประเมิน', 2000, 2700, true);
  }
  // evaluator: the creating supervisor, else the employee's supervisor (active account), else the HR creator
  const evaluator = supervisor ? u.id : (emp.supervisor_user_id ?? u.id);
  if (evaluator === emp.user_id) throw badRequest('ผู้ประเมินต้องไม่ใช่พนักงานที่ถูกประเมิน');
  try {
    const row = await db.prepare(`INSERT INTO performance_evaluations (employee_id, company_id, template_id, evaluation_type, checkpoint_day, cycle_year, due_date,
        evaluator_user_id, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(employeeId, emp.company_id, templateId, template.evaluation_type, checkpoint, year, dueDate, evaluator, u.id, u.id).first<{ id: number }>();
    if (!row) throw new Error('insert failed');
    await audit(c, 'performance_evaluation.created', 'performance_evaluation', row.id, { employeeId, template: template.code, checkpoint, year, evaluator });
    return c.json({ id: row.id }, 201);
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) throw conflict('มีรายการประเมินรอบนี้ของพนักงานคนนี้อยู่แล้ว');
    throw e;
  }
});

performanceEvaluationRoutes.get('/:id', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const approvals = await approvalsOf(db, id);
  const scope = await scopeOf(db, u);
  const access = accessOf(u, scope, row, approvals);
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  const [criteria, scores, attendance, signatures, names] = await Promise.all([
    db.prepare('SELECT id, category, criterion, sort_order FROM performance_eval_criteria WHERE template_id = ? AND active = 1 ORDER BY sort_order').bind(row.template_id).all<CriterionRow>(),
    db.prepare('SELECT criteria_id, score, comment FROM performance_eval_scores WHERE evaluation_id = ?').bind(id).all<{ criteria_id: number; score: number; comment: string | null }>(),
    db.prepare('SELECT sick_days, personal_days, absent_days, late_count, late_minutes, warning_count FROM performance_eval_attendance WHERE evaluation_id = ?').bind(id).first(),
    db.prepare('SELECT round, signature_type, user_id, signed_at, sha256 FROM performance_eval_signatures WHERE evaluation_id = ? ORDER BY id').bind(id).all(),
    db.prepare(`SELECT id, display_name FROM users WHERE id IN (SELECT actor_user_id FROM performance_eval_approvals WHERE evaluation_id = ?1
        UNION SELECT approver_user_id FROM performance_eval_approvals WHERE evaluation_id = ?1 UNION SELECT user_id FROM performance_eval_signatures WHERE evaluation_id = ?1
        UNION SELECT evaluator_user_id FROM performance_evaluations WHERE id = ?1 UNION SELECT submitted_by FROM performance_evaluations WHERE id = ?1)`).bind(id).all<{ id: number; display_name: string }>(),
  ]);
  const pending = row.status === 'pending_approval' ? pendingStep(row, approvals) : null;
  // annual reviews, for those who see salary fields: the policy the final approval would use today (null = none, so
  // the page can say that no recommendation will be made until a Super Admin defines one)
  const salaryPolicy = access.seeSalary && row.evaluation_type === 'annual' ? { salaryPolicy: (await applicablePolicy(db, row.company_id, row.due_date)) ?? null } : {};
  return c.json({
    ...salaryPolicy,
    evaluation: publicEvaluation(row, access),
    criteria: criteria.results,
    scores: scores.results,
    attendance,
    approvals: approvals.map((a) => ({ ...a, label: STEP_LABELS[a.step_code] })),
    signatures: signatures.results,
    users: Object.fromEntries(names.results.map((x) => [x.id, x.display_name])),
    access: { edit: access.edit, submit: access.edit, cancel: access.cancel, decide: access.decide, sign: access.sign, export: exportable(row, approvals) },
    pending: pending ? { step: pending.step, stepCode: pending.step_code, label: STEP_LABELS[pending.step_code], blockedReason: decisionBlock(u, scope, row, approvals, pending) } : null,
  });
});

// ---------- PDF export (read only) ----------

/**
 * An evaluation is exported only once its current submission went through every step: the status is approved (or
 * completed = approved and acknowledged by the employee) and every step of the current round is approved or was
 * skipped by the chain rules, with at least one real approval. Drafts, pending, returned (rejected) and cancelled
 * evaluations are never exported.
 */
function exportable(row: Pick<EvalRow, 'status' | 'round'>, approvals: ApprovalRow[]): boolean {
  if (row.status !== 'approved' && row.status !== 'completed') return false;
  const current = approvals.filter((a) => a.round === row.round);
  return row.round > 0 && current.some((a) => a.decision === 'approved') && current.every((a) => a.decision === 'approved' || a.decision === 'skipped');
}

/** A SQLite UTC datetime ('YYYY-MM-DD HH:MM:SS') as Bangkok local time 'YYYY-MM-DD HH:MM'; null stays null. */
function bangkokDateTime(utc: string | null): string | null {
  if (!utc) return null;
  const ms = Date.parse(`${utc.replace(' ', 'T')}Z`);
  if (Number.isNaN(ms)) return utc;
  const t = bangkokNow(ms);
  return `${t.date} ${t.time}`;
}

const safeFilePart = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'NA';

/**
 * The data of the PDF document, read fresh from the database on every request (so a document is always the current
 * authorised state; the API is never cached). Same access rules as GET /:id (404 outside the user's scope). The
 * payload is an explicit allowlist: no salary, payroll or salary-recommendation field, no signature image, IP or
 * user agent. Nothing is written except the audit record of the export.
 */
performanceEvaluationRoutes.get('/:id/export', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const approvals = await approvalsOf(db, id);
  const access = accessOf(u, await scopeOf(db, u), row, approvals);
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  if (!exportable(row, approvals)) throw conflict('บันทึก PDF ได้เฉพาะแบบประเมินที่อนุมัติครบทุกขั้นตอนแล้วเท่านั้น');
  const [criteria, scores, attendance, signatures, names, employee] = await Promise.all([
    db.prepare('SELECT id, category, criterion, sort_order FROM performance_eval_criteria WHERE template_id = ? AND active = 1 ORDER BY sort_order').bind(row.template_id).all<CriterionRow>(),
    db.prepare('SELECT criteria_id, score, comment FROM performance_eval_scores WHERE evaluation_id = ?').bind(id).all<{ criteria_id: number; score: number; comment: string | null }>(),
    db.prepare('SELECT sick_days, personal_days, absent_days, late_count, late_minutes, warning_count FROM performance_eval_attendance WHERE evaluation_id = ?').bind(id)
      .first<{ sick_days: number; personal_days: number; absent_days: number; late_count: number; late_minutes: number; warning_count: number }>(),
    db.prepare('SELECT round, signature_type, user_id, signed_at FROM performance_eval_signatures WHERE evaluation_id = ? AND round = ? ORDER BY id').bind(id, row.round)
      .all<{ round: number; signature_type: string; user_id: number; signed_at: string }>(),
    db.prepare(`SELECT id, display_name FROM users WHERE id IN (SELECT actor_user_id FROM performance_eval_approvals WHERE evaluation_id = ?1
        UNION SELECT approver_user_id FROM performance_eval_approvals WHERE evaluation_id = ?1 UNION SELECT user_id FROM performance_eval_signatures WHERE evaluation_id = ?1
        UNION SELECT evaluator_user_id FROM performance_evaluations WHERE id = ?1 UNION SELECT submitted_by FROM performance_evaluations WHERE id = ?1)`).bind(id).all<{ id: number; display_name: string }>(),
    db.prepare(`SELECT p.title AS position, d.name AS department FROM employees e LEFT JOIN positions p ON p.id = e.position_id LEFT JOIN departments d ON d.id = e.department_id
        WHERE e.id = ?`).bind(row.employee_id).first<{ position: string | null; department: string | null }>(),
  ]);
  const name = new Map(names.results.map((x) => [x.id, x.display_name]));
  const who = (uid: number | null) => (uid === null ? null : name.get(uid) ?? null);
  const byCriterion = new Map(scores.results.map((s) => [s.criteria_id, s]));
  const breakdown = row.breakdown_json ? (JSON.parse(row.breakdown_json) as AnnualBreakdown) : null;
  const generated = bangkokNow(Date.now());
  const period = row.evaluation_type === 'annual' ? String(row.cycle_year ?? row.due_date.slice(0, 4)) : `Probation-D${row.checkpoint_day}-${row.due_date}`;
  await audit(c, 'performance_evaluation.exported', 'performance_evaluation', id, { format: 'pdf', status: row.status, round: row.round, version: row.version });
  return c.json({
    document: {
      filename: `Performance-Evaluation-${safeFilePart(row.emp_code)}-${safeFilePart(period)}.pdf`,
      generatedAt: `${generated.date} ${generated.time}`,
      dataUpdatedAt: bangkokDateTime(row.updated_at),
      version: row.version,
    },
    employee: {
      code: row.emp_code, firstName: row.first_name, lastName: row.last_name, company: row.company_name,
      position: employee?.position ?? null, department: employee?.department ?? null,
    },
    evaluation: {
      id: row.id, type: row.evaluation_type, template: row.template_name, checkpointDay: row.checkpoint_day, cycleYear: row.cycle_year,
      dueDate: row.due_date, status: row.status, round: row.round, submittedAt: bangkokDateTime(row.submitted_at), evaluator: who(row.evaluator_user_id),
      scoreScale: parseScale(row.score_scale_json), passPercent: row.pass_percent, excellentPercent: row.excellent_percent,
      totalScore: row.total_score, performancePercent: row.performance_percent, grade: row.grade, result: row.result,
      probationDecision: row.probation_decision, probationExtendDays: row.probation_extend_days,
      strengths: row.strengths, improvements: row.improvements, recommendation: row.recommendation, comment: row.comment, employeeComment: row.employee_comment,
    },
    criteria: criteria.results.map((k) => ({ order: k.sort_order, category: k.category, criterion: k.criterion, score: byCriterion.get(k.id)?.score ?? null, comment: byCriterion.get(k.id)?.comment ?? null })),
    kpi: row.kpi_json ? (JSON.parse(row.kpi_json) as Partial<Record<KpiComponent, number>>) : null,
    breakdown: breakdown ? { components: breakdown.components, total: breakdown.total, grade: breakdown.grade } : null,
    attendance: attendance ?? null,
    approvals: approvals.map((a) => ({
      round: a.round, step: a.step, label: STEP_LABELS[a.step_code], decision: a.decision, actor: who(a.actor_user_id), assignee: who(a.approver_user_id),
      comment: a.comment, decidedAt: bangkokDateTime(a.decided_at),
    })),
    signatures: signatures.results.map((s) => ({ type: s.signature_type, name: who(s.user_id), signedAt: bangkokDateTime(s.signed_at) })),
  });
});

// ---------- save scores ----------

performanceEvaluationRoutes.put('/:id', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const body = await readJson<Body>(c);
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const access = accessOf(u, await scopeOf(db, u), row, await approvalsOf(db, id));
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  if (!isEditable(row.status)) throw conflict('แก้ไขได้เฉพาะฉบับร่างหรือรายการที่ถูกส่งกลับแก้ไข');
  if (!access.edit) throw forbidden('แก้ไขได้เฉพาะผู้ประเมิน ผู้บังคับบัญชาโดยตรง หรือ HR');

  const criteria = (await db.prepare('SELECT id FROM performance_eval_criteria WHERE template_id = ? AND active = 1').bind(row.template_id).all<{ id: number }>()).results;
  const scale = parseScale(row.score_scale_json);
  if (!Array.isArray(body.scores)) throw badRequest('กรุณาระบุคะแนนรายหัวข้อ');
  const valid = new Set(criteria.map((x) => x.id));
  const seen = new Set<number>();
  const scores = (body.scores as unknown[]).map((raw) => {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Body;
    const criteriaId = num(s.criteriaId, 'หัวข้อ', 1, 1e9, true);
    const score = num(s.score, 'คะแนน', 1, 5, true);
    if (!valid.has(criteriaId)) throw badRequest('หัวข้อประเมินไม่อยู่ในแบบประเมินนี้');
    if (seen.has(criteriaId)) throw badRequest('ให้คะแนนหัวข้อเดียวกันซ้ำ');
    if (!scale.includes(score)) throw badRequest(`คะแนนต้องเป็นหนึ่งใน ${scale.join(', ')}`);
    seen.add(criteriaId);
    const comment = typeof s.comment === 'string' ? s.comment.trim().slice(0, 1000) || null : null;
    return { criteriaId, score, comment };
  });
  if (scores.length !== criteria.length) throw badRequest('กรุณาให้คะแนนครบทุกหัวข้อ');

  const a = (body.attendance && typeof body.attendance === 'object' ? body.attendance : {}) as Body;
  const att = {
    sick: num(a.sickDays ?? 0, 'ลาป่วย', 0, 366),
    personal: num(a.personalDays ?? 0, 'ลากิจ', 0, 366),
    absent: num(a.absentDays ?? 0, 'ขาดงาน', 0, 366),
    lateCount: num(a.lateCount ?? 0, 'จำนวนครั้งมาสาย', 0, 10000, true),
    lateMinutes: num(a.lateMinutes ?? 0, 'นาทีมาสาย', 0, 1_000_000, true),
    warnings: num(a.warningCount ?? 0, 'จำนวนหนังสือเตือน', 0, 100, true),
  };
  const percent = scorePercent(scores.map((s) => s.score), scale);
  let total: number;
  let grade: string | null = null;
  let result: string;
  let breakdown: AnnualBreakdown | null = null;
  let kpi: Partial<Record<KpiComponent, number>> | null = null;
  let decision: EvalRow['probation_decision'] = null;
  let extendDays: number | null = null;
  if (row.evaluation_type === 'annual') {
    const weights = parseWeights(row.weights_json as string);
    const k = (body.kpi && typeof body.kpi === 'object' ? body.kpi : {}) as Body;
    kpi = {};
    for (const key of KPI_COMPONENTS) if (weights[key] > 0) kpi[key] = num(k[key], `ผล ${key} (%)`, 0, 100);
    breakdown = annualScore(weights, { kpi, behaviorPercent: percent, lateAndAbsent: att.lateCount + att.absent, personalAndSick: att.personal + att.sick, warnings: att.warnings });
    total = breakdown.total;
    grade = breakdown.grade;
    result = `เกรด ${grade}`;
  } else {
    total = percent;
    result = probationResult(percent, row.pass_percent, row.excellent_percent);
    if (row.checkpoint_day === 90 && body.probationDecision !== undefined && body.probationDecision !== null && body.probationDecision !== '') {
      if (!['pass', 'extend', 'fail'].includes(String(body.probationDecision))) throw badRequest('ผลการทดลองงานไม่ถูกต้อง');
      decision = body.probationDecision as 'pass' | 'extend' | 'fail';
      if (decision === 'extend') extendDays = num(body.probationExtendDays, 'จำนวนวันทดลองงานต่อ', 1, 120, true);
    }
  }
  const text = (k: string, max: number) => str(body, k, { max });
  const guard = `EXISTS (SELECT 1 FROM performance_evaluations WHERE id = ? AND version = ? AND status IN ('draft', 'rejected'))`;
  const results = await db.batch([
    db.prepare(`DELETE FROM performance_eval_scores WHERE evaluation_id = ? AND ${guard}`).bind(id, id, row.version),
    ...scores.map((s) => db.prepare(`INSERT INTO performance_eval_scores (evaluation_id, criteria_id, score, comment) SELECT ?, ?, ?, ? WHERE ${guard}`)
      .bind(id, s.criteriaId, s.score, s.comment, id, row.version)),
    db.prepare(`INSERT INTO performance_eval_attendance (evaluation_id, sick_days, personal_days, absent_days, late_count, late_minutes, warning_count)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
        ON CONFLICT (evaluation_id) DO UPDATE SET sick_days = excluded.sick_days, personal_days = excluded.personal_days, absent_days = excluded.absent_days,
          late_count = excluded.late_count, late_minutes = excluded.late_minutes, warning_count = excluded.warning_count, updated_at = datetime('now')`)
      .bind(id, att.sick, att.personal, att.absent, att.lateCount, att.lateMinutes, att.warnings, id, row.version),
    db.prepare(`UPDATE performance_evaluations SET performance_percent = ?, total_score = ?, grade = ?, result = ?, breakdown_json = ?, kpi_json = ?,
        probation_decision = ?, probation_extend_days = ?, strengths = ?, improvements = ?, recommendation = ?, comment = ?,
        version = version + 1, updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND version = ? AND status IN ('draft', 'rejected')`)
      .bind(percent, total, grade, result, breakdown ? JSON.stringify(breakdown) : null, kpi ? JSON.stringify(kpi) : null, decision, extendDays,
        text('strengths', 2000), text('improvements', 2000), text('recommendation', 2000), text('comment', 3000), u.id, id, row.version),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw conflict('รายการนี้ถูกแก้ไขหรือส่งอนุมัติโดยผู้อื่นแล้ว กรุณาโหลดใหม่');
  await audit(c, 'performance_evaluation.updated', 'performance_evaluation', id, { scoreCount: scores.length, total, grade, result });
  return c.json({ ok: true, performancePercent: percent, totalScore: total, grade, result, breakdown });
});

// ---------- submit / decide / cancel ----------

performanceEvaluationRoutes.post('/:id/submit', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const approvals = await approvalsOf(db, id);
  const access = accessOf(u, await scopeOf(db, u), row, approvals);
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  if (!isEditable(row.status)) throw conflict('รายการนี้ส่งอนุมัติไปแล้ว');
  if (!access.edit) throw forbidden('ส่งอนุมัติได้เฉพาะผู้ประเมิน ผู้บังคับบัญชาโดยตรง หรือ HR');
  const counts = await db.prepare(`SELECT (SELECT COUNT(*) FROM performance_eval_scores s JOIN performance_eval_criteria k ON k.id = s.criteria_id AND k.active = 1 WHERE s.evaluation_id = ?) AS scored,
      (SELECT COUNT(*) FROM performance_eval_criteria WHERE template_id = ? AND active = 1) AS expected`).bind(id, row.template_id).first<{ scored: number; expected: number }>();
  if (!counts || counts.expected === 0 || counts.scored !== counts.expected || row.total_score === null) throw conflict('กรุณาบันทึกคะแนนครบทุกหัวข้อก่อนส่งอนุมัติ');
  if (row.evaluation_type === 'probation' && row.checkpoint_day === 90 && !row.probation_decision) throw conflict('กรุณาระบุผลการทดลองงาน (ผ่าน / ทดลองงานต่อ / ไม่ผ่าน) ก่อนส่งอนุมัติ');

  const round = row.round + 1;
  const used = new Set<number>();
  const plan = approvalSteps(row.evaluation_type, row.checkpoint_day).map((code, i) => {
    const step = i + 1;
    const role = STEP_ROLE[code] ?? null;
    if (role) return { step, code, approver: null, role, decision: 'pending' as const, actor: null, comment: null };
    const approver = code === 'supervisor' ? row.supervisor_user_id : row.dept_manager_user_id;
    const skip = (comment: string) => ({ step, code, approver: null, role: null, decision: 'skipped' as const, actor: null, comment });
    if (approver === null) return skip(code === 'supervisor' ? 'ไม่มีผู้บังคับบัญชาโดยตรงที่มีบัญชีผู้ใช้' : 'ไม่มีผู้บังคับบัญชาระดับถัดไปที่มีบัญชีผู้ใช้');
    if (approver === row.employee_user_id) return skip('ผู้อนุมัติเป็นพนักงานที่ถูกประเมิน');
    if (used.has(approver)) return skip('บุคคลเดียวกับขั้นตอนก่อนหน้า');
    used.add(approver);
    // the submitting supervisor signs their own level by submitting; the HR and MD steps still need someone else
    if (approver === u.id) return { step, code, approver, role: null, decision: 'approved' as const, actor: u.id, comment: 'ลงนามโดยการส่งแบบประเมิน' };
    return { step, code, approver, role: null, decision: 'pending' as const, actor: null, comment: null };
  });
  const guard = `EXISTS (SELECT 1 FROM performance_evaluations WHERE id = ? AND version = ? AND status IN ('draft', 'rejected'))`;
  const results = await db.batch([
    ...plan.map((p) => db.prepare(`INSERT INTO performance_eval_approvals (evaluation_id, round, step, step_code, approver_user_id, role_code, decision, actor_user_id, comment, decided_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'pending' THEN NULL ELSE datetime('now') END WHERE ${guard}`)
      .bind(id, round, p.step, p.code, p.approver, p.role, p.decision, p.actor, p.comment, p.decision, id, row.version)),
    db.prepare(`UPDATE performance_evaluations SET status = 'pending_approval', round = ?, submitted_by = ?, submitted_at = datetime('now'),
        version = version + 1, updated_at = datetime('now'), updated_by = ? WHERE id = ? AND version = ? AND status IN ('draft', 'rejected')`)
      .bind(round, u.id, u.id, id, row.version),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw conflict('รายการนี้ถูกแก้ไขหรือส่งอนุมัติโดยผู้อื่นแล้ว กรุณาโหลดใหม่');
  const next = plan.find((p) => p.decision === 'pending');
  if (next) await notifyStep(db, next.approver, next.role, row, `รออนุมัติ: ${STEP_LABELS[next.code]}`);
  await audit(c, 'performance_evaluation.submitted', 'performance_evaluation', id, { round, steps: plan.map((p) => ({ step: p.code, decision: p.decision, approver: p.approver, role: p.role })) });
  return c.json({ ok: true, round });
});

async function notifyStep(db: D1Database, approver: number | null, role: string | null, row: EvalRow, title: string): Promise<void> {
  const link = `/performance/evaluations?id=${row.id}`;
  const body = `${row.emp_code} · ${row.template_name}`;
  if (approver !== null) return notify(db, approver, title, body, link);
  if (!role) return;
  // only holders of the role whose company scope covers the evaluation (employees.all, or their own company)
  const { results } = await db.prepare(`SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
    LEFT JOIN employees me ON me.user_id = u.id
    WHERE r.code = ? AND u.active = 1 AND u.id <> COALESCE(?, -1)
      AND (me.company_id = ? OR EXISTS (SELECT 1 FROM user_roles ur2 JOIN role_permissions rp ON rp.role_id = ur2.role_id
        WHERE ur2.user_id = u.id AND rp.permission IN ('*', 'employees.*', '*.all', 'employees.all')))
    LIMIT 50`).bind(role, row.employee_user_id, row.company_id).all<{ id: number }>();
  for (const x of results) await notify(db, x.id, title, body, link);
}

performanceEvaluationRoutes.post('/:id/decision', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const body = await readJson<Body>(c);
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const approvals = await approvalsOf(db, id);
  const scope = await scopeOf(db, u);
  const access = accessOf(u, scope, row, approvals);
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  if (row.status !== 'pending_approval') throw conflict('รายการนี้ไม่ได้อยู่ระหว่างรออนุมัติ');
  const pending = pendingStep(row, approvals);
  if (!pending) throw conflict('ไม่พบขั้นตอนที่รออนุมัติ');
  const block = decisionBlock(u, scope, row, approvals, pending);
  if (block) throw forbidden(block);
  const decision = body.decision;
  if (decision !== 'approved' && decision !== 'rejected') throw badRequest('ผลการอนุมัติต้องเป็น approved หรือ rejected');
  const comment = str(body, 'comment', { max: 1000 });
  if (decision === 'rejected' && !comment) throw badRequest('กรุณาระบุเหตุผลที่ส่งกลับแก้ไข');

  const remaining = approvals.filter((a) => a.round === row.round && a.decision === 'pending' && a.id !== pending.id);
  let status: EvaluationStatus = 'pending_approval';
  let salary: { policyId: number | null; type: 'percent' | 'amount' | null; value: number | null } = { policyId: null, type: null, value: null };
  if (decision === 'rejected') status = 'rejected';
  else if (!remaining.length) {
    status = 'approved';
    if (row.evaluation_type === 'annual' && row.total_score !== null) salary = await salaryRecommendation(db, row.company_id, row.due_date, row.total_score);
  }
  const guard = `EXISTS (SELECT 1 FROM performance_evaluations WHERE id = ? AND version = ? AND status = 'pending_approval')`;
  const results = await db.batch([
    db.prepare(`UPDATE performance_eval_approvals SET decision = ?, actor_user_id = ?, comment = ?, decided_at = datetime('now') WHERE id = ? AND decision = 'pending' AND ${guard}`)
      .bind(decision, u.id, comment, pending.id, id, row.version),
    db.prepare(`UPDATE performance_evaluations SET status = ?, salary_policy_id = ?, salary_adjustment_type = ?, salary_adjustment_value = ?,
        version = version + 1, updated_at = datetime('now'), updated_by = ? WHERE id = ? AND version = ? AND status = 'pending_approval'`)
      .bind(status, salary.policyId, salary.type, salary.value, u.id, id, row.version),
  ]);
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) throw conflict('รายการนี้ถูกดำเนินการโดยผู้อื่นแล้ว กรุณาโหลดใหม่');
  const next = remaining.sort((a, b) => a.step - b.step)[0];
  if (status === 'pending_approval' && next) await notifyStep(db, next.approver_user_id, next.role_code, row, `รออนุมัติ: ${STEP_LABELS[next.step_code]}`);
  else await notify(db, row.evaluator_user_id, status === 'rejected' ? 'แบบประเมินถูกส่งกลับแก้ไข' : 'แบบประเมินอนุมัติครบแล้ว', `${row.emp_code} · ${row.template_name}`, `/performance/evaluations?id=${id}`);
  if (status === 'approved' && row.employee_user_id !== null) await notify(db, row.employee_user_id, 'ผลการประเมินของคุณพร้อมให้รับทราบ', row.template_name, `/performance/evaluations?id=${id}`);
  await audit(c, 'performance_evaluation.decision', 'performance_evaluation', id, { decision, round: row.round, step: pending.step_code, status, salaryPolicyId: salary.policyId });
  return c.json({ ok: true, status });
});

/** The active policy for a company on a date: company-specific first, then the all-companies policy. */
function applicablePolicy(db: D1Database, companyId: number, onDate: string) {
  return db.prepare(`SELECT id, name, effective_from FROM salary_adjustment_policies WHERE active = 1 AND (company_id = ? OR company_id IS NULL) AND effective_from <= ?
      ORDER BY CASE WHEN company_id IS NULL THEN 1 ELSE 0 END, effective_from DESC, id DESC LIMIT 1`).bind(companyId, onDate).first<{ id: number; name: string; effective_from: string }>();
}

/** Recommendation only: the policy band for the score. Never changes a salary, an employee or payroll. */
async function salaryRecommendation(db: D1Database, companyId: number, onDate: string, score: number) {
  const policy = await applicablePolicy(db, companyId, onDate);
  if (!policy) return { policyId: null, type: null, value: null };
  const { results } = await db.prepare('SELECT min_score AS min, max_score AS max, grade, adjustment_type AS type, value FROM salary_adjustment_ranges WHERE policy_id = ? ORDER BY min_score')
    .bind(policy.id).all<PolicyBand>();
  const band = bandFor(results, score);
  return band ? { policyId: policy.id, type: band.type, value: band.value } : { policyId: policy.id, type: null, value: null };
}

performanceEvaluationRoutes.post('/:id/cancel', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const body = await readJson<Body>(c);
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const access = accessOf(u, await scopeOf(db, u), row, await approvalsOf(db, id));
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  if (!access.cancel) throw forbidden('ยกเลิกได้เฉพาะ HR และเฉพาะรายการที่ยังไม่อนุมัติ');
  const reason = str(body, 'reason', { required: true, max: 500 }) as string;
  const results = await db.batch([
    db.prepare(`UPDATE performance_eval_approvals SET decision = 'skipped', comment = 'ยกเลิกแบบประเมิน', decided_at = datetime('now')
      WHERE evaluation_id = ? AND round = ? AND decision = 'pending' AND EXISTS (SELECT 1 FROM performance_evaluations WHERE id = ? AND version = ?)`).bind(id, row.round, id, row.version),
    db.prepare(`UPDATE performance_evaluations SET status = 'cancelled', cancel_reason = ?, version = version + 1, updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND version = ? AND status IN ('draft', 'rejected', 'pending_approval')`).bind(reason, u.id, id, row.version),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw conflict('รายการนี้ถูกดำเนินการโดยผู้อื่นแล้ว กรุณาโหลดใหม่');
  await audit(c, 'performance_evaluation.cancelled', 'performance_evaluation', id, { reason, previousStatus: row.status });
  return c.json({ ok: true });
});

// ---------- signatures and employee acknowledgement ----------

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

performanceEvaluationRoutes.post('/:id/signature', async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const body = await readJson<Body>(c);
  const db = c.env.DB;
  const row = await loadEvaluation(db, id);
  const access = accessOf(u, await scopeOf(db, u), row, await approvalsOf(db, id));
  if (!access.view) throw notFound('ไม่พบแบบประเมิน');
  const type = String(body.signatureType ?? '') as SignatureType;
  if (!SIGNATURE_TYPES.includes(type)) throw badRequest('ประเภทลายเซ็นไม่ถูกต้อง');
  if (!access.sign.includes(type)) {
    throw forbidden(type === 'employee_ack' ? 'พนักงานลงนามรับทราบได้หลังอนุมัติครบทุกขั้นตอนแล้วเท่านั้น' : 'ลงนามได้เฉพาะผู้ส่งแบบประเมินหรือผู้อนุมัติในขั้นตอนของตน');
  }
  const dataUrl = str(body, 'dataUrl', { required: true, max: 180_000 }) as string;
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw badRequest('ไฟล์ลายเซ็นต้องเป็น PNG');
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(m[1] ?? ''), (ch) => ch.charCodeAt(0));
  } catch {
    throw badRequest('ไฟล์ลายเซ็นไม่ถูกต้อง');
  }
  if (bytes.length < 100 || bytes.length > 120_000 || PNG_MAGIC.some((b, i) => bytes[i] !== b)) throw badRequest('ไฟล์ลายเซ็นไม่ถูกต้อง');
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const key = `performance-signatures/${id}/r${row.round}-${type}-${u.id}-${Date.now()}.png`;
  const ack = type === 'employee_ack';
  const employeeComment = ack ? str(body, 'comment', { max: 1000 }) : null;
  await c.env.AVATARS.put(key, bytes, { httpMetadata: { contentType: 'image/png' } });
  const statements = [
    db.prepare(`INSERT INTO performance_eval_signatures (evaluation_id, round, user_id, signature_type, object_key, sha256, ip, user_agent)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM performance_evaluations WHERE id = ? AND version = ?)`)
      .bind(id, row.round, u.id, type, key, sha, c.req.header('cf-connecting-ip') ?? null, (c.req.header('user-agent') ?? '').slice(0, 200), id, row.version),
  ];
  if (ack) {
    statements.push(db.prepare(`UPDATE performance_evaluations SET status = 'completed', employee_comment = ?, version = version + 1, updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND version = ? AND status = 'approved'`).bind(employeeComment, u.id, id, row.version));
  }
  let ok = false;
  try {
    const results = await db.batch(statements);
    ok = results.every((r) => r.meta.changes === 1);
  } catch (e) {
    if (!(e instanceof Error && /UNIQUE/i.test(e.message))) {
      await c.env.AVATARS.delete(key);
      throw e;
    }
  }
  if (!ok) {
    await c.env.AVATARS.delete(key);
    throw conflict('ลงนามประเภทนี้แล้ว หรือรายการถูกเปลี่ยนแปลงโดยผู้อื่น');
  }
  await audit(c, ack ? 'performance_evaluation.acknowledged' : 'performance_evaluation.signed', 'performance_evaluation', id, { signatureType: type, round: row.round, sha256: sha });
  return c.json({ ok: true });
});

// ---------- scheduled job (Super Admin can run it on demand; it is idempotent) ----------

performanceEvaluationRoutes.post('/admin/run-schedule', requireSuperAdmin, async (c) => {
  const result = await runPerformanceEvaluationSchedule(c.env.DB, bangkokNow(Date.now()).date);
  await audit(c, 'performance_evaluation.schedule_run', 'performance_evaluation', null, { ...result });
  return c.json(result);
});

// ---------- salary adjustment policy (Super Admin) ----------

performanceEvaluationRoutes.post('/salary-policy', requireSuperAdmin, async (c) => {
  const u = currentUser(c);
  const body = await readJson<Body>(c);
  const db = c.env.DB;
  const name = str(body, 'name', { required: true, max: 120 }) as string;
  const effectiveFrom = str(body, 'effectiveFrom', { required: true, max: 10 }) as string;
  if (!DATE_RE.test(effectiveFrom)) throw badRequest('วันที่เริ่มใช้ไม่ถูกต้อง');
  const companyId = body.companyId === null || body.companyId === undefined || body.companyId === '' ? null : num(body.companyId, 'บริษัท', 1, 1e9, true);
  if (companyId !== null && !(await db.prepare('SELECT 1 FROM companies WHERE id = ?').bind(companyId).first())) throw badRequest('ไม่พบบริษัท');
  if (!Array.isArray(body.ranges)) throw badRequest('กรุณาระบุช่วงคะแนน');
  const input = (body.ranges as unknown[]).map((raw) => {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Body;
    const type = r.type === 'amount' ? 'amount' : r.type === 'percent' ? 'percent' : null;
    if (!type) throw badRequest('ประเภทการปรับต้องเป็น percent หรือ amount');
    const grade = typeof r.grade === 'string' && r.grade.trim() ? r.grade.trim().slice(0, 10) : null;
    return { min: num(r.minScore, 'คะแนนเริ่มต้น', 0, 100), grade, type, value: num(r.value, 'อัตราการปรับ', 0, 1_000_000) } as const;
  });
  const bands = normaliseBands(input);
  if (typeof bands === 'string') throw badRequest(bands);
  try {
    // one batch (a transaction): the policy and its bands are created together or not at all. The bands find the new
    // policy through the unique (company, effective date) index of active policies.
    const policyOf = 'SELECT id FROM salary_adjustment_policies WHERE active = 1 AND COALESCE(company_id, 0) = COALESCE(?, 0) AND effective_from = ?';
    const results = await db.batch([
      db.prepare('INSERT INTO salary_adjustment_policies (company_id, name, effective_from, active, created_by) VALUES (?, ?, ?, 1, ?)')
        .bind(companyId, name, effectiveFrom, u.id),
      ...bands.map((b, i) => db.prepare(`INSERT INTO salary_adjustment_ranges (policy_id, min_score, max_score, grade, adjustment_type, value, sort_order)
          SELECT (${policyOf}), ?, ?, ?, ?, ?, ?`).bind(companyId, effectiveFrom, b.min, b.max, b.grade, b.type, b.value, i + 1)),
      db.prepare(policyOf).bind(companyId, effectiveFrom),
    ]);
    const created = (results.at(-1)?.results as { id: number }[] | undefined)?.[0];
    if (!created) throw new Error('insert failed');
    await audit(c, 'salary_policy.created', 'salary_adjustment_policy', created.id, { companyId, effectiveFrom, bands });
    return c.json({ id: created.id }, 201);
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) throw conflict('มีหลักเกณฑ์ที่ใช้งานอยู่สำหรับบริษัทและวันที่เริ่มใช้นี้แล้ว');
    throw e;
  }
});

performanceEvaluationRoutes.post('/salary-policy/:id/deactivate', requireSuperAdmin, async (c) => {
  const u = currentUser(c);
  const id = intParam(c.req.param('id'));
  const r = await c.env.DB.prepare(`UPDATE salary_adjustment_policies SET active = 0, deactivated_at = datetime('now'), deactivated_by = ? WHERE id = ? AND active = 1`).bind(u.id, id).run();
  if (r.meta.changes !== 1) throw notFound('ไม่พบหลักเกณฑ์ที่ใช้งานอยู่');
  await audit(c, 'salary_policy.deactivated', 'salary_adjustment_policy', id, {});
  return c.json({ ok: true });
});
