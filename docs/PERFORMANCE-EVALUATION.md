# Employee Performance Evaluation

Operations guide for HR (Thai): [PERFORMANCE-EVALUATION-OPERATIONS.md](PERFORMANCE-EVALUATION-OPERATIONS.md).
Production checklist: [PERFORMANCE-EVALUATION-PRODUCTION-CHECKLIST.md](PERFORMANCE-EVALUATION-PRODUCTION-CHECKLIST.md).

## Overview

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
| same workbook, sheet "การคำนวน" | salary increase relative to the grades present in each evaluation group (reference 5%, step = rate ÷ grade levels) | **partly**: fixed bands per company (note 2) |
| product requirement | 7/15-day checkpoints on a 4-level scale `[4, 3, 2, 1]`, 12 criteria | yes |

Note 1: the generic "Staff" column of sheet "เกณฑ์" puts its 15% on *KPI ฝ่าย/แผนก/หน่วย*, while the per-department
staff columns split 4/4 between *KPI ฝ่าย/แผนก* (Accounting, Secretary, Online Sales, QC) and *KPI ฝ่าย/แผนก/หน่วย*
(Admin, IT, Graphic Design, HR). The ANNUAL_STAFF template stores it as `kpi_dept` 15%; the weight and the result are
the same, only the label differs.

Note 2 (known gap): sheet "การคำนวน" makes the raise **relative to the cycle's results**. After all grades are known,
each evaluation group (the sheet names two) is looked at separately. The highest grade that occurs in the group gets the
company rate (reference 5%), each lower grade that occurs gets the previous rate minus a step, and
step = company rate ÷ number of grade levels present in the group. The same grade can therefore earn different
percentages in different groups and years. The system stores one fixed band table per company (score → grade →
percent or amount, with an effective date), applied at each final approval. It cannot reproduce the per-group, relative
table on its own. The sheet does not define which employees form each group, or what grades outside a group's range
get, so this was not built. Interim process: once a cycle's scores are final (all reviews at the MD step), a Super
Admin derives the percentages from the grades present, enters the policy, and only then does the MD approve. This is
exact only when every group ends up with the same grade levels. Proposal: a cycle-level "salary recommendation run"
per company, cycle year and evaluation group. It needs the group definition and the out-of-range rule confirmed by
HR / management first.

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

**Operational step after release:** a Super Admin assigns the role *Managing Director (MD)* to the real MD account
(ผู้ใช้ระบบ `/admin/users` → edit the user → add the role, keeping the existing ones). Until then annual and 90-day
evaluations wait at the MD step. See the production checklist for the company-scope rule below.

## Roles and permissions

| Role | `performance_evaluation.view` | `performance_evaluation.manage` | Decides step | Company scope |
|---|---|---|---|---|
| super_admin | yes (`*`) | yes (`*`) | – (is not a step role; salary policy and the schedule run are Super Admin only) | all |
| hr_admin | yes | yes | – | from its other permissions |
| hr_manager | yes | yes | 3 HR | `employees.all` in production → all companies |
| hr_staff | yes | yes | – (fallback evaluator) | `employees.all` in production → all companies |
| managing_director | yes | – | 4 MD | **none of its own**: the linked employee's company, or all companies if the account also holds `employees.all` |
| every other role (employee, acc_*, hr_leader, hr_payroll, payroll_officer, …) | yes | – | 1 / 2 when the user is the supervisor / department manager | – |

- `view` only opens the page and API (requests without it get 403); the rows each user sees are decided per evaluation
  (below). 0026 granted it to every role that existed then; a role created later needs it added in บทบาท & สิทธิ์.
- Company scope: `employees.all` (or `*`, `employees.*`, `*.all`) = every company, otherwise the company of the employee
  record linked to the account. An account without either reaches no company as HR or MD.

## Access

- HR (`performance_evaluation.manage`) and the MD role: every evaluation **within their company scope**.
- Supervisor and department manager: evaluations of their reporting line. Evaluator and assigned approvers: that evaluation.
- The evaluated employee: only after approval, read-only, and signs the acknowledgement (`completed`).
- Salary recommendation fields, and the applicable policy of an annual review (`salaryPolicy` in `GET /:id`), are
  returned only to HR, MD and Super Admin.
- Out-of-scope evaluations answer 404, not 403.

## Salary adjustment

On the final approval of an annual review, the active policy for the company (company-specific first, then the
all-companies policy) with `effective_from <= due date` gives the band of the total score; its type and value are stored
on the evaluation. **No salary, employee, payroll or payslip row is changed.** An actual pay change goes through the
existing salary / pay-item workflow and its own authorisation.

- Bands are entered as start scores only (first band starts at 0, each band ends where the next begins, the last ends at
  100), so bands can neither overlap nor leave gaps; 1–20 bands; percent 0–100 or an amount. One active policy per
  company (or all companies) and effective date; the policy and its bands are saved in one D1 batch.
- No policy: the detail page tells HR / MD / Super Admin that no recommendation will be (or was) made; the approval
  itself is not blocked.
- Production has no policy until a Super Admin enters one (`/admin/salary-policy`). The values are decided by
  management, never by the system, following the interim process of note 2.

## Probation schedule

Both daily crons (`5 17 * * *` = 00:05 and `5 1 * * *` = 08:05 Bangkok) run `runPerformanceEvaluationSchedule` next to
the probation job (independent: `Promise.allSettled`), with "today" in Bangkok time.

- Creates the five checkpoints once for employees on `probation` hired within 120 days (day N = hire date + N − 1),
  including checkpoints whose due date has already passed (they show as overdue drafts; HR cancels the ones that will
  not be done, with a reason).
- Evaluator: the supervisor's active account; fallback: the first active HR Staff, then HR Manager account whose company
  scope covers the employee. No such account → the employee is skipped (`skippedNoEvaluator`), never handed to another
  company's HR.
- Idempotent: a checkpoint is inserted only when no non-cancelled row exists, backed by a partial unique index.
- Cancels only never-submitted drafts of employees who resigned / were terminated, or who left probation before the
  checkpoint's due date.
- A run that creates, cancels or skips anything writes one `audit_logs` row: action `performance_evaluation.schedule`,
  user `system`, details `{today, created, cancelled, skippedNoEvaluator}`. A Super Admin can also run it on demand
  (`POST /api/performance-evaluations/admin/run-schedule`).

## PDF export

The detail dialog shows **บันทึก PDF** only when the server says the evaluation is exportable (`access.export` of
`GET /api/performance-evaluations/:id`): status `approved` or `completed` (approved, then acknowledged by the employee),
and every step of the current submission approved or skipped by the chain rules. Drafts, pending, returned and
cancelled evaluations have no button, and the API refuses them (409).

- **Data.** `GET /api/performance-evaluations/:id/export` returns an allowlisted payload read fresh on every call
  (API responses are `no-store`): company, employee code, name, position, department; type, template, round, due date,
  evaluator; criteria with scores and comments; annual components, KPI and attendance figures; total, grade, result,
  probation decision; comments; the approval history of every submission (step, approver name, decision, Bangkok time,
  comment); the signature records (type, name, time). Missing values stay empty (shown as "—"), nothing is inferred.
  Position and department are the employee record on the day of export (the evaluation does not snapshot them); the
  document says so.
- **Never in it.** Salary, the salary recommendation, policy, payroll, bank or tax data, signature images, IP and user
  agent. Tests check the keys and the text of the payload.
- **Access.** Same rule as viewing: HR / MD within their company scope, the supervisor line, the evaluator, the
  approvers, and the employee for their own approved evaluation. Anyone else gets 404, also for another company's
  evaluation. Exporting writes only an audit record (`performance_evaluation.exported`).
- **Rendering.** The browser prints the document (`src/web/pages/performance-evaluation-pdf.ts`, styles `.eval-doc` in
  `styles.css`) on a named A4 page, so Thai is shaped by the browser's text engine with the system Thai font, like the
  payslip and the org chart. The suggested file name is `Performance-Evaluation-{employee-code}-{period}.pdf` (period:
  the year, or `Probation-D{day}-{due date}`); the user chooses "Save as PDF" in the print dialog. The document is
  marked `translate="no"`, so it stays in Thai whatever the UI language.
- **Current state.** Each click fetches the data again; the footer shows the generation time, the last data update and
  the data version. A document saved earlier is not updated by later changes; the footer tells readers to use a newly
  issued one.

Why not a server-generated file: the Worker has no PDF library, and the usual Worker option (pdf-lib with fontkit)
does not apply the font's mark positioning, so Thai vowels and tone marks overlap. A one-click server-side file with
correct Thai would need Cloudflare Browser Rendering (a paid binding and a new dependency); it can replace the print step
later without changing the export API.

## Approver substitution (not available)

There is no way to change an approver after submission. A step approver is fixed when the evaluation is submitted:
person steps from the reporting line at that moment (an inactive account is skipped), role steps by role. If a step is
stuck (the approver left, or is away), HR cancels the evaluation with a reason and creates it again; the cancelled one
stays as history. A design for a proper substitution is in the operations guide (proposal, not implemented).

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| A user sees no menu entry / gets 403 | the user's roles lack `performance_evaluation.view` (role created after 0026) | add the permission to that role in บทบาท & สิทธิ์ |
| Evaluation waits at "MD" | nobody holds `managing_director` in that company's scope | assign the role (production checklist) |
| MD gets "ไม่มีสิทธิ์อนุมัติแบบประเมินของบริษัทนี้" | the MD account's scope does not reach the company | link the account to an employee of that company, or give the account `employees.all` through a role |
| HR Manager cannot decide | the HR Manager is the submitter, the evaluator, or decided another step of this round | another HR Manager decides |
| "อนุมัติได้เพียงหนึ่งขั้นตอนต่อการส่งหนึ่งครั้ง" | the user already decided a step of this round | another approver; or HR cancels and recreates |
| 409 on save / submit / decision | someone else changed the evaluation first | reload and repeat |
| No salary recommendation after approval | no active policy for the company on the due date | Super Admin enters a policy; existing approvals are not recalculated |
| No probation checkpoints for an employee | status is not `probation`, hired > 120 days ago, or no evaluator in scope (`skippedNoEvaluator` in the schedule audit row) | fix the employee record / supervisor account, then wait for the next cron or run the schedule |
