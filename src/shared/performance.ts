/**
 * Employee performance evaluation rules (probation checkpoints and the annual review). Pure functions shared by the
 * Worker, the scheduled job, the web page and the unit tests.
 *
 * Sources (HR folder "Present ระบบประเมินผลการปฏิบัติงาน"):
 * - แบบประเมินผลทดลองงาน.pdf: 10 criteria, levels 5–1, 80% excellent pass, 60% pass; signed by the department
 *   manager, the division manager, the HR manager and the employee.
 * - Mเกรดและการปรับเงินเดือนปี 2569 Updated.xlsx, sheet "เกณฑ์": component weights per group, the attendance,
 *   leave and warning-letter bands, and the grade bands of the 2569 annual review (column AE of sheet Bonus2026).
 * - แบบประเมินพนักงานแบบใหม่ 2569.xlsx: the 10 behaviour criteria for staff and for management (levels 1–5).
 * The 7- and 15-day checkpoints use a 4-level scale [4, 3, 2, 1] (product requirement).
 */
import { addDays } from './payroll';

export const PROBATION_CHECKPOINTS = [7, 15, 30, 60, 90] as const;
export type ProbationCheckpoint = (typeof PROBATION_CHECKPOINTS)[number];
export const isProbationCheckpoint = (n: number): n is ProbationCheckpoint => (PROBATION_CHECKPOINTS as readonly number[]).includes(n);

/** Date of probation day `day`; the hire date is day 1 (the convention of the probation automation). */
export function probationDueDate(hireDate: string, day: number): string {
  return addDays(hireDate, day - 1);
}

export const EVALUATION_STATUSES = ['draft', 'pending_approval', 'rejected', 'approved', 'completed', 'cancelled'] as const;
export type EvaluationStatus = (typeof EVALUATION_STATUSES)[number];
export const EDITABLE_STATUSES: readonly EvaluationStatus[] = ['draft', 'rejected'];

export const ANNUAL_COMPONENTS = ['kpi_org', 'kpi_dept', 'kpi_unit', 'kpi_personal', 'behavior', 'attendance', 'leave', 'warning'] as const;
export type AnnualComponent = (typeof ANNUAL_COMPONENTS)[number];
export type AnnualWeights = Record<AnnualComponent, number>;
export const KPI_COMPONENTS = ['kpi_org', 'kpi_dept', 'kpi_unit', 'kpi_personal'] as const;
export type KpiComponent = (typeof KPI_COMPONENTS)[number];
export const COMPONENT_LABELS: Record<AnnualComponent, string> = {
  kpi_org: 'KPI องค์กร',
  kpi_dept: 'KPI ฝ่าย/แผนก',
  kpi_unit: 'KPI ฝ่าย/แผนก/หน่วย',
  kpi_personal: 'KPI บุคคล',
  behavior: 'พฤติกรรม',
  attendance: 'การมาทำงาน (สาย+ขาด)',
  leave: 'การหยุดงาน (กิจ+ป่วย)',
  warning: 'หนังสือเตือน',
};

/** Weights of the 2569 annual review per group (sheet "เกณฑ์"); every group sums to 100. */
export const ANNUAL_WEIGHTS: Record<'management' | 'head' | 'staff', AnnualWeights> = {
  // MD / AMD / MGR
  management: { kpi_org: 50, kpi_dept: 15, kpi_unit: 0, kpi_personal: 0, behavior: 15, attendance: 5, leave: 10, warning: 5 },
  // Head of Department
  head: { kpi_org: 0, kpi_dept: 15, kpi_unit: 50, kpi_personal: 0, behavior: 15, attendance: 5, leave: 10, warning: 5 },
  // Staff (Accounting, Secretary, Online Sales, Admin, IT, Graphic Design, QC, HR)
  staff: { kpi_org: 0, kpi_dept: 15, kpi_unit: 0, kpi_personal: 50, behavior: 5, attendance: 10, leave: 15, warning: 5 },
};

export function parseWeights(json: string): AnnualWeights {
  const raw = JSON.parse(json) as Partial<Record<string, unknown>>;
  const w = {} as AnnualWeights;
  for (const k of ANNUAL_COMPONENTS) {
    const v = Number(raw[k] ?? 0);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw new Error(`invalid weight ${k}`);
    w[k] = v;
  }
  const sum = ANNUAL_COMPONENTS.reduce((a, k) => a + w[k], 0);
  if (Math.abs(sum - 100) > 1e-9) throw new Error(`weights must sum to 100 (got ${sum})`);
  return w;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Percent of the maximum for criterion scores on a scale (e.g. [4,3,2,1] or [5,4,3,2,1]). */
export function scorePercent(scores: readonly number[], scale: readonly number[]): number {
  if (!scores.length || !scale.length) return 0;
  const max = Math.max(...scale);
  return round2((scores.reduce((a, s) => a + s, 0) / (scores.length * max)) * 100);
}

/** Probation result. 7/15 days: pass at the template's pass percent. 30/60/90 days (PDF form): ≥80 excellent, ≥60 pass. */
export function probationResult(percent: number, passPercent: number, excellentPercent: number | null): string {
  if (excellentPercent !== null && percent >= excellentPercent) return 'ผ่านระดับยอดเยี่ยม';
  if (percent >= passPercent) return excellentPercent !== null ? 'ผ่านระดับปานกลาง' : 'ผ่านเกณฑ์';
  return 'ไม่ผ่านเกณฑ์';
}

/** Late + absent occurrences per year → percent of the component (sheet "เกณฑ์", การมาทำงาน). */
export function attendanceBandPercent(lateAndAbsent: number): number {
  if (lateAndAbsent < 8) return 100;
  if (lateAndAbsent <= 16) return 80;
  if (lateAndAbsent <= 24) return 60;
  if (lateAndAbsent <= 32) return 40;
  return 0;
}

/** Personal + sick leave occurrences per year → percent of the component (sheet "เกณฑ์", การหยุดงาน). */
export function leaveBandPercent(personalAndSick: number): number {
  if (personalAndSick < 10) return 100;
  if (personalAndSick <= 18) return 80;
  if (personalAndSick <= 27) return 60;
  if (personalAndSick <= 36) return 40;
  return 0;
}

/** Warning letters per year → percent of the component: 0 → 100, each letter −10, 10 or more → 0. */
export function warningPercent(letters: number): number {
  return Math.max(0, 100 - 10 * Math.max(0, Math.floor(letters)));
}

/** Grade of an annual total (sheet Bonus2026, column AE). */
export function annualGrade(total: number): string {
  if (total >= 95) return 'A+';
  if (total >= 90) return 'A';
  if (total >= 85) return 'B+';
  if (total >= 80) return 'B';
  if (total >= 75) return 'C+';
  if (total >= 70) return 'C';
  if (total >= 65) return 'C-';
  return 'D';
}

export interface AnnualInputs {
  kpi: Partial<Record<KpiComponent, number>>;
  behaviorPercent: number;
  lateAndAbsent: number;
  personalAndSick: number;
  warnings: number;
}
export interface AnnualBreakdown {
  components: Record<AnnualComponent, { weight: number; percent: number; points: number }>;
  total: number;
  grade: string;
}

/** Annual total out of 100: each component's percent × its weight. KPI percents are required for weighted KPIs. */
export function annualScore(weights: AnnualWeights, x: AnnualInputs): AnnualBreakdown {
  const percent: Record<AnnualComponent, number> = {
    kpi_org: x.kpi.kpi_org ?? 0,
    kpi_dept: x.kpi.kpi_dept ?? 0,
    kpi_unit: x.kpi.kpi_unit ?? 0,
    kpi_personal: x.kpi.kpi_personal ?? 0,
    behavior: x.behaviorPercent,
    attendance: attendanceBandPercent(x.lateAndAbsent),
    leave: leaveBandPercent(x.personalAndSick),
    warning: warningPercent(x.warnings),
  };
  const components = {} as AnnualBreakdown['components'];
  let total = 0;
  for (const k of ANNUAL_COMPONENTS) {
    const points = round2((percent[k] * weights[k]) / 100);
    components[k] = { weight: weights[k], percent: weights[k] ? percent[k] : 0, points: weights[k] ? points : 0 };
    total += weights[k] ? points : 0;
  }
  total = round2(total);
  return { components, total, grade: annualGrade(total) };
}

/** Approval chain: direct supervisor → department manager → HR → Managing Director (annual and the 90-day review). */
export type ApprovalStep = 'supervisor' | 'department_manager' | 'hr' | 'md';
export const STEP_LABELS: Record<ApprovalStep, string> = {
  supervisor: 'ผู้บังคับบัญชาโดยตรง',
  department_manager: 'ผู้จัดการฝ่าย/แผนก',
  hr: 'ฝ่ายทรัพยากรบุคคล (HR Manager)',
  md: 'กรรมการผู้จัดการ (MD)',
};
/** Role that decides a role-based step (person-based steps are decided by the resolved user only). */
export const STEP_ROLE: Partial<Record<ApprovalStep, string>> = { hr: 'hr_manager', md: 'managing_director' };

export function approvalSteps(evaluationType: 'probation' | 'annual', checkpointDay: number | null): ApprovalStep[] {
  const final = evaluationType === 'annual' || checkpointDay === 90;
  return final ? ['supervisor', 'department_manager', 'hr', 'md'] : ['supervisor', 'department_manager', 'hr'];
}

/**
 * Salary policy bands: each band starts at `min` (inclusive) and ends at the next band's start (exclusive); the last
 * band ends at 100 inclusive. Returns the normalised bands or an error message.
 */
export interface PolicyBand { min: number; max: number; grade: string | null; type: 'percent' | 'amount'; value: number }
export function normaliseBands(input: ReadonlyArray<{ min: number; grade: string | null; type: 'percent' | 'amount'; value: number }>): PolicyBand[] | string {
  if (input.length < 1 || input.length > 20) return 'ต้องมีช่วงคะแนน 1–20 ช่วง';
  const sorted = [...input].sort((a, b) => a.min - b.min);
  if (sorted[0]?.min !== 0) return 'ช่วงคะแนนแรกต้องเริ่มที่ 0';
  for (let i = 1; i < sorted.length; i++) if ((sorted[i]?.min ?? 0) <= (sorted[i - 1]?.min ?? 0)) return 'คะแนนเริ่มต้นของแต่ละช่วงต้องไม่ซ้ำกัน';
  if ((sorted.at(-1)?.min ?? 0) >= 100) return 'คะแนนเริ่มต้นต้องน้อยกว่า 100';
  for (const b of sorted) {
    if (b.type === 'percent' && (b.value < 0 || b.value > 100)) return 'อัตราการปรับต้องอยู่ระหว่าง 0–100%';
    if (b.type === 'amount' && (b.value < 0 || b.value > 1_000_000)) return 'จำนวนเงินปรับไม่ถูกต้อง';
  }
  return sorted.map((b, i) => ({ ...b, max: sorted[i + 1]?.min ?? 100 }));
}

export function bandFor(bands: readonly PolicyBand[], score: number): PolicyBand | null {
  return bands.find((b) => score >= b.min && (score < b.max || (b.max === 100 && score <= 100))) ?? null;
}
