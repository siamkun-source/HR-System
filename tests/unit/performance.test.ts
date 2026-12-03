import { describe, expect, it } from 'vitest';
import {
  ANNUAL_COMPONENTS,
  ANNUAL_WEIGHTS,
  PROBATION_CHECKPOINTS,
  annualGrade,
  annualScore,
  approvalSteps,
  attendanceBandPercent,
  bandFor,
  isProbationCheckpoint,
  leaveBandPercent,
  normaliseBands,
  parseWeights,
  probationDueDate,
  probationResult,
  scorePercent,
  warningPercent,
} from '../../src/shared/performance';

describe('probation checkpoints', () => {
  it('are exactly 7, 15, 30, 60 and 90 days', () => {
    expect([...PROBATION_CHECKPOINTS]).toEqual([7, 15, 30, 60, 90]);
    expect(isProbationCheckpoint(30)).toBe(true);
    expect(isProbationCheckpoint(45)).toBe(false);
  });
  it('count the hire date as day 1', () => {
    expect(probationDueDate('2026-01-01', 7)).toBe('2026-01-07');
    expect(probationDueDate('2026-01-01', 90)).toBe('2026-03-31');
    expect(probationDueDate('2024-02-01', 30)).toBe('2024-03-01'); // leap year
  });
});

describe('score percent and probation result', () => {
  it('7/15-day scale [4,3,2,1]: percent of 4 × criteria', () => {
    expect(scorePercent(Array(12).fill(4), [4, 3, 2, 1])).toBe(100);
    expect(scorePercent(Array(12).fill(1), [4, 3, 2, 1])).toBe(25);
    expect(scorePercent([4, 3, 2, 1], [4, 3, 2, 1])).toBe(62.5);
  });
  it('30/60/90-day form: 50 points max, 80% excellent, 60% pass (แบบประเมินผลทดลองงาน.pdf)', () => {
    const scale = [5, 4, 3, 2, 1];
    expect(scorePercent(Array(10).fill(4), scale)).toBe(80);
    expect(probationResult(80, 60, 80)).toBe('ผ่านระดับยอดเยี่ยม');
    expect(probationResult(79.99, 60, 80)).toBe('ผ่านระดับปานกลาง');
    expect(probationResult(60, 60, 80)).toBe('ผ่านระดับปานกลาง');
    expect(probationResult(59.99, 60, 80)).toBe('ไม่ผ่านเกณฑ์');
  });
  it('7/15-day result has no excellent band', () => {
    expect(probationResult(60, 60, null)).toBe('ผ่านเกณฑ์');
    expect(probationResult(59, 60, null)).toBe('ไม่ผ่านเกณฑ์');
  });
  it('no scores → 0', () => {
    expect(scorePercent([], [5, 4, 3, 2, 1])).toBe(0);
  });
});

describe('annual bands (sheet เกณฑ์ 2569)', () => {
  it('late + absent per year', () => {
    expect([0, 7, 8, 16, 17, 24, 25, 32, 33].map(attendanceBandPercent)).toEqual([100, 100, 80, 80, 60, 60, 40, 40, 0]);
  });
  it('personal + sick leave per year', () => {
    expect([0, 9, 10, 18, 19, 27, 28, 36, 37].map(leaveBandPercent)).toEqual([100, 100, 80, 80, 60, 60, 40, 40, 0]);
  });
  it('warning letters: −10% each, floor 0', () => {
    expect([0, 1, 5, 10, 12].map(warningPercent)).toEqual([100, 90, 50, 0, 0]);
  });
  it('grades follow column AE of Bonus2026', () => {
    expect([100, 95, 94.99, 90, 85, 80, 75, 70, 65, 64.99, 0].map(annualGrade)).toEqual(['A+', 'A+', 'A', 'A', 'B+', 'B', 'C+', 'C', 'C-', 'D', 'D']);
  });
});

describe('annual weights and total', () => {
  it('every group sums to 100 and matches the sheet', () => {
    for (const w of Object.values(ANNUAL_WEIGHTS)) expect(ANNUAL_COMPONENTS.reduce((a, k) => a + w[k], 0)).toBe(100);
    expect(ANNUAL_WEIGHTS.management).toMatchObject({ kpi_org: 50, kpi_dept: 15, behavior: 15, attendance: 5, leave: 10, warning: 5 });
    expect(ANNUAL_WEIGHTS.head).toMatchObject({ kpi_dept: 15, kpi_unit: 50, behavior: 15, attendance: 5, leave: 10, warning: 5 });
    expect(ANNUAL_WEIGHTS.staff).toMatchObject({ kpi_dept: 15, kpi_personal: 50, behavior: 5, attendance: 10, leave: 15, warning: 5 });
  });
  it('parseWeights rejects weights that do not sum to 100', () => {
    expect(() => parseWeights('{"kpi_org":50}')).toThrow();
    expect(parseWeights(JSON.stringify(ANNUAL_WEIGHTS.staff))).toEqual(ANNUAL_WEIGHTS.staff);
  });
  it('a perfect staff year scores 100 (A+)', () => {
    const b = annualScore(ANNUAL_WEIGHTS.staff, { kpi: { kpi_dept: 100, kpi_personal: 100 }, behaviorPercent: 100, lateAndAbsent: 0, personalAndSick: 0, warnings: 0 });
    expect(b.total).toBe(100);
    expect(b.grade).toBe('A+');
  });
  it('staff example: components are weighted and rounded to 2 decimals', () => {
    const b = annualScore(ANNUAL_WEIGHTS.staff, { kpi: { kpi_dept: 80, kpi_personal: 70 }, behaviorPercent: 76, lateAndAbsent: 10, personalAndSick: 12, warnings: 1 });
    // 80×15% + 70×50% + 76×5% + 80×10% + 80×15% + 90×5% = 12 + 35 + 3.8 + 8 + 12 + 4.5
    expect(b.total).toBe(75.3);
    expect(b.grade).toBe('C+');
    expect(b.components.kpi_org.points).toBe(0);
  });
  it('a KPI component without weight never adds points', () => {
    const b = annualScore(ANNUAL_WEIGHTS.head, { kpi: { kpi_org: 100, kpi_dept: 0, kpi_unit: 0 }, behaviorPercent: 0, lateAndAbsent: 99, personalAndSick: 99, warnings: 10 });
    expect(b.total).toBe(0);
  });
});

describe('approval chain', () => {
  it('annual and the 90-day review end with the MD', () => {
    expect(approvalSteps('annual', null)).toEqual(['supervisor', 'department_manager', 'hr', 'md']);
    expect(approvalSteps('probation', 90)).toEqual(['supervisor', 'department_manager', 'hr', 'md']);
  });
  it('interim probation checkpoints end with HR', () => {
    for (const d of [7, 15, 30, 60]) expect(approvalSteps('probation', d)).toEqual(['supervisor', 'department_manager', 'hr']);
  });
});

describe('salary policy bands', () => {
  const bands = normaliseBands([
    { min: 90, grade: 'A', type: 'percent', value: 5 },
    { min: 0, grade: 'D', type: 'percent', value: 0 },
    { min: 75, grade: 'B', type: 'percent', value: 3 },
  ]);
  it('normalise: sorted, contiguous, last ends at 100', () => {
    expect(bands).toEqual([
      { min: 0, max: 75, grade: 'D', type: 'percent', value: 0 },
      { min: 75, max: 90, grade: 'B', type: 'percent', value: 3 },
      { min: 90, max: 100, grade: 'A', type: 'percent', value: 5 },
    ]);
  });
  it('band lookup: lower bound inclusive, upper exclusive, 100 inclusive (no gaps for decimals)', () => {
    if (typeof bands === 'string') throw new Error(bands);
    expect(bandFor(bands, 74.99)?.grade).toBe('D');
    expect(bandFor(bands, 75)?.grade).toBe('B');
    expect(bandFor(bands, 89.995)?.grade).toBe('B');
    expect(bandFor(bands, 100)?.grade).toBe('A');
    expect(bandFor(bands, 100.01)).toBeNull();
  });
  it('rejects bad policies', () => {
    expect(normaliseBands([])).toBeTypeOf('string');
    expect(normaliseBands([{ min: 10, grade: null, type: 'percent', value: 1 }])).toBeTypeOf('string');
    expect(normaliseBands([{ min: 0, grade: null, type: 'percent', value: 1 }, { min: 0, grade: null, type: 'percent', value: 2 }])).toBeTypeOf('string');
    expect(normaliseBands([{ min: 0, grade: null, type: 'percent', value: 101 }])).toBeTypeOf('string');
    expect(normaliseBands([{ min: 0, grade: null, type: 'amount', value: -1 }])).toBeTypeOf('string');
    expect(normaliseBands([{ min: 0, grade: null, type: 'percent', value: 1 }, { min: 100, grade: null, type: 'percent', value: 1 }])).toBeTypeOf('string');
  });
});
