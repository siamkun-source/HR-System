// PDF of an approved performance evaluation. The server decides who may export which evaluation and returns an
// allowlisted payload (GET /api/performance-evaluations/:id/export: approved / completed only, no salary data); this
// module lays it out as an A4 document and hands it to the browser's print engine, which shapes Thai text correctly
// and saves it as PDF — the same approach as the payslip and the org chart. The data is fetched again on every
// export, so a document always shows the current authorised state; nothing is cached or stored on the client.
import { get } from '../api';
import { h, type Child } from '../dom';
import { ANNUAL_COMPONENTS, COMPONENT_LABELS, type AnnualComponent } from '../../shared/performance';

export interface EvaluationExport {
  document: { filename: string; generatedAt: string; dataUpdatedAt: string | null; version: number };
  employee: { code: string; firstName: string; lastName: string; company: string; position: string | null; department: string | null };
  evaluation: {
    id: number; type: 'probation' | 'annual'; template: string; checkpointDay: number | null; cycleYear: number | null; dueDate: string; status: string;
    round: number; submittedAt: string | null; evaluator: string | null; scoreScale: number[]; passPercent: number; excellentPercent: number | null;
    totalScore: number | null; performancePercent: number | null; grade: string | null; result: string | null;
    probationDecision: 'pass' | 'extend' | 'fail' | null; probationExtendDays: number | null;
    strengths: string | null; improvements: string | null; recommendation: string | null; comment: string | null; employeeComment: string | null;
  };
  criteria: Array<{ order: number; category: string; criterion: string; score: number | null; comment: string | null }>;
  kpi: Record<string, number> | null;
  breakdown: { components: Record<AnnualComponent, { weight: number; percent: number; points: number }>; total: number; grade: string } | null;
  attendance: { sick_days: number; personal_days: number; absent_days: number; late_count: number; late_minutes: number; warning_count: number } | null;
  approvals: Array<{ round: number; step: number; label: string; decision: string; actor: string | null; assignee: string | null; comment: string | null; decidedAt: string | null }>;
  signatures: Array<{ type: string; name: string | null; signedAt: string | null }>;
}

const STATUS: Record<string, string> = { approved: 'อนุมัติครบทุกขั้นตอนแล้ว', completed: 'อนุมัติครบทุกขั้นตอนแล้ว และพนักงานลงนามรับทราบแล้ว' };
const DECISION: Record<string, string> = { approved: 'อนุมัติ', rejected: 'ส่งกลับแก้ไข', skipped: 'ข้าม (ตามเงื่อนไขสายอนุมัติ)', pending: 'รอดำเนินการ' };
const PROBATION_DECISION: Record<string, string> = { pass: 'ผ่านการทดลองงาน', extend: 'ทดลองงานต่อ', fail: 'ไม่ผ่านการทดลองงาน' };
const SIGN: Record<string, string> = { evaluator: 'ผู้ประเมิน', supervisor: 'ผู้บังคับบัญชาโดยตรง', department_manager: 'ผู้จัดการฝ่าย/แผนก', hr: 'ฝ่ายทรัพยากรบุคคล', md: 'กรรมการผู้จัดการ', employee_ack: 'พนักงานรับทราบ' };
/** Shown for a field that has no value in the database: nothing is inferred or filled in. */
const NONE = '—';

const text = (v: string | number | null | undefined) => (v === null || v === undefined || v === '' ? NONE : String(v));
const fixed = (v: number | null | undefined) => (v === null || v === undefined ? NONE : Number(v).toFixed(2));
const row = (label: string, value: Child) => h('tr', null, h('th', { scope: 'row' }, label), h('td', null, value));
const section = (title: string, ...body: Child[]) => h('section', { class: 'eval-doc-section' }, h('h2', null, title), body);
const table = (head: string[], rows: Child[], cls = '') => h('table', { class: cls || null }, h('thead', null, h('tr', null, head.map((x) => h('th', { scope: 'col' }, x)))), h('tbody', null, rows));

/** Builds the document. Pure DOM (no network), so the layout can be checked on its own. */
export function evaluationDocument(d: EvaluationExport): HTMLElement {
  const e = d.evaluation;
  const max = e.scoreScale.length ? Math.max(...e.scoreScale) : 0;
  const scored = d.criteria.filter((c) => c.score !== null);
  const sum = scored.reduce((a, c) => a + (c.score ?? 0), 0);
  const period = e.type === 'annual' ? `ประจำปี ${text(e.cycleYear)}` : `ทดลองงาน ครบ ${text(e.checkpointDay)} วัน`;
  const rounds = [...new Set(d.approvals.map((a) => a.round))].sort((a, b) => a - b);
  const comments: Array<[string, string | null]> = [
    ['จุดเด่น', e.strengths],
    ['ข้อควรปรับปรุง', e.improvements],
    ['ข้อเสนอแนะ', e.recommendation],
    ['ความเห็นผู้ประเมิน', e.comment],
    ['ความเห็นของพนักงาน', e.employeeComment],
  ];

  return h('article', { class: 'eval-doc', translate: 'no', lang: 'th' },
    h('header', { class: 'eval-doc-head' },
      h('div', null,
        h('p', { class: 'eval-doc-company' }, d.employee.company),
        h('h1', null, 'แบบบันทึกผลการประเมินการปฏิบัติงาน'),
        h('p', { class: 'eval-doc-sub' }, `${e.template} · ${period}`)),
      h('dl', { class: 'eval-doc-meta' },
        h('dt', null, 'เลขที่แบบประเมิน'), h('dd', null, `#${e.id}`),
        h('dt', null, 'วันที่ออกเอกสาร'), h('dd', null, d.document.generatedAt))),

    section('ข้อมูลพนักงาน', h('table', { class: 'eval-doc-kv' }, h('tbody', null,
      row('รหัสพนักงาน', d.employee.code),
      row('ชื่อ - นามสกุล', `${d.employee.firstName} ${d.employee.lastName}`),
      row('ตำแหน่ง', text(d.employee.position)),
      row('หน่วยงาน / แผนก', text(d.employee.department)),
      row('บริษัท', d.employee.company)))),

    section('ข้อมูลการประเมิน', h('table', { class: 'eval-doc-kv' }, h('tbody', null,
      row('ประเภทการประเมิน', e.type === 'annual' ? 'ประเมินผลการปฏิบัติงานประจำปี' : 'ประเมินผลการทดลองงาน'),
      row('แบบประเมิน', e.template),
      row('รอบการประเมิน', period),
      row('วันครบกำหนดประเมิน', e.dueDate),
      row('ผู้ประเมิน', text(e.evaluator)),
      row('วันที่ส่งอนุมัติ', text(e.submittedAt)),
      row('สถานะ', STATUS[e.status] ?? e.status)))),

    section(`ผลการประเมินรายหัวข้อ (ระดับคะแนน ${e.scoreScale.join(' / ')})`,
      table(['ข้อ', 'หมวด', 'หัวข้อการประเมิน', 'คะแนน', 'หมายเหตุ'], [
        ...d.criteria.map((c) => h('tr', null, h('td', { class: 'num' }, String(c.order)), h('td', null, c.category), h('td', null, c.criterion),
          h('td', { class: 'num' }, c.score === null ? NONE : `${c.score} / ${max}`), h('td', null, text(c.comment)))),
        h('tr', { class: 'eval-doc-total' }, h('th', { colspan: 3, scope: 'row' }, 'รวม'), h('td', { class: 'num' }, max ? `${sum} / ${max * d.criteria.length}` : NONE),
          h('td', null, `คิดเป็น ${fixed(e.performancePercent)}%`)),
      ], 'eval-doc-scores')),

    d.breakdown ? section('องค์ประกอบคะแนนประจำปี',
      table(['องค์ประกอบ', 'น้ำหนัก (%)', 'ผลที่ได้ (%)', 'คะแนน'], [
        ...ANNUAL_COMPONENTS.filter((k) => (d.breakdown?.components[k]?.weight ?? 0) > 0).map((k) => {
          const x = d.breakdown!.components[k];
          return h('tr', null, h('td', null, COMPONENT_LABELS[k]), h('td', { class: 'num' }, String(x.weight)), h('td', { class: 'num' }, fixed(x.percent)), h('td', { class: 'num' }, fixed(x.points)));
        }),
        h('tr', { class: 'eval-doc-total' }, h('th', { scope: 'row' }, 'รวม'), h('td', { class: 'num' }, '100'), h('td', null, ''), h('td', { class: 'num' }, fixed(d.breakdown.total))),
      ])) : null,

    d.attendance ? section(e.type === 'annual' ? 'สถิติการมาทำงานที่ใช้ประเมิน (ทั้งปี)' : 'สถิติการมาทำงานที่ใช้ประเมิน',
      table(['มาสาย (ครั้ง)', 'มาสาย (นาทีรวม)', 'ขาดงาน', 'ลากิจ', 'ลาป่วย', 'หนังสือเตือน (ใบ)'], [h('tr', null,
        [d.attendance.late_count, d.attendance.late_minutes, d.attendance.absent_days, d.attendance.personal_days, d.attendance.sick_days, d.attendance.warning_count]
          .map((v) => h('td', { class: 'num' }, text(v))))])) : null,

    section('สรุปผลการประเมิน', h('table', { class: 'eval-doc-kv eval-doc-result' }, h('tbody', null,
      row('คะแนนรวม', e.type === 'annual' ? `${fixed(e.totalScore)} / 100` : `${fixed(e.totalScore)}%`),
      e.type === 'annual' ? row('เกรด', text(e.grade)) : row('เกณฑ์', `ผ่าน ${e.passPercent}%${e.excellentPercent !== null ? ` · ยอดเยี่ยม ${e.excellentPercent}%` : ''}`),
      row('ผลการประเมิน', text(e.result)),
      e.type === 'probation' && e.checkpointDay === 90
        ? row('ผลการทดลองงาน', e.probationDecision ? `${PROBATION_DECISION[e.probationDecision] ?? e.probationDecision}${e.probationDecision === 'extend' && e.probationExtendDays ? ` ${e.probationExtendDays} วัน` : ''}` : NONE)
        : null))),

    section('ความเห็นและข้อเสนอแนะ', h('table', { class: 'eval-doc-kv' }, h('tbody', null, comments.map(([label, value]) => row(label, h('span', { class: 'eval-doc-text' }, text(value))))))),

    section('ประวัติการอนุมัติ', rounds.map((r) => [
      rounds.length > 1 ? h('h3', null, `การส่งครั้งที่ ${r}${r === e.round ? ' (ฉบับที่อนุมัติ)' : ''}`) : null,
      table(['ขั้นตอน', 'ผู้ดำเนินการ', 'ผล', 'วันเวลา', 'ความเห็น'], d.approvals.filter((a) => a.round === r).sort((a, b) => a.step - b.step).map((a) => h('tr', null,
        h('td', null, a.label), h('td', null, text(a.actor ?? (a.assignee ? `(ผู้รับผิดชอบ: ${a.assignee})` : null))),
        // a returned submission leaves its later steps pending forever: they were never reached
        h('td', null, a.decision === 'pending' && a.round !== e.round ? 'ไม่ถึงขั้นตอนนี้ (ส่งกลับแก้ไขก่อน)' : DECISION[a.decision] ?? a.decision),
        h('td', null, text(a.decidedAt)), h('td', null, text(a.comment))))),
    ])),

    d.signatures.length ? section('ลายมือชื่ออิเล็กทรอนิกส์ที่บันทึกในระบบ',
      table(['ลงนามในฐานะ', 'ชื่อ', 'วันเวลา'], d.signatures.map((s) => h('tr', null, h('td', null, SIGN[s.type] ?? s.type), h('td', null, text(s.name)), h('td', null, text(s.signedAt)))))) : null,

    h('footer', { class: 'eval-doc-foot' },
      h('p', null, `สร้างจากระบบ HR เมื่อ ${d.document.generatedAt} (เวลาประเทศไทย) จากข้อมูลที่ปรับปรุงล่าสุด ${text(d.document.dataUpdatedAt)} · ฉบับข้อมูลที่ ${d.document.version}`),
      h('p', null, 'ตำแหน่งและหน่วยงานเป็นข้อมูลในทะเบียนพนักงาน ณ วันที่ออกเอกสาร · เอกสารนี้ไม่มีข้อมูลเงินเดือนหรือการปรับค่าจ้าง · หากข้อมูลในระบบเปลี่ยนแปลง ให้ใช้เอกสารที่ออกใหม่')));
}

/**
 * Fetches the current data, prints it as an A4 document and cleans up afterwards. The file name is suggested through
 * the document title (browsers name a saved PDF after it). Resolves once the print dialog was opened.
 */
export async function exportEvaluationPdf(id: number): Promise<EvaluationExport> {
  const data = await get<EvaluationExport>(`/api/performance-evaluations/${id}/export`);
  document.getElementById('eval-print')?.remove();
  const root = h('div', { id: 'eval-print' }, evaluationDocument(data));
  document.body.appendChild(root);
  const title = document.title;
  document.title = data.document.filename.replace(/\.pdf$/i, '');
  document.body.classList.add('print-eval');
  const done = () => {
    window.removeEventListener('afterprint', done);
    document.body.classList.remove('print-eval');
    root.remove();
    document.title = title;
  };
  window.addEventListener('afterprint', done);
  window.print();
  return data;
}
