// Employee performance evaluation end to end on an isolated local D1 (demo seed + synthetic zz_test rows only).
// Reporting line used by the tests (set in setup):
//   E007 it_employee (evaluated) → supervisor E003 it_payroll → department manager E004 it_locktest
//   HR step: it_manager (hr_manager) · MD step: it_admin (given managing_director) · HR staff: it_staff
//   E006 (probation) reports to E005 it_staff: outside it_payroll's and it_locktest's lines.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from '../../src/shared/payroll';
import { Client, startHarness, type Harness } from './harness';

let H: Harness;
const c: Record<'admin' | 'staff' | 'hr' | 'employee' | 'sup' | 'dm' | 'anon', Client> = {} as never;
const n = (sql: string) => Number(H.sql(sql)[0]!.n);
const uid = (username: string) => Number(H.sql(`SELECT id FROM users WHERE username = '${username}'`)[0]!.id);
const empId = (code: string) => Number(H.sql(`SELECT id FROM employees WHERE emp_code = '${code}'`)[0]!.id);
const png = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(150).fill(7)]).toString('base64')}`;
let today = '';
let tpl: Record<string, { id: number; criteria: Array<{ id: number }>; scoreScale: number[] }> = {};

beforeAll(async () => {
  H = await startHarness();
  for (const k of Object.keys({ admin: 1, staff: 1, hr: 1, employee: 1, sup: 1, dm: 1, anon: 1 }) as Array<keyof typeof c>) c[k] = new Client(H.baseUrl);
  H.sql(`UPDATE employees SET user_id = (SELECT id FROM users WHERE username = 'it_locktest') WHERE emp_code = 'E004';
    UPDATE employees SET manager_id = (SELECT id FROM employees WHERE emp_code = 'E003') WHERE emp_code = 'E007';
    UPDATE employees SET manager_id = (SELECT id FROM employees WHERE emp_code = 'E004') WHERE emp_code = 'E003';
    INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u, roles r WHERE u.username = 'it_admin' AND r.code = 'managing_director';`);
  await c.admin.login('it_admin', H.passwords.it_admin);
  await c.staff.login('it_staff', H.passwords.it_staff);
  await c.hr.login('it_manager', H.passwords.it_manager);
  await c.employee.login('it_employee', H.passwords.it_employee);
  await c.sup.login('it_payroll', H.passwords.it_payroll);
  await c.dm.login('it_locktest', H.passwords.it_locktest);
  today = (await c.admin.get('/api/admin/jobs/probation')).body.today;
  const t = await c.staff.get('/api/performance-evaluations/templates');
  expect(t.status, t.text).toBe(200);
  tpl = Object.fromEntries((t.body.templates as Array<{ code: string; id: number; criteria: Array<{ id: number }>; scoreScale: number[] }>).map((x) => [x.code, x]));
}, 240_000);
afterAll(async () => {
  await H?.stop();
});

const scoresOf = (code: string, score: number) => tpl[code]!.criteria.map((x) => ({ criteriaId: x.id, score }));
const annualBody = (score = 4) => ({
  scores: scoresOf('ANNUAL_STAFF', score),
  kpi: { kpi_dept: 80, kpi_personal: 70 },
  attendance: { lateCount: 6, absentDays: 4, personalDays: 7, sickDays: 5, lateMinutes: 90, warningCount: 1 },
  strengths: 'zz_test strengths', improvements: 'zz_test improvements', recommendation: 'zz_test recommendation', comment: 'zz_test comment',
});
const createAnnual = (client: Client, year: number, employee = empId('E007')) => client.post('/api/performance-evaluations', { employeeId: employee, templateId: tpl.ANNUAL_STAFF!.id, dueDate: `${year}-12-31`, cycleYear: year });

describe('migration 0026', () => {
  it('seeds the templates and criteria from the source forms', () => {
    const rows = H.sql(`SELECT t.code, t.score_scale_json, t.pass_percent, t.excellent_percent, t.weights_json, COUNT(c.id) AS criteria
      FROM performance_eval_templates t LEFT JOIN performance_eval_criteria c ON c.template_id = t.id GROUP BY t.id ORDER BY t.id`);
    expect(rows.map((r) => [r.code, r.score_scale_json, r.criteria])).toEqual([
      ['PROBATION_7_15', '[4,3,2,1]', 12],
      ['PROBATION_30_60_90', '[5,4,3,2,1]', 10],
      ['ANNUAL_MANAGEMENT', '[5,4,3,2,1]', 10],
      ['ANNUAL_HEAD', '[5,4,3,2,1]', 10],
      ['ANNUAL_STAFF', '[5,4,3,2,1]', 10],
    ]);
    expect(rows[1]).toMatchObject({ pass_percent: 60, excellent_percent: 80 });
  });
  it('adds the MD role without assigning it, and no salary policy', () => {
    expect(n(`SELECT COUNT(*) AS n FROM roles WHERE code = 'managing_director'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM salary_adjustment_policies`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.code = 'employee' AND rp.permission = 'performance_evaluation.manage'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.code = 'hr_staff' AND rp.permission = 'performance_evaluation.manage'`)).toBe(1);
    // every role opens the page (rows are filtered per user); only HR manages, nobody else gets manage
    expect(n(`SELECT COUNT(*) AS n FROM roles r WHERE r.code <> 'super_admin' AND r.code NOT LIKE 'zz%' AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = r.id AND rp.permission = 'performance_evaluation.view')`)).toBe(0);
    expect(H.sql(`SELECT r.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE rp.permission = 'performance_evaluation.manage' ORDER BY 1`).map((r) => r.code)).toEqual(['hr_admin', 'hr_manager', 'hr_staff']);
  });
  it('database constraints reject out-of-range scores and duplicate rounds', () => {
    expect(() => H.sql(`INSERT INTO performance_eval_scores (evaluation_id, criteria_id, score) VALUES (1, 1, 6)`)).toThrow();
    expect(() => H.sql(`INSERT INTO performance_evaluations (employee_id, company_id, template_id, evaluation_type, checkpoint_day, cycle_year, due_date, evaluator_user_id)
      VALUES (1, 1, 1, 'probation', 45, NULL, '2026-01-01', 1)`)).toThrow();
  });
});

describe('security', () => {
  it('requires a session', async () => {
    expect((await c.anon.get('/api/performance-evaluations')).status).toBe(401);
  });
  it('a user whose roles lack the module permission is refused by every endpoint', async () => {
    const roles = H.sql(`SELECT role_id FROM user_roles WHERE user_id = ${uid('it_employee')}`).map((r) => Number(r.role_id));
    H.sql(`DELETE FROM user_roles WHERE user_id = ${uid('it_employee')}`);
    try {
      for (const r of [await c.employee.get('/api/performance-evaluations'), await c.employee.get('/api/performance-evaluations/templates'),
        await c.employee.get('/api/performance-evaluations/1'), await c.employee.post('/api/performance-evaluations/1/decision', { decision: 'approved' }),
        await c.employee.get('/api/performance-evaluations/1/export')]) expect(r.status).toBe(403);
    } finally {
      H.sql(roles.map((r) => `INSERT INTO user_roles (user_id, role_id) VALUES (${uid('it_employee')}, ${r});`).join(' '));
    }
    expect((await c.employee.get('/api/performance-evaluations')).status).toBe(200);
  });
  it('nobody can create an evaluation of themselves; employees cannot create for others', async () => {
    expect((await createAnnual(c.employee, 2026)).status).toBe(403);
    expect((await createAnnual(c.employee, 2026, empId('E006'))).status).toBe(404);
    expect((await c.sup.post('/api/performance-evaluations', { employeeId: empId('E003'), templateId: tpl.ANNUAL_STAFF!.id, dueDate: '2026-12-31', cycleYear: 2026 })).status).toBe(403);
  });
  it('only Super Admin manages the salary policy and runs the schedule', async () => {
    for (const cl of [c.staff, c.hr, c.sup, c.employee]) {
      expect((await cl.get('/api/performance-evaluations/salary-policy')).status).toBe(403);
      expect((await cl.post('/api/performance-evaluations/salary-policy', {})).status).toBe(403);
      expect((await cl.post('/api/performance-evaluations/admin/run-schedule', {})).status).toBe(403);
    }
  });
});

let annualId = 0;
describe('annual review: create, score, approve chain', () => {
  it('HR creates; the supervisor becomes the evaluator; a duplicate cycle is refused', async () => {
    const r = await createAnnual(c.staff, 2026);
    expect(r.status, r.text).toBe(201);
    annualId = r.body.id;
    expect(Number(H.sql(`SELECT evaluator_user_id AS n FROM performance_evaluations WHERE id = ${annualId}`)[0]!.n)).toBe(uid('it_payroll'));
    expect((await createAnnual(c.staff, 2026)).status).toBe(409);
  });

  it('the employee does not see a draft about themselves; outsiders get 404 (no IDOR)', async () => {
    expect((await c.employee.get(`/api/performance-evaluations/${annualId}`)).status).toBe(404);
    expect(((await c.employee.get('/api/performance-evaluations')).body as unknown[]).length).toBe(0);
    expect((await c.employee.put(`/api/performance-evaluations/${annualId}`, annualBody())).status).toBe(404);
    expect((await c.employee.post(`/api/performance-evaluations/${annualId}/submit`)).status).toBe(404);
    expect((await c.sup.get(`/api/performance-evaluations/${annualId}`)).status).toBe(200);
    expect((await c.dm.get(`/api/performance-evaluations/${annualId}`)).status).toBe(200);
  });

  it('validates input: scale, duplicates, foreign criteria, completeness, KPI range', async () => {
    const put = (body: unknown) => c.sup.put(`/api/performance-evaluations/${annualId}`, body);
    const base = annualBody();
    expect((await put({ ...base, scores: base.scores.map((s, i) => (i === 0 ? { ...s, score: 6 } : s)) })).status).toBe(400);
    expect((await put({ ...base, scores: base.scores.map((s, i) => (i === 0 ? { ...s, score: 3.5 } : s)) })).status).toBe(400);
    expect((await put({ ...base, scores: [...base.scores.slice(1), base.scores[1]] })).status).toBe(400);
    expect((await put({ ...base, scores: [...base.scores.slice(1), { criteriaId: tpl.PROBATION_7_15!.criteria[0]!.id, score: 4 }] })).status).toBe(400);
    expect((await put({ ...base, scores: base.scores.slice(1) })).status).toBe(400);
    expect((await put({ ...base, kpi: { kpi_dept: 80 } })).status).toBe(400);
    expect((await put({ ...base, kpi: { kpi_dept: 101, kpi_personal: 70 } })).status).toBe(400);
    expect((await put({ ...base, attendance: { ...base.attendance, lateCount: -1 } })).status).toBe(400);
  });

  it('computes the 2569 staff score: 15/50/5/10/15/5 weights, bands and grade', async () => {
    const r = await c.sup.put(`/api/performance-evaluations/${annualId}`, annualBody());
    expect(r.status, r.text).toBe(200);
    // 80×15% + 70×50% + 80×5% + (late+absent 10 → 80)×10% + (personal+sick 12 → 80)×15% + (1 warning → 90)×5%
    expect(r.body).toMatchObject({ totalScore: 75.5, grade: 'C+', result: 'เกรด C+' });
  });

  it('cannot submit twice concurrently (version guard)', async () => {
    const [a, b] = await Promise.all([c.sup.post(`/api/performance-evaluations/${annualId}/submit`), c.sup.post(`/api/performance-evaluations/${annualId}/submit`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(n(`SELECT COUNT(*) AS n FROM performance_eval_approvals WHERE evaluation_id = ${annualId}`)).toBe(4);
  });

  it('submission by the supervisor signs the supervisor step; the rest wait in order', async () => {
    const rows = H.sql(`SELECT step_code, decision, approver_user_id, role_code, actor_user_id FROM performance_eval_approvals WHERE evaluation_id = ${annualId} ORDER BY step`);
    expect(rows).toEqual([
      { step_code: 'supervisor', decision: 'approved', approver_user_id: uid('it_payroll'), role_code: null, actor_user_id: uid('it_payroll') },
      { step_code: 'department_manager', decision: 'pending', approver_user_id: uid('it_locktest'), role_code: null, actor_user_id: null },
      { step_code: 'hr', decision: 'pending', approver_user_id: null, role_code: 'hr_manager', actor_user_id: null },
      { step_code: 'md', decision: 'pending', approver_user_id: null, role_code: 'managing_director', actor_user_id: null },
    ]);
    expect((await c.sup.put(`/api/performance-evaluations/${annualId}`, annualBody())).status).toBe(409);
  });

  it('enforces the order, self-approval and role rules', async () => {
    const decide = (cl: Client, decision: string, comment?: string) => cl.post(`/api/performance-evaluations/${annualId}/decision`, { decision, comment });
    expect((await decide(c.sup, 'approved')).status).toBe(403); // submitter
    expect((await decide(c.hr, 'approved')).status).toBe(403); // HR before the department manager
    expect((await decide(c.admin, 'approved')).status).toBe(403); // Super Admin / MD out of order
    expect((await decide(c.employee, 'approved')).status).toBe(404); // the evaluated employee
    expect((await decide(c.dm, 'maybe')).status).toBe(400);
    expect((await decide(c.dm, 'rejected')).status).toBe(400); // a return needs a reason
    const r = await decide(c.dm, 'rejected', 'zz_test please re-check KPI');
    expect(r.status, r.text).toBe(200);
    expect(r.body.status).toBe('rejected');
  });

  it('a returned evaluation is edited and resubmitted as round 2; round 1 stays as history', async () => {
    expect((await c.sup.put(`/api/performance-evaluations/${annualId}`, annualBody())).status).toBe(200);
    const s = await c.sup.post(`/api/performance-evaluations/${annualId}/submit`);
    expect(s.status, s.text).toBe(200);
    expect(s.body.round).toBe(2);
    expect(H.sql(`SELECT round, step_code, decision FROM performance_eval_approvals WHERE evaluation_id = ${annualId} AND round = 1 AND step_code = 'department_manager'`)[0]).toMatchObject({ decision: 'rejected' });
  });

  it('department manager → HR → MD; one person one step; final status approved without salary policy', async () => {
    const decide = (cl: Client) => cl.post(`/api/performance-evaluations/${annualId}/decision`, { decision: 'approved', comment: 'zz_test ok' });
    expect((await decide(c.dm)).status).toBe(200);
    expect((await decide(c.dm)).status).toBe(403); // HR step needs hr_manager
    expect((await decide(c.hr)).status).toBe(200);
    expect((await decide(c.hr)).status).toBe(403); // MD step needs managing_director
    const r = await decide(c.admin);
    expect(r.status, r.text).toBe(200);
    expect(r.body.status).toBe('approved');
    expect(H.sql(`SELECT salary_policy_id, salary_adjustment_type FROM performance_evaluations WHERE id = ${annualId}`)[0]).toEqual({ salary_policy_id: null, salary_adjustment_type: null });
    expect((await decide(c.admin)).status).toBe(409);
    // HR / MD are told that no policy applies; others never see the policy field
    expect((await c.hr.get(`/api/performance-evaluations/${annualId}`)).body.salaryPolicy).toBeNull();
    expect((await c.sup.get(`/api/performance-evaluations/${annualId}`)).body).not.toHaveProperty('salaryPolicy');
  });

  it('signatures: only for one\'s own step; the employee acknowledges once, after approval', async () => {
    const sign = (cl: Client, signatureType: string, comment?: string) => cl.post(`/api/performance-evaluations/${annualId}/signature`, { signatureType, dataUrl: png, comment });
    expect((await sign(c.sup, 'hr')).status).toBe(403);
    expect((await sign(c.dm, 'md')).status).toBe(403);
    expect((await sign(c.sup, 'evaluator')).status).toBe(200);
    expect((await sign(c.sup, 'evaluator')).status).toBe(409);
    expect((await c.sup.post(`/api/performance-evaluations/${annualId}/signature`, { signatureType: 'evaluator', dataUrl: 'data:image/png;base64,AAAA' })).status).toBe(400);
    const view = await c.employee.get(`/api/performance-evaluations/${annualId}`);
    expect(view.status, view.text).toBe(200);
    expect(view.body.access).toMatchObject({ edit: false, decide: false, sign: ['employee_ack'] });
    expect(view.body.evaluation).not.toHaveProperty('salary_adjustment_type');
    expect((await sign(c.employee, 'employee_ack', 'zz_test acknowledged')).status).toBe(200);
    expect(H.sql(`SELECT status, employee_comment FROM performance_evaluations WHERE id = ${annualId}`)[0]).toEqual({ status: 'completed', employee_comment: 'zz_test acknowledged' });
    expect((await sign(c.employee, 'employee_ack')).status).toBe(403);
  });

  it('audit trail covers every state change', () => {
    const actions = H.sql(`SELECT action FROM audit_logs WHERE entity = 'performance_evaluation' AND entity_id = '${annualId}' ORDER BY id`).map((r) => r.action);
    for (const a of ['performance_evaluation.created', 'performance_evaluation.updated', 'performance_evaluation.submitted', 'performance_evaluation.decision', 'performance_evaluation.signed', 'performance_evaluation.acknowledged']) expect(actions).toContain(a);
    expect(actions.filter((a) => a === 'performance_evaluation.decision')).toHaveLength(4);
  });
});

describe('salary adjustment policy (recommendation only)', () => {
  it('Super Admin defines contiguous bands; bad or duplicate policies are refused', async () => {
    const bands = [{ minScore: 0, grade: 'D', type: 'percent', value: 0 }, { minScore: 65, grade: 'C', type: 'percent', value: 2 }, { minScore: 80, grade: 'B', type: 'percent', value: 4 }, { minScore: 90, grade: 'A', type: 'percent', value: 5 }];
    expect((await c.admin.post('/api/performance-evaluations/salary-policy', { name: 'zz_test', effectiveFrom: '2000-01-01', ranges: bands.slice(1) })).status).toBe(400);
    expect((await c.admin.post('/api/performance-evaluations/salary-policy', { name: 'zz_test', effectiveFrom: '2000-01-01', ranges: [...bands, { minScore: 65, type: 'percent', value: 1 }] })).status).toBe(400);
    const r = await c.admin.post('/api/performance-evaluations/salary-policy', { name: 'zz_test policy', effectiveFrom: '2000-01-01', ranges: bands });
    expect(r.status, r.text).toBe(201);
    expect((await c.admin.post('/api/performance-evaluations/salary-policy', { name: 'zz_test again', effectiveFrom: '2000-01-01', ranges: bands })).status).toBe(409);
  });

  it('the final approval stores the band of the score, and never touches the salary', async () => {
    const salaryBefore = H.sql(`SELECT base_salary FROM employees WHERE emp_code = 'E007'`)[0]!.base_salary;
    const id = (await createAnnual(c.sup, 2025)).body.id as number;
    expect((await c.sup.put(`/api/performance-evaluations/${id}`, annualBody())).status).toBe(200);
    expect((await c.sup.post(`/api/performance-evaluations/${id}/submit`)).status).toBe(200);
    for (const cl of [c.dm, c.hr, c.admin]) expect((await cl.post(`/api/performance-evaluations/${id}/decision`, { decision: 'approved' })).status).toBe(200);
    expect(H.sql(`SELECT salary_adjustment_type, salary_adjustment_value FROM performance_evaluations WHERE id = ${id}`)[0]).toEqual({ salary_adjustment_type: 'percent', salary_adjustment_value: 2 });
    expect(H.sql(`SELECT base_salary FROM employees WHERE emp_code = 'E007'`)[0]!.base_salary).toBe(salaryBefore);
    expect((await c.hr.get(`/api/performance-evaluations/${id}`)).body.evaluation.salary_adjustment_value).toBe(2);
    expect((await c.sup.get(`/api/performance-evaluations/${id}`)).body.evaluation).not.toHaveProperty('salary_adjustment_value');
    expect((await c.hr.get(`/api/performance-evaluations/${id}`)).body.salaryPolicy).toMatchObject({ name: 'zz_test policy', effective_from: '2000-01-01' });
  });

  it('two simultaneous decisions on one step: exactly one is recorded', async () => {
    const id = (await createAnnual(c.sup, 2024)).body.id as number;
    expect((await c.sup.put(`/api/performance-evaluations/${id}`, annualBody())).status).toBe(200);
    expect((await c.sup.post(`/api/performance-evaluations/${id}/submit`)).status).toBe(200);
    const decide = () => c.dm.post(`/api/performance-evaluations/${id}/decision`, { decision: 'approved' });
    const statuses = (await Promise.all([decide(), decide()])).map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);
    expect(n(`SELECT COUNT(*) AS n FROM performance_eval_approvals WHERE evaluation_id = ${id} AND decision = 'approved' AND actor_user_id = ${uid('it_locktest')}`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'performance_evaluation' AND entity_id = '${id}' AND action = 'performance_evaluation.decision'`)).toBe(1);
    expect((await c.staff.post(`/api/performance-evaluations/${id}/cancel`, { reason: 'zz_test cleanup' })).status).toBe(200);
  });
});

describe('PDF export (read only, approved evaluations only)', () => {
  const exp = (cl: Client, id: number) => cl.get(`/api/performance-evaluations/${id}/export`);
  const displayName = (username: string) => String(H.sql(`SELECT display_name FROM users WHERE username = '${username}'`)[0]!.display_name);
  /** every key of a JSON value, recursively */
  const keysOf = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keysOf) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : []);

  it('an approved and acknowledged evaluation: scores, approval history with names and times, signatures, file name', async () => {
    const r = await exp(c.hr, annualId);
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get('cache-control')).toContain('no-store');
    const b = r.body;
    expect(b.document.filename).toBe('Performance-Evaluation-E007-2026.pdf');
    expect(b.document.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(b.employee).toMatchObject({ code: 'E007' });
    expect(b.employee).toHaveProperty('position');
    expect(b.employee).toHaveProperty('department');
    expect(b.evaluation).toMatchObject({ id: annualId, type: 'annual', cycleYear: 2026, status: 'completed', round: 2, totalScore: 75.5, grade: 'C+', result: 'เกรด C+',
      strengths: 'zz_test strengths', recommendation: 'zz_test recommendation', comment: 'zz_test comment', employeeComment: 'zz_test acknowledged', evaluator: displayName('it_payroll') });
    expect(b.criteria).toHaveLength(10);
    expect((b.criteria as Array<{ score: number; criterion: string }>).every((x) => x.score === 4 && /[฀-๿]/.test(x.criterion))).toBe(true); // Thai text as stored
    expect(b.breakdown.total).toBe(75.5);
    expect(b.kpi).toEqual({ kpi_dept: 80, kpi_personal: 70 });
    expect(b.attendance).toMatchObject({ late_count: 6, absent_days: 4, warning_count: 1 });
    const approvals = b.approvals as Array<{ round: number; label: string; decision: string; actor: string | null; comment: string | null; decidedAt: string | null }>;
    // the returned first round stays in the history; the approved round names every approver
    expect(approvals.find((a) => a.round === 1 && a.decision === 'rejected')).toMatchObject({ label: 'ผู้จัดการฝ่าย/แผนก', actor: displayName('it_locktest'), comment: 'zz_test please re-check KPI' });
    expect(approvals.filter((a) => a.round === 2).map((a) => [a.label, a.decision, a.actor])).toEqual([
      ['ผู้บังคับบัญชาโดยตรง', 'approved', displayName('it_payroll')],
      ['ผู้จัดการฝ่าย/แผนก', 'approved', displayName('it_locktest')],
      ['ฝ่ายทรัพยากรบุคคล (HR Manager)', 'approved', displayName('it_manager')],
      ['กรรมการผู้จัดการ (MD)', 'approved', displayName('it_admin')],
    ]);
    expect(approvals.filter((a) => a.round === 2).every((a) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(a.decidedAt ?? ''))).toBe(true);
    expect((b.signatures as Array<{ type: string; name: string }>).map((s) => [s.type, s.name])).toEqual([['evaluator', displayName('it_payroll')], ['employee_ack', displayName('it_employee')]]);
  });

  it('the same access as viewing: approvers, the supervisor line and the employee themselves; nobody else', async () => {
    for (const cl of [c.staff, c.admin, c.sup, c.dm, c.employee]) expect((await exp(cl, annualId)).status).toBe(200);
    expect((await exp(c.anon, annualId)).status).toBe(401);
    expect((await exp(c.hr, 999_999)).status).toBe(404);
  });

  it('never contains salary, salary recommendation or payroll data, even for HR who sees the recommendation', async () => {
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${empId('E007')} AND cycle_year = 2025`)[0]!.n);
    expect((await c.hr.get(`/api/performance-evaluations/${id}`)).body.evaluation.salary_adjustment_value).toBe(2); // HR sees it on screen
    for (const cl of [c.hr, c.admin]) {
      const r = await exp(cl, id);
      expect(r.status, r.text).toBe(200);
      const keys = keysOf(r.body).join(' ');
      expect(keys).not.toMatch(/salary|payroll|payslip|bank|tax|wage|object_key|sha256|\bip\b|user_agent/i);
      expect(r.text).not.toMatch(/salary|base_salary|zz_test policy/i);
    }
  });

  it('exporting changes nothing but the audit trail; a later authorised change is in the next export', async () => {
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${empId('E007')} AND cycle_year = 2025`)[0]!.n);
    const snapshot = () => JSON.stringify([H.sql(`SELECT * FROM performance_evaluations WHERE id = ${id}`), H.sql(`SELECT * FROM performance_eval_approvals WHERE evaluation_id = ${id} ORDER BY id`),
      H.sql(`SELECT * FROM performance_eval_scores WHERE evaluation_id = ${id} ORDER BY id`), H.sql(`SELECT base_salary FROM employees WHERE emp_code = 'E007'`)]);
    const before = snapshot();
    const audits = n(`SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'performance_evaluation' AND entity_id = '${id}' AND action = 'performance_evaluation.exported'`);
    const first = await exp(c.hr, id);
    expect(first.body.evaluation).toMatchObject({ status: 'approved', employeeComment: null });
    expect(snapshot()).toBe(before);
    expect(n(`SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'performance_evaluation' AND entity_id = '${id}' AND action = 'performance_evaluation.exported'`)).toBe(audits + 1);
    // the employee acknowledges through the workflow: the next document shows it, under a new data version
    expect((await c.employee.post(`/api/performance-evaluations/${id}/signature`, { signatureType: 'employee_ack', dataUrl: png, comment: 'zz_test ack 2025' })).status).toBe(200);
    const second = await exp(c.hr, id);
    expect(second.body.evaluation).toMatchObject({ status: 'completed', employeeComment: 'zz_test ack 2025' });
    expect(second.body.document.version).toBeGreaterThan(first.body.document.version);
  }, 120_000); // several wrangler SQL calls

  it('draft, pending, returned and cancelled evaluations are not exported (and the page is told so)', async () => {
    const id = (await createAnnual(c.sup, 2023)).body.id as number;
    const check = async (status: string) => {
      expect(H.sql(`SELECT status FROM performance_evaluations WHERE id = ${id}`)[0]!.status).toBe(status);
      for (const cl of [c.hr, c.sup]) {
        expect((await exp(cl, id)).status, status).toBe(409);
        expect((await cl.get(`/api/performance-evaluations/${id}`)).body.access.export, status).toBe(false);
      }
    };
    await check('draft');
    expect((await c.sup.put(`/api/performance-evaluations/${id}`, annualBody())).status).toBe(200);
    expect((await c.sup.post(`/api/performance-evaluations/${id}/submit`)).status).toBe(200);
    await check('pending_approval');
    expect((await c.dm.post(`/api/performance-evaluations/${id}/decision`, { decision: 'approved' })).status).toBe(200);
    await check('pending_approval'); // part of the chain approved is still incomplete
    expect((await c.hr.post(`/api/performance-evaluations/${id}/decision`, { decision: 'rejected', comment: 'zz_test returned' })).status).toBe(200);
    await check('rejected');
    expect((await c.staff.post(`/api/performance-evaluations/${id}/cancel`, { reason: 'zz_test cleanup' })).status).toBe(200);
    await check('cancelled');
    // the employee never learns of an unapproved evaluation about themselves: 404, not 409
    expect((await exp(c.employee, id)).status).toBe(404);
    expect((await c.hr.get(`/api/performance-evaluations/${annualId}`)).body.access.export).toBe(true);
  }, 120_000);
});

describe('probation checkpoints', () => {
  let probId = 0;
  it('the schedule creates 7/15/30/60/90 once, from the hire date (day 1), with the supervisor as evaluator', async () => {
    const co = (await c.admin.post('/api/m/companies', { code: 'ZZPE', name: 'zz_test performance', active: true })).body.id;
    const hire = addDays(today, -19);
    const r = await c.admin.post('/api/m/employees', { emp_code: 'ZPE001', first_name: 'zz_test', last_name: 'probation', company_id: co, hire_date: hire, employment_type: 'probation', status: 'probation', base_salary: 15000, manager_id: empId('E003') });
    expect(r.status, r.text).toBe(201);
    probId = r.body.id;
    const run = await c.admin.post('/api/performance-evaluations/admin/run-schedule', {});
    expect(run.status, run.text).toBe(200);
    const rows = H.sql(`SELECT v.checkpoint_day, v.due_date, t.code, v.evaluator_user_id FROM performance_evaluations v JOIN performance_eval_templates t ON t.id = v.template_id WHERE v.employee_id = ${probId} ORDER BY v.checkpoint_day`);
    expect(rows).toEqual([7, 15, 30, 60, 90].map((d) => ({ checkpoint_day: d, due_date: addDays(hire, d - 1), code: d <= 15 ? 'PROBATION_7_15' : 'PROBATION_30_60_90', evaluator_user_id: uid('it_payroll') })));
    expect((await c.admin.post('/api/performance-evaluations/admin/run-schedule', {})).body.created).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM performance_evaluations WHERE employee_id = ${probId}`)).toBe(5);
  }, 120_000); // two schedule runs and several wrangler SQL calls

  it('7-day checkpoint uses the 4-level scale and the interim chain ends at HR', async () => {
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${probId} AND checkpoint_day = 7`)[0]!.n);
    expect((await c.sup.put(`/api/performance-evaluations/${id}`, { scores: scoresOf('PROBATION_7_15', 5) })).status).toBe(400);
    const r = await c.sup.put(`/api/performance-evaluations/${id}`, { scores: scoresOf('PROBATION_7_15', 3) });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ totalScore: 75, result: 'ผ่านเกณฑ์' });
    expect((await c.sup.post(`/api/performance-evaluations/${id}/submit`)).status).toBe(200);
    expect(H.sql(`SELECT step_code FROM performance_eval_approvals WHERE evaluation_id = ${id} ORDER BY step`).map((x) => x.step_code)).toEqual(['supervisor', 'department_manager', 'hr']);
    expect((await c.dm.post(`/api/performance-evaluations/${id}/decision`, { decision: 'approved' })).status).toBe(200);
    const done = await c.hr.post(`/api/performance-evaluations/${id}/decision`, { decision: 'approved' });
    expect(done.body.status).toBe('approved');
  });

  it('PDF export of an approved checkpoint with every optional field empty: nothing is filled in', async () => {
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${probId} AND checkpoint_day = 7`)[0]!.n);
    const r = await c.hr.get(`/api/performance-evaluations/${id}/export`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.document.filename).toMatch(/^Performance-Evaluation-ZPE001-Probation-D7-\d{4}-\d{2}-\d{2}\.pdf$/);
    // ZPE001 has no position or department, and nobody wrote a comment: null, never a guessed value
    expect(r.body.employee).toMatchObject({ code: 'ZPE001', position: null, department: null, company: 'zz_test performance' });
    expect(r.body.evaluation).toMatchObject({ type: 'probation', checkpointDay: 7, scoreScale: [4, 3, 2, 1], totalScore: 75, result: 'ผ่านเกณฑ์',
      strengths: null, improvements: null, recommendation: null, comment: null, employeeComment: null, grade: null, probationDecision: null });
    expect(r.body.kpi).toBeNull();
    expect(r.body.breakdown).toBeNull();
    expect(r.body.signatures).toEqual([]);
    expect((r.body.criteria as Array<{ score: number; comment: null }>).every((x) => x.score === 3 && x.comment === null)).toBe(true);
    expect((r.body.approvals as Array<{ label: string }>).map((a) => a.label)).toEqual(['ผู้บังคับบัญชาโดยตรง', 'ผู้จัดการฝ่าย/แผนก', 'ฝ่ายทรัพยากรบุคคล (HR Manager)']);
  });

  it('90-day checkpoint: PDF bands, a probation decision is required, the chain ends at the MD', async () => {
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${probId} AND checkpoint_day = 90`)[0]!.n);
    const r = await c.sup.put(`/api/performance-evaluations/${id}`, { scores: scoresOf('PROBATION_30_60_90', 4) });
    expect(r.body).toMatchObject({ totalScore: 80, result: 'ผ่านระดับยอดเยี่ยม' });
    expect((await c.sup.post(`/api/performance-evaluations/${id}/submit`)).status).toBe(409);
    expect((await c.sup.put(`/api/performance-evaluations/${id}`, { scores: scoresOf('PROBATION_30_60_90', 3), probationDecision: 'extend' })).status).toBe(400);
    const ok = await c.sup.put(`/api/performance-evaluations/${id}`, { scores: scoresOf('PROBATION_30_60_90', 3), probationDecision: 'extend', probationExtendDays: 30 });
    expect(ok.body).toMatchObject({ totalScore: 60, result: 'ผ่านระดับปานกลาง' });
    expect((await c.sup.post(`/api/performance-evaluations/${id}/submit`)).status).toBe(200);
    expect(H.sql(`SELECT step_code FROM performance_eval_approvals WHERE evaluation_id = ${id} ORDER BY step`).map((x) => x.step_code)).toEqual(['supervisor', 'department_manager', 'hr', 'md']);
    expect(H.sql(`SELECT status FROM employees WHERE id = ${probId}`)[0]!.status).toBe('probation'); // a recommendation never changes the employee
  });

  it('HR cancels with a reason; the checkpoint can then be recreated; the employee and supervisor cannot cancel', async () => {
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${probId} AND checkpoint_day = 15`)[0]!.n);
    expect((await c.sup.post(`/api/performance-evaluations/${id}/cancel`, { reason: 'x' })).status).toBe(403);
    expect((await c.staff.post(`/api/performance-evaluations/${id}/cancel`, {})).status).toBe(400);
    expect((await c.staff.post(`/api/performance-evaluations/${id}/cancel`, { reason: 'zz_test duplicate' })).status).toBe(200);
    // the daily schedule respects the cancellation: it never recreates a checkpoint that exists in any status
    expect((await c.admin.post('/api/performance-evaluations/admin/run-schedule', {})).status).toBe(200);
    expect(n(`SELECT COUNT(*) AS n FROM performance_evaluations WHERE employee_id = ${probId} AND checkpoint_day = 15 AND status <> 'cancelled'`)).toBe(0);
    const again = await c.staff.post('/api/performance-evaluations', { employeeId: probId, templateId: tpl.PROBATION_7_15!.id, dueDate: today, checkpointDay: 15 });
    expect(again.status, again.text).toBe(201);
  }, 120_000);

  it('a resigned employee\'s unsubmitted drafts are cancelled by the schedule; submitted ones are kept', async () => {
    H.sql(`UPDATE employees SET status = 'resigned', termination_date = '${today}' WHERE id = ${probId}`);
    const run = await c.admin.post('/api/performance-evaluations/admin/run-schedule', {});
    expect(run.body.cancelled).toBeGreaterThanOrEqual(2);
    const left = H.sql(`SELECT checkpoint_day, status FROM performance_evaluations WHERE employee_id = ${probId} AND status <> 'cancelled' ORDER BY checkpoint_day`);
    expect(left).toEqual([{ checkpoint_day: 7, status: 'approved' }, { checkpoint_day: 90, status: 'pending_approval' }]);
  });
});

describe('scope across departments', () => {
  it('a supervisor and a department manager never see another line\'s evaluations', async () => {
    // E006 is on probation: depending on today's date the schedule may already have created this checkpoint (409)
    const r = await c.staff.post('/api/performance-evaluations', { employeeId: empId('E006'), templateId: tpl.PROBATION_30_60_90!.id, dueDate: today, checkpointDay: 30 });
    expect([201, 409], r.text).toContain(r.status);
    const id = Number(H.sql(`SELECT id AS n FROM performance_evaluations WHERE employee_id = ${empId('E006')} AND checkpoint_day = 30 AND status <> 'cancelled'`)[0]!.n);
    for (const cl of [c.sup, c.dm, c.employee]) {
      expect((await cl.get(`/api/performance-evaluations/${id}`)).status).toBe(404);
      expect((await cl.put(`/api/performance-evaluations/${id}`, { scores: scoresOf('PROBATION_30_60_90', 3) })).status).toBe(404);
      expect(((await cl.get('/api/performance-evaluations')).body as Array<{ id: number }>).some((x) => x.id === id)).toBe(false);
    }
    expect((await c.hr.get(`/api/performance-evaluations/${id}`)).status).toBe(200);
  });
  it('the eligible list of a supervisor holds only direct reports', async () => {
    const r = await c.sup.get('/api/performance-evaluations/eligible-employees');
    expect((r.body as Array<{ emp_code: string }>).map((x) => x.emp_code)).toEqual(['E007']);
    expect(((await c.employee.get('/api/performance-evaluations/eligible-employees')).body as unknown[]).length).toBe(0);
  });
});

describe('scope across companies', () => {
  // it_locktest (E004) gets HR evaluation rights without employees.all: its HR access must stop at its own company
  let otherId = 0;
  let ownId = 0;
  beforeAll(async () => {
    H.sql(`INSERT INTO roles (code, name, description, privileged, system) VALUES ('zz_test_hr_scoped', 'zz_test scoped HR', 'zz_test', 0, 0);
      INSERT INTO role_permissions (role_id, permission) SELECT id, 'performance_evaluation.manage' FROM roles WHERE code = 'zz_test_hr_scoped';
      INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u, roles r WHERE u.username = 'it_locktest' AND r.code = 'zz_test_hr_scoped';`);
    const co = Number(H.sql(`SELECT id FROM companies WHERE code = 'ZZPE'`)[0]!.id);
    const e = await c.admin.post('/api/m/employees', { emp_code: 'ZPE002', first_name: 'zz_test', last_name: 'other company', company_id: co, hire_date: addDays(today, -400), employment_type: 'permanent', status: 'active', base_salary: 15000 });
    expect(e.status, e.text).toBe(201);
    const r = await createAnnual(c.staff, 2026, e.body.id);
    expect(r.status, r.text).toBe(201);
    otherId = r.body.id;
    ownId = Number(H.sql(`SELECT v.id AS n FROM performance_evaluations v JOIN employees e ON e.id = v.employee_id WHERE e.emp_code = 'E006' AND v.status <> 'cancelled'`)[0]!.n);
  });
  afterAll(() => {
    H.sql(`DELETE FROM user_roles WHERE role_id = (SELECT id FROM roles WHERE code = 'zz_test_hr_scoped');
      DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE code = 'zz_test_hr_scoped');
      DELETE FROM roles WHERE code = 'zz_test_hr_scoped';`);
  });

  it('HR access without employees.all covers the own company only (404 elsewhere, no IDOR)', async () => {
    expect((await c.dm.get(`/api/performance-evaluations/${ownId}`)).status).toBe(200);
    expect((await c.dm.get(`/api/performance-evaluations/${otherId}`)).status).toBe(404);
    expect((await c.dm.put(`/api/performance-evaluations/${otherId}`, annualBody())).status).toBe(404);
    expect((await c.dm.post(`/api/performance-evaluations/${otherId}/cancel`, { reason: 'zz_test' })).status).toBe(404);
    const res = await c.dm.get('/api/performance-evaluations');
    const list = res.body as Array<{ id: number }>;
    expect(list.some((x) => x.id === ownId)).toBe(true);
    expect(list.some((x) => x.id === otherId)).toBe(false);
  });

  it('cannot list or create for another company\'s employees', async () => {
    const eligible = (await c.dm.get('/api/performance-evaluations/eligible-employees')).body as Array<{ emp_code: string }>;
    expect(eligible.some((x) => x.emp_code === 'E006')).toBe(true);
    expect(eligible.some((x) => x.emp_code.startsWith('ZPE'))).toBe(false);
    expect((await createAnnual(c.dm, 2027, empId('ZPE002'))).status).toBe(404);
  });

  it('PDF export of another company\'s approved evaluation is refused (404, as for viewing)', async () => {
    // ZPE002 has no supervisor: HR (evaluator) submits, both line steps are skipped, HR Manager and MD approve
    expect((await c.staff.put(`/api/performance-evaluations/${otherId}`, annualBody())).status).toBe(200);
    expect((await c.staff.post(`/api/performance-evaluations/${otherId}/submit`)).status).toBe(200);
    for (const cl of [c.hr, c.admin]) expect((await cl.post(`/api/performance-evaluations/${otherId}/decision`, { decision: 'approved' })).status).toBe(200);
    expect(H.sql(`SELECT status FROM performance_evaluations WHERE id = ${otherId}`)[0]!.status).toBe('approved');
    expect((await c.dm.get(`/api/performance-evaluations/${otherId}/export`)).status).toBe(404); // HR of another company
    for (const cl of [c.sup, c.employee]) expect((await cl.get(`/api/performance-evaluations/${otherId}/export`)).status).toBe(404);
    const ok = await c.staff.get(`/api/performance-evaluations/${otherId}/export`); // organisation-wide HR
    expect(ok.status, ok.text).toBe(200);
    expect((ok.body.approvals as Array<{ decision: string }>).map((a) => a.decision)).toEqual(['skipped', 'skipped', 'approved', 'approved']);
  });

  it('organisation-wide HR (employees.all) still sees every company', async () => {
    expect((await c.staff.get(`/api/performance-evaluations/${otherId}`)).status).toBe(200);
    // regression: drafts of employees without a user account (E006, ZPE002) are listed for HR
    const ids = ((await c.staff.get('/api/performance-evaluations')).body as Array<{ id: number }>).map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([ownId, otherId]));
  });

  it('the schedule fallback evaluator (no supervisor account) is an HR account whose scope covers the company', async () => {
    const co = Number(H.sql(`SELECT id FROM companies WHERE code = 'ZZPE'`)[0]!.id);
    const e = await c.admin.post('/api/m/employees', { emp_code: 'ZPE003', first_name: 'zz_test', last_name: 'no supervisor', company_id: co, hire_date: addDays(today, -9), employment_type: 'probation', status: 'probation', base_salary: 15000 });
    expect(e.status, e.text).toBe(201);
    const allScope = "('*', 'employees.*', '*.all', 'employees.all')";
    const saved = H.sql(`SELECT rp.role_id, rp.permission FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.code IN ('hr_staff', 'hr_manager') AND rp.permission IN ${allScope}`);
    expect(saved.length).toBeGreaterThan(0);
    H.sql(`DELETE FROM role_permissions WHERE permission IN ${allScope} AND role_id IN (SELECT id FROM roles WHERE code IN ('hr_staff', 'hr_manager'))`);
    try {
      // no HR account reaches company ZZPE: nothing is created rather than handing it to another company's HR
      const run = await c.admin.post('/api/performance-evaluations/admin/run-schedule', {});
      expect(run.status, run.text).toBe(200);
      expect(run.body.skippedNoEvaluator).toBeGreaterThanOrEqual(1);
      expect(n(`SELECT COUNT(*) AS n FROM performance_evaluations WHERE employee_id = ${e.body.id}`)).toBe(0);
    } finally {
      H.sql(saved.map((r) => `INSERT INTO role_permissions (role_id, permission) VALUES (${Number(r.role_id)}, '${String(r.permission)}');`).join(' '));
    }
    expect((await c.admin.post('/api/performance-evaluations/admin/run-schedule', {})).status).toBe(200);
    expect(H.sql(`SELECT DISTINCT evaluator_user_id AS n FROM performance_evaluations WHERE employee_id = ${e.body.id}`).map((r) => Number(r.n))).toEqual([uid('it_staff')]);
    expect(n(`SELECT COUNT(*) AS n FROM performance_evaluations WHERE employee_id = ${e.body.id}`)).toBe(5);
  }, 120_000);
});
