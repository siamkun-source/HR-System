# Employee Performance Evaluation

Probation checkpoints (7 / 15 / 30 / 60 / 90 days) and the 2569 annual review, with a per-round approval chain,
signatures, employee acknowledgement and a Super Admin salary-adjustment policy that produces a **recommendation only**.

- Migration: `migrations/0026_employee_performance_evaluation.sql` (additive). Rollback: `scripts/rollback/0026_employee_performance_evaluation.down.sql`.
- Rules (pure functions): `src/shared/performance.ts`. API: `src/worker/routes/performance-evaluations.ts`.
  Daily job: `src/worker/lib/performance-evaluation-job.ts`. Page: `/performance/evaluations`; Super Admin page: `/admin/salary-policy`.

## Sources

HR folder "Present ระบบประเมินผลการปฏิบัติงาน" (checked against the code on 2026-12-03):

| Source | Used for | Matches the code |
|---|---|---|
| แบบประเมินผลทดลองงาน.pdf | 30/60/90-day form: 10 criteria, levels 5–1, ≥80% ผ่านระดับยอดเยี่ยม, ≥60% ผ่านระดับปานกลาง, below = ไม่ผ่าน; result pass / extend N days / fail; signed by ผู้จัดการแผนก, ผู้จัดการฝ่าย, ผู้จัดการแผนกทรัพยากรบุคคล, พนักงาน | yes |
| แบบประเมินพนักงานแบบใหม่ 2569.xlsx | annual behaviour criteria: 10 for staff, 10 for management (levels 1–5, whole numbers) | yes |
| Mเกรดและการปรับเงินเดือนปี 2569 Updated.xlsx, sheet "เกณฑ์" | component weights per group; attendance, leave and warning-letter bands | yes (see note 1) |
| same workbook, sheet Bonus2026 column AE | grade formula `<65 D, <70 C-, <75 C, <80 C+, <85 B, <90 B+, <95 A, ≥95 A+` | yes |
| same workbook, sheet "การคำนวน" | salary increase is set by the company per grade (reference 5%, stepped by grade) | configurable bands (note 2) |
| product requirement | 7/15-day checkpoints on a 4-level scale `[4, 3, 2, 1]`, 12 criteria | yes |

Note 1: the generic "Staff" column of sheet "เกณฑ์" puts its 15% on *KPI ฝ่าย/แผนก/หน่วย*, while the per-department
staff columns split 4/4 between *KPI ฝ่าย/แผนก* (Accounting, Secretary, Online Sales, QC) and *KPI ฝ่าย/แผนก/หน่วย*
(Admin, IT, Graphic Design, HR). The ANNUAL_STAFF template stores it as `kpi_dept` 15%; the weight and the result are
the same, only the label differs.

Note 2: the workbook derives each grade's percentage from the company rate and the number of grade levels in a group.
The system does not hard-code that: a Super Admin enters the resulting score bands (min score, grade, percent or
amount) with an effective date, per company or for all companies.

## Annual score

`total = Σ component percent × weight / 100`, components: KPI องค์กร, KPI ฝ่าย/แผนก, KPI ฝ่าย/แผนก/หน่วย, KPI บุคคล,
behaviour (criteria score as % of the maximum), attendance (late + absent per year: <8 → 100, 8–16 → 80, 17–24 → 60,
25–32 → 40, >32 → 0), leave (personal + sick: <10 → 100, 10–18 → 80, 19–27 → 60, 28–36 → 40, >36 → 0), warning letters
(100 − 10 per letter, 0 from 10 letters).

| Group | KPI org | KPI dept | KPI unit | KPI personal | Behaviour | Attendance | Leave | Warning |
|---|---|---|---|---|---|---|---|---|
| MD / AMD / MGR | 50 | 15 | – | – | 15 | 5 | 10 | 5 |
| Head of Department | – | 15 | 50 | – | 15 | 5 | 10 | 5 |
| Staff | – | 15 | – | 50 | 5 | 10 | 15 | 5 |

## Approval chain

One row per step per submission round (`performance_eval_approvals`); a returned evaluation is edited and resubmitted
as the next round, and earlier rounds stay as history.

| Step | Decided by | Probation 7/15/30/60 | Probation 90 | Annual |
|---|---|---|---|---|
| 1 ผู้บังคับบัญชาโดยตรง | the employee's `manager_id` user | ✓ | ✓ | ✓ |
| 2 ผู้จัดการฝ่าย/แผนก | the supervisor's supervisor (departments have no manager column) | ✓ | ✓ | ✓ |
| 3 HR | role `hr_manager` | ✓ | ✓ | ✓ |
| 4 MD | role `managing_director` (created by 0026, assigned to nobody) | – | ✓ | ✓ |

- A person step without an active user account, or one held by the evaluated employee or by the same person as an
  earlier step, is recorded as `skipped` with the reason. The submitting supervisor signs their own step by submitting.
- Nobody approves their own evaluation, the submitter never approves another step of the same round, one person decides
  at most one step per round, and the evaluator never decides the HR or MD step.
- Rejection requires a reason and returns the evaluation to the evaluator (`rejected`, editable).
- Every state change runs in one D1 batch guarded by the row's `version`: concurrent submissions or decisions get 409.
- Audit actions: `performance_evaluation.created / updated / submitted / decision / cancelled / signed /
  acknowledged / schedule_run`, `salary_policy.created / deactivated`.

**Operational step after release:** a Super Admin assigns the role *Managing Director (MD)* to the real MD account in
บทบาท & สิทธิ์. Until then annual and 90-day evaluations wait at the MD step.

## Access

- Every role has `performance_evaluation.view` (opens the page; super_admin has `*`), because a supervisor may hold a
  role without the employee role. The page and API only return evaluations related to the user, as below.
  A role created later needs the permission added for its holders to see the page.
- HR (`performance_evaluation.manage`: hr_admin, hr_manager, hr_staff) and the MD role: every evaluation **within their
  company scope** (`employees.all` = all companies, otherwise their own company), as everywhere else in the system.
- Supervisor and department manager: evaluations of their reporting line. Evaluator and assigned approvers: that evaluation.
- The evaluated employee: only after approval, read-only, and signs the acknowledgement (`completed`).
- Salary recommendation fields are returned only to HR, MD and Super Admin.
- Out-of-scope evaluations answer 404, not 403.

## Salary adjustment

On the final approval of an annual review, the active policy for the company (company-specific first, then the
all-companies policy) with `effective_from <= due date` gives the band of the total score; its type and value are stored
on the evaluation. **No salary, employee, payroll or payslip row is changed.** An actual pay change goes through the
existing salary / pay-item workflow and its own authorisation.

## Probation schedule

Both daily crons run `runPerformanceEvaluationSchedule` next to the probation job (independent: `Promise.allSettled`).
It creates the five checkpoints once for employees on `probation` hired within 120 days (day N = hire date + N − 1),
with the supervisor as evaluator (fallback: an active HR Staff / HR Manager account). It cancels only never-submitted
drafts of employees who resigned / were terminated, or who left probation before the checkpoint's due date.
