// Employee performance evaluation (probation 7/15/30/60/90 days and the annual review) and the Super Admin salary
// adjustment policy. Every action button is shown from the server's `access` answer; the API enforces it again.
import { get, post, put } from '../api';
import { h, mount, loading, errorBox, modal, toast, type Child } from '../dom';
import { can } from '../app';
import { lookup } from './crud';
import { exportEvaluationPdf } from './performance-evaluation-pdf';
import { ANNUAL_COMPONENTS, COMPONENT_LABELS, KPI_COMPONENTS, annualScore, scorePercent, type AnnualWeights, type KpiComponent } from '../../shared/performance';

interface Template {
  id: number; code: string; name: string; evaluationType: 'probation' | 'annual'; employeeGroup: string; checkpointDays: number[]; scoreScale: number[];
  passPercent: number; excellentPercent: number | null; weights: AnnualWeights | null; criteria: Criterion[]; source: string;
}
interface Criterion { id: number; category: string; criterion: string; sort_order: number }
interface ListItem {
  id: number; emp_code: string; first_name: string; last_name: string; company_name: string; template_name: string; evaluation_type: string;
  checkpoint_day: number | null; cycle_year: number | null; due_date: string; status: string; total_score: number | null; grade: string | null;
  result: string | null; pending_step: string | null; awaiting_me: number | null;
}
interface Approval { round: number; step: number; step_code: string; label: string; decision: string; actor_user_id: number | null; approver_user_id: number | null; role_code: string | null; comment: string | null; decided_at: string | null }
interface Detail {
  evaluation: {
    id: number; emp_code: string; first_name: string; last_name: string; company_name: string; template_id: number; template_name: string; evaluation_type: 'probation' | 'annual';
    checkpoint_day: number | null; cycle_year: number | null; due_date: string; status: string; round: number; score_scale_json: string; weights_json: string | null;
    total_score: number | null; performance_percent: number | null; grade: string | null; result: string | null; kpi: Partial<Record<KpiComponent, number>> | null;
    probation_decision: string | null; probation_extend_days: number | null; strengths: string | null; improvements: string | null; recommendation: string | null;
    comment: string | null; employee_comment: string | null; cancel_reason: string | null;
    salary_adjustment_type?: string | null; salary_adjustment_value?: number | null;
  };
  criteria: Criterion[];
  scores: Array<{ criteria_id: number; score: number; comment: string | null }>;
  attendance: { sick_days: number; personal_days: number; absent_days: number; late_count: number; late_minutes: number; warning_count: number } | null;
  approvals: Approval[];
  signatures: Array<{ round: number; signature_type: string; user_id: number; signed_at: string }>;
  users: Record<string, string>;
  access: { edit: boolean; submit: boolean; cancel: boolean; decide: boolean; sign: string[]; export: boolean };
  pending: { label: string; blockedReason: string | null } | null;
  /** annual reviews, HR / MD / Super Admin only: the salary policy the final approval uses (null = none defined) */
  salaryPolicy?: { id: number; name: string; effective_from: string } | null;
}

const STATUS: Record<string, string> = { draft: 'ฉบับร่าง', pending_approval: 'รออนุมัติ', rejected: 'ส่งกลับแก้ไข', approved: 'อนุมัติแล้ว (รอพนักงานรับทราบ)', completed: 'พนักงานรับทราบแล้ว', cancelled: 'ยกเลิก' };
const DECISION: Record<string, string> = { pending: 'รอดำเนินการ', approved: 'อนุมัติ', rejected: 'ส่งกลับแก้ไข', skipped: 'ข้าม' };
const SIGN: Record<string, string> = { evaluator: 'ผู้ประเมิน', supervisor: 'ผู้บังคับบัญชาโดยตรง', department_manager: 'ผู้จัดการฝ่าย/แผนก', hr: 'HR', md: 'MD', employee_ack: 'พนักงานรับทราบ' };
const PROBATION_DECISION: Record<string, string> = { pass: 'ผ่านการทดลองงาน', extend: 'ทดลองงานต่อ', fail: 'ไม่ผ่านการทดลองงาน' };
const field = (label: string, node: Child) => h('label', { class: 'field' }, h('span', null, label), node);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const numberInput = (value: number | null | undefined, attrs: Record<string, unknown> = {}) => h('input', { type: 'number', min: 0, step: 'any', value: value === null || value === undefined ? '' : String(value), ...attrs });

export async function renderPerformanceEvaluation(main: HTMLElement, params: URLSearchParams = new URLSearchParams()): Promise<void> {
  mount(main, loading());
  try {
    const filter = params.get('filter') ?? '';
    const [list, tpl] = await Promise.all([get<ListItem[]>('/api/performance-evaluations'), get<{ templates: Template[] }>('/api/performance-evaluations/templates')]);
    const reload = () => void renderPerformanceEvaluation(main, params);
    const open = (id: number) => void detail(id, tpl.templates, reload);
    const shown = list.filter((x) => (filter === 'mine' ? x.awaiting_me === 1 : filter ? x.status === filter : true));
    const tabs = [['', 'ทั้งหมด'], ['mine', 'รอฉันอนุมัติ'], ['draft', 'ฉบับร่าง'], ['pending_approval', 'รออนุมัติ'], ['rejected', 'ส่งกลับแก้ไข'], ['approved', 'อนุมัติแล้ว'], ['completed', 'รับทราบแล้ว']] as const;
    const tabBar = h('div', { class: 'toolbar' }, tabs.map(([k, label]) => h('button', {
      class: 'btn small' + (k === filter ? ' primary' : ''),
      onclick: () => { const p = new URLSearchParams(params); if (k) p.set('filter', k); else p.delete('filter'); p.delete('id'); void renderPerformanceEvaluation(main, p); },
    }, `${label} (${list.filter((x) => (k === 'mine' ? x.awaiting_me === 1 : k ? x.status === k : true)).length})`)));
    const round = (x: ListItem) => (x.evaluation_type === 'probation' ? `${x.template_name} · ${x.checkpoint_day} วัน` : `${x.template_name} · ${x.cycle_year}`);
    mount(main,
      h('div', { class: 'toolbar' },
        h('p', { class: 'muted' }, 'ประเมินทดลองงาน 7 / 15 / 30 / 60 / 90 วัน และประเมินประจำปี · อนุมัติ: ผู้บังคับบัญชาโดยตรง → ผู้จัดการฝ่าย/แผนก → HR → MD'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'btn primary', onclick: () => void create(tpl.templates, reload, open) }, '+ สร้างการประเมิน')),
      tabBar,
      shown.length === 0 ? h('p', { class: 'muted' }, 'ไม่มีรายการ') : h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', null, h('tr', null, ['พนักงาน', 'บริษัท', 'รอบประเมิน', 'ครบกำหนด', 'คะแนน', 'ผล', 'สถานะ', ''].map((x) => h('th', null, x)))),
        h('tbody', null, shown.map((x) => h('tr', null,
          h('td', null, `${x.emp_code} · ${x.first_name} ${x.last_name}`),
          h('td', null, x.company_name),
          h('td', null, round(x)),
          h('td', null, x.due_date),
          h('td', null, x.total_score === null ? '-' : Number(x.total_score).toFixed(2)),
          h('td', null, x.result ?? '-'),
          h('td', null, (STATUS[x.status] ?? x.status) + (x.awaiting_me === 1 ? ' · รอคุณ' : '')),
          h('td', null, h('button', { class: 'btn small', onclick: () => open(x.id) }, 'เปิด'))))))));
    const deep = Number(params.get('id'));
    if (Number.isInteger(deep) && deep > 0) open(deep);
  } catch (e) {
    mount(main, errorBox(e));
  }
}

async function create(templates: Template[], reload: () => void, open: (id: number) => void): Promise<void> {
  let employees: Array<{ id: number; emp_code: string; first_name: string; last_name: string; company_name: string; status: string; hire_date: string }>;
  try {
    employees = await get('/api/performance-evaluations/eligible-employees');
  } catch (e) {
    toast(message(e), 'error');
    return;
  }
  if (!employees.length) {
    toast('ไม่มีพนักงานที่คุณสร้างแบบประเมินได้ (เฉพาะพนักงานในสายบังคับบัญชาโดยตรง หรือ HR)', 'error');
    return;
  }
  const emp = h('select', null, h('option', { value: '' }, 'เลือกพนักงาน'), employees.map((x) => h('option', { value: String(x.id) }, `${x.emp_code} · ${x.first_name} ${x.last_name} · ${x.company_name}${x.status === 'probation' ? ' (ทดลองงาน)' : ''}`)));
  const tpl = h('select', null, templates.map((x) => h('option', { value: String(x.id) }, x.name)));
  const day = h('select', null);
  const year = h('input', { type: 'number', min: 2000, max: 2700, value: String(new Date().getFullYear()) });
  const due = h('input', { type: 'date', value: new Date().toISOString().slice(0, 10) });
  const dayField = field('รอบทดลองงาน (วัน)', day);
  const yearField = field('ปีประเมิน (ค.ศ.)', year);
  const sync = () => {
    const t = templates.find((x) => x.id === Number(tpl.value));
    mount(day, (t?.checkpointDays ?? []).map((x) => h('option', { value: String(x) }, `${x} วัน`)));
    dayField.hidden = t?.evaluationType !== 'probation';
    yearField.hidden = t?.evaluationType !== 'annual';
  };
  tpl.addEventListener('change', sync);
  sync();
  const msg = h('p', { class: 'form-msg' });
  const dlg = modal('สร้างรายการประเมิน', h('div', { class: 'grid-form' }, field('พนักงาน', emp), field('แบบประเมิน', tpl), dayField, yearField, field('วันครบกำหนด', due), msg), [
    h('button', { class: 'btn', onclick: () => dlg.close() }, 'ยกเลิก'),
    h('button', { class: 'btn primary', onclick: async () => {
      try {
        const t = templates.find((x) => x.id === Number(tpl.value));
        if (!t || !emp.value || !due.value) throw new Error('กรุณากรอกข้อมูลให้ครบ');
        const r = await post<{ id: number }>('/api/performance-evaluations', {
          employeeId: Number(emp.value), templateId: t.id, dueDate: due.value,
          ...(t.evaluationType === 'probation' ? { checkpointDay: Number(day.value) } : { cycleYear: Number(year.value) }),
        });
        dlg.close();
        toast('สร้างรายการประเมินแล้ว');
        reload();
        open(r.id);
      } catch (e) {
        msg.textContent = message(e);
      }
    } }, 'สร้างรายการ'),
  ]);
}

async function detail(id: number, templates: Template[], reload: () => void): Promise<void> {
  let d: Detail;
  try {
    d = await get<Detail>(`/api/performance-evaluations/${id}`);
  } catch (e) {
    toast(message(e), 'error');
    return;
  }
  const e = d.evaluation;
  const t = templates.find((x) => x.id === e.template_id);
  const scale = JSON.parse(e.score_scale_json) as number[];
  const weights = t?.weights ?? null;
  const edit = d.access.edit;
  const old = new Map(d.scores.map((x) => [x.criteria_id, x.score]));
  const rows = d.criteria.map((c) => {
    const sel = h('select', { disabled: !edit }, h('option', { value: '' }, '—'), scale.map((n) => h('option', { value: String(n), selected: old.get(c.id) === n }, String(n))));
    return { id: c.id, sel, node: h('tr', null, h('td', null, String(c.sort_order)), h('td', null, c.category), h('td', null, c.criterion), h('td', null, sel)) };
  });
  const a = d.attendance;
  const att = {
    late_count: numberInput(a?.late_count ?? 0, { disabled: !edit }),
    absent_days: numberInput(a?.absent_days ?? 0, { disabled: !edit }),
    personal_days: numberInput(a?.personal_days ?? 0, { disabled: !edit }),
    sick_days: numberInput(a?.sick_days ?? 0, { disabled: !edit }),
    late_minutes: numberInput(a?.late_minutes ?? 0, { disabled: !edit }),
    warning_count: numberInput(a?.warning_count ?? 0, { disabled: !edit }),
  };
  const kpiInputs = new Map<KpiComponent, HTMLInputElement>();
  if (weights) for (const k of KPI_COMPONENTS) if (weights[k] > 0) kpiInputs.set(k, numberInput(e.kpi?.[k] ?? null, { max: 100, disabled: !edit }));
  const preview = h('div', { class: 'card' });
  const val = (x: HTMLInputElement) => Number(x.value || 0);
  const renderPreview = () => {
    const scores = rows.map((r) => Number(r.sel.value)).filter((n) => n > 0);
    const complete = scores.length === rows.length;
    const pct = complete ? scorePercent(scores, scale) : null;
    if (e.evaluation_type === 'annual' && weights) {
      const kpi: Partial<Record<KpiComponent, number>> = {};
      for (const [k, input] of kpiInputs) kpi[k] = val(input);
      const b = annualScore(weights, { kpi, behaviorPercent: pct ?? 0, lateAndAbsent: val(att.late_count) + val(att.absent_days), personalAndSick: val(att.personal_days) + val(att.sick_days), warnings: val(att.warning_count) });
      mount(preview, h('table', { class: 'table' },
        h('thead', null, h('tr', null, ['องค์ประกอบ', 'น้ำหนัก', '% ที่ได้', 'คะแนน'].map((x) => h('th', null, x)))),
        h('tbody', null, ANNUAL_COMPONENTS.filter((k) => weights[k] > 0).map((k) => h('tr', null, h('td', null, COMPONENT_LABELS[k]), h('td', null, String(weights[k])), h('td', null, b.components[k].percent.toFixed(2)), h('td', null, b.components[k].points.toFixed(2)))),
          h('tr', null, h('th', null, 'รวม'), h('td', null, '100'), h('td', null, ''), h('th', null, `${b.total.toFixed(2)} · เกรด ${b.grade}${complete ? '' : ' (ยังให้คะแนนพฤติกรรมไม่ครบ)'}`)))));
    } else {
      mount(preview, h('p', null, pct === null ? 'ยังให้คะแนนไม่ครบทุกหัวข้อ' : `คะแนน ${pct.toFixed(2)}% · เกณฑ์ผ่าน ${t?.passPercent ?? '-'}%${t?.excellentPercent ? ` · ยอดเยี่ยม ${t.excellentPercent}%` : ''}`));
    }
  };
  for (const r of rows) r.sel.addEventListener('change', renderPreview);
  for (const x of [...Object.values(att), ...kpiInputs.values()]) x.addEventListener('input', renderPreview);
  renderPreview();

  const text = (v: string | null, rows_ = 2) => h('textarea', { rows: rows_, value: v ?? '', disabled: !edit });
  const strengths = text(e.strengths);
  const improvements = text(e.improvements);
  const recommendation = text(e.recommendation);
  const comment = text(e.comment, 3);
  const probDecision = h('select', { disabled: !edit }, h('option', { value: '' }, '—'), Object.entries(PROBATION_DECISION).map(([k, v]) => h('option', { value: k, selected: e.probation_decision === k }, v)));
  const extendDays = numberInput(e.probation_extend_days, { min: 1, max: 120, disabled: !edit });
  const msg = h('p', { class: 'form-msg' });
  const run = (fn: () => Promise<unknown>, ok: string) => async () => {
    try {
      await fn();
      toast(ok);
      dlg.close();
      reload();
    } catch (x) {
      msg.textContent = message(x);
    }
  };
  const save = () => {
    const scores = rows.map((r) => ({ criteriaId: r.id, score: Number(r.sel.value) }));
    if (scores.some((x) => !x.score)) throw new Error('กรุณาให้คะแนนครบทุกหัวข้อ');
    const kpi: Record<string, number> = {};
    for (const [k, input] of kpiInputs) {
      if (input.value === '') throw new Error(`กรุณาระบุ ${COMPONENT_LABELS[k]} (%)`);
      kpi[k] = Number(input.value);
    }
    return put(`/api/performance-evaluations/${id}`, {
      scores, kpi,
      attendance: { lateCount: val(att.late_count), absentDays: val(att.absent_days), personalDays: val(att.personal_days), sickDays: val(att.sick_days), lateMinutes: val(att.late_minutes), warningCount: val(att.warning_count) },
      strengths: strengths.value, improvements: improvements.value, recommendation: recommendation.value, comment: comment.value,
      ...(e.checkpoint_day === 90 ? { probationDecision: probDecision.value || null, probationExtendDays: probDecision.value === 'extend' ? Number(extendDays.value) : null } : {}),
    });
  };

  const decisionComment = h('textarea', { rows: 2, placeholder: 'ความเห็นของผู้อนุมัติ (จำเป็นเมื่อส่งกลับแก้ไข)' });
  const actions: HTMLElement[] = [];
  if (d.access.edit) {
    actions.push(h('button', { class: 'btn primary', onclick: run(save, 'บันทึกคะแนนแล้ว') }, 'บันทึกคะแนน'));
    actions.push(h('button', { class: 'btn', onclick: run(async () => { await save(); await post(`/api/performance-evaluations/${id}/submit`); }, 'ส่งอนุมัติแล้ว') }, 'บันทึกและส่งอนุมัติ'));
  }
  if (d.access.decide) {
    actions.push(h('button', { class: 'btn primary', onclick: run(() => post(`/api/performance-evaluations/${id}/decision`, { decision: 'approved', comment: decisionComment.value }), 'อนุมัติแล้ว') }, 'อนุมัติ'));
    actions.push(h('button', { class: 'btn', onclick: run(() => post(`/api/performance-evaluations/${id}/decision`, { decision: 'rejected', comment: decisionComment.value }), 'ส่งกลับแก้ไขแล้ว') }, 'ส่งกลับแก้ไข'));
  }
  // PDF: only for an evaluation approved through every step (the server decides, and checks again on export)
  if (d.access.export) {
    const pdf: HTMLButtonElement = h('button', { class: 'btn', 'data-action': 'export-pdf', onclick: async () => {
      pdf.disabled = true;
      pdf.textContent = 'กำลังเตรียม PDF…';
      msg.textContent = '';
      try {
        await exportEvaluationPdf(id);
        toast('เตรียมเอกสาร PDF แล้ว เลือก “บันทึกเป็น PDF” ในหน้าต่างพิมพ์');
      } catch (x) {
        msg.textContent = `บันทึก PDF ไม่สำเร็จ: ${message(x)}`;
        toast('บันทึก PDF ไม่สำเร็จ', 'error');
      } finally {
        pdf.disabled = false;
        pdf.textContent = 'บันทึก PDF';
      }
    } }, 'บันทึก PDF');
    actions.push(pdf);
  }
  if (d.access.cancel) {
    actions.push(h('button', { class: 'btn', onclick: run(async () => {
      const reason = window.prompt('เหตุผลที่ยกเลิกแบบประเมิน');
      if (!reason) throw new Error('ยกเลิกต้องระบุเหตุผล');
      await post(`/api/performance-evaluations/${id}/cancel`, { reason });
    }, 'ยกเลิกแบบประเมินแล้ว') }, 'ยกเลิกแบบประเมิน'));
  }

  const signed = new Set(d.signatures.filter((s) => s.round === e.round).map((s) => s.signature_type));
  const signable = d.access.sign.filter((s) => !signed.has(s));
  let signBlock: Child = null;
  if (signable.length) {
    const canvas = h('canvas', { width: 700, height: 140, style: 'width:100%;height:140px;border:1px solid var(--border, #ccc);background:#fff;touch-action:none' });
    const ctx = canvas.getContext('2d');
    let down = false;
    let ink = false;
    if (ctx) { ctx.lineWidth = 2.5; ctx.lineCap = 'round'; }
    const point = (ev: PointerEvent) => { const r = canvas.getBoundingClientRect(); return { x: ((ev.clientX - r.left) * canvas.width) / r.width, y: ((ev.clientY - r.top) * canvas.height) / r.height }; };
    canvas.addEventListener('pointerdown', (ev) => { down = true; canvas.setPointerCapture(ev.pointerId); const p = point(ev); ctx?.beginPath(); ctx?.moveTo(p.x, p.y); });
    canvas.addEventListener('pointermove', (ev) => { if (!down || !ctx) return; const p = point(ev); ctx.lineTo(p.x, p.y); ctx.stroke(); ink = true; });
    canvas.addEventListener('pointerup', () => (down = false));
    canvas.addEventListener('pointercancel', () => (down = false));
    const type = h('select', null, signable.map((s) => h('option', { value: s }, SIGN[s] ?? s)));
    const ackComment = h('textarea', { rows: 2, placeholder: 'ความเห็นของพนักงาน (ถ้ามี)' });
    signBlock = [h('h3', null, 'ลงลายมือชื่อ'), field('ลงนามในฐานะ', type), signable.includes('employee_ack') ? field('ความเห็นของพนักงาน', ackComment) : null, canvas,
      h('div', { class: 'toolbar' },
        h('button', { class: 'btn small', onclick: () => { ctx?.clearRect(0, 0, canvas.width, canvas.height); ink = false; } }, 'ล้างลายเซ็น'),
        h('button', { class: 'btn small primary', onclick: run(async () => {
          if (!ink) throw new Error('กรุณาเซ็นชื่อ');
          await post(`/api/performance-evaluations/${id}/signature`, { signatureType: type.value, dataUrl: canvas.toDataURL('image/png'), comment: ackComment.value });
        }, 'บันทึกลายเซ็นแล้ว') }, 'บันทึกลายเซ็น'))];
  }

  const name = (uid: number | null) => (uid === null ? '' : d.users[String(uid)] ?? `#${uid}`);
  const rounds = [...new Set(d.approvals.map((x) => x.round))].sort((x, y) => y - x);
  const timeline = rounds.map((r) => h('div', null, h('strong', null, `การส่งครั้งที่ ${r}`), h('ol', null, d.approvals.filter((x) => x.round === r).map((x) =>
    h('li', null, `${x.label} · ${DECISION[x.decision] ?? x.decision}${x.actor_user_id ? ` · ${name(x.actor_user_id)}` : x.approver_user_id ? ` · (${name(x.approver_user_id)})` : ''}${x.decided_at ? ` · ${x.decided_at}` : ''}${x.comment ? ` · “${x.comment}”` : ''}`)))));
  const salary = e.salary_adjustment_type ? `${e.salary_adjustment_type === 'percent' ? `${e.salary_adjustment_value}%` : `${Number(e.salary_adjustment_value).toLocaleString('th-TH')} บาท`} (ข้อเสนอเท่านั้น ไม่เปลี่ยนเงินเดือนอัตโนมัติ)` : null;

  const dlg = modal(`แบบประเมิน #${id}`, [
    h('p', { class: 'muted' }, `${e.emp_code} · ${e.first_name} ${e.last_name} · ${e.company_name} · ${e.template_name}${e.checkpoint_day ? ` · ${e.checkpoint_day} วัน` : ` · ปี ${e.cycle_year}`} · ครบกำหนด ${e.due_date}`),
    h('p', null, h('strong', null, STATUS[e.status] ?? e.status), e.result ? ` · ${e.result}` : '', e.total_score !== null ? ` · ${Number(e.total_score).toFixed(2)}` : '', e.cancel_reason ? ` · ${e.cancel_reason}` : ''),
    d.pending ? h('p', { class: 'muted' }, `ขั้นตอนปัจจุบัน: ${d.pending.label}${!d.access.decide && d.pending.blockedReason ? ` (${d.pending.blockedReason})` : ''}`) : null,
    salary ? h('p', null, `ข้อเสนอปรับค่าจ้างตามหลักเกณฑ์: ${salary}`) : null,
    // no policy: say so instead of silently showing nothing (the recommendation is made at the final approval)
    !salary && d.salaryPolicy === null
      ? h('p', { class: 'alert' }, ['approved', 'completed'].includes(e.status)
        ? 'อนุมัติแล้วโดยไม่มีข้อเสนอปรับค่าจ้าง เพราะขณะอนุมัติยังไม่มีหลักเกณฑ์ปรับค่าจ้างที่ใช้กับบริษัทนี้'
        : 'ยังไม่มีหลักเกณฑ์ปรับค่าจ้างที่ใช้กับแบบประเมินนี้ เมื่ออนุมัติครบจะไม่มีข้อเสนอปรับค่าจ้าง จนกว่า Super Admin จะกำหนดที่เมนู หลักเกณฑ์ปรับค่าจ้าง')
      : null,
    h('h3', null, e.evaluation_type === 'annual' ? 'ส่วนพฤติกรรมและคุณลักษณะ (ระดับ 1–5)' : `หัวข้อการประเมิน (ระดับ ${scale.join(' / ')})`),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, ['#', 'หมวด', 'หัวข้อ', 'คะแนน'].map((x) => h('th', null, x)))), h('tbody', null, rows.map((x) => x.node)))),
    kpiInputs.size ? [h('h3', null, 'ผล KPI (% ความสำเร็จ 0–100)'), h('div', { class: 'grid-form' }, [...kpiInputs].map(([k, input]) => field(`${COMPONENT_LABELS[k]} (น้ำหนัก ${weights?.[k]})`, input)))] : null,
    h('h3', null, e.evaluation_type === 'annual' ? 'สถิติการมาทำงานรวมต่อปี (จำนวนครั้ง)' : 'สถิติการหยุดงาน'),
    h('div', { class: 'grid-form' }, field('มาสาย (ครั้ง)', att.late_count), field('ขาดงาน', att.absent_days), field('ลากิจ', att.personal_days), field('ลาป่วย', att.sick_days),
      field('มาสาย (นาทีรวม)', att.late_minutes), field('หนังสือเตือน (ใบ)', att.warning_count)),
    h('h3', null, 'สรุปคะแนน'), preview,
    e.checkpoint_day === 90 ? h('div', { class: 'grid-form' }, field('ผลการทดลองงาน (ข้อเสนอ)', probDecision), field('ทดลองงานต่อ (วัน)', extendDays)) : null,
    h('div', { class: 'grid-form' }, field('จุดเด่น', strengths), field('ข้อควรปรับปรุง', improvements), field('ข้อเสนอแนะ / Recommendation', recommendation), field('ความเห็นผู้ประเมิน', comment)),
    e.employee_comment ? h('p', null, `ความเห็นของพนักงาน: ${e.employee_comment}`) : null,
    h('h3', null, 'ขั้นตอนอนุมัติ'), rounds.length ? timeline : h('p', { class: 'muted' }, 'ยังไม่ได้ส่งอนุมัติ'),
    d.access.decide ? field('ความเห็นการอนุมัติ', decisionComment) : null,
    d.signatures.length ? [h('h3', null, 'ลายมือชื่อที่บันทึกแล้ว'), h('ul', null, d.signatures.map((s) => h('li', null, `ครั้งที่ ${s.round} · ${SIGN[s.signature_type] ?? s.signature_type} · ${name(s.user_id)} · ${s.signed_at}`)))] : null,
    signBlock,
    msg,
  ], [...actions, h('button', { class: 'btn', onclick: () => dlg.close() }, 'ปิด')]);
}

// ---------- Super Admin: salary adjustment policy ----------

interface Policy { id: number; company_name: string | null; name: string; effective_from: string; active: number; deactivated_at: string | null; ranges: Array<{ min_score: number; max_score: number; grade: string | null; adjustment_type: string; value: number }> }

export async function renderSalaryPolicy(main: HTMLElement): Promise<void> {
  mount(main, loading());
  try {
    const d = await get<{ policies: Policy[] }>('/api/performance-evaluations/salary-policy');
    const companies = await lookup('companies').catch(() => []);
    const reload = () => void renderSalaryPolicy(main);
    const add = () => {
      const name = h('input', { value: 'หลักเกณฑ์ปรับค่าจ้างประจำปี' });
      const date = h('input', { type: 'date', value: new Date().toISOString().slice(0, 10) });
      const company = h('select', null, h('option', { value: '' }, 'ทุกบริษัท'), companies.map((x) => h('option', { value: String(x.value) }, x.label)));
      const body = h('tbody');
      const bands: Array<{ min: HTMLInputElement; grade: HTMLInputElement; type: HTMLSelectElement; value: HTMLInputElement }> = [];
      const addBand = () => {
        const b = { min: h('input', { type: 'number', min: 0, max: 99.99, step: 'any' }), grade: h('input', { maxlength: 10 }), type: h('select', null, h('option', { value: 'percent' }, '% ของเงินเดือน'), h('option', { value: 'amount' }, 'จำนวนเงิน (บาท)')), value: h('input', { type: 'number', min: 0, step: 'any' }) };
        bands.push(b);
        body.append(h('tr', null, h('td', null, b.min), h('td', null, b.grade), h('td', null, b.type), h('td', null, b.value)));
      };
      addBand();
      const msg = h('p', { class: 'form-msg' });
      const dlg = modal('เพิ่มหลักเกณฑ์ปรับค่าจ้าง', h('div', null,
        h('p', { class: 'muted' }, 'แต่ละช่วงเริ่มที่คะแนนที่ระบุ และสิ้นสุดก่อนช่วงถัดไป (ช่วงสุดท้ายถึง 100) ช่วงแรกต้องเริ่มที่ 0 ผลลัพธ์เป็นข้อเสนอเท่านั้น ไม่เปลี่ยนเงินเดือนหรือ Payroll'),
        field('ชื่อ', name), field('วันที่เริ่มใช้', date), field('บริษัท', company),
        h('table', { class: 'table' }, h('thead', null, h('tr', null, ['คะแนนเริ่มต้น', 'เกรด (ถ้ามี)', 'ประเภท', 'อัตรา'].map((x) => h('th', null, x)))), body),
        h('button', { class: 'btn small', onclick: addBand }, '+ เพิ่มช่วง'), msg), [
        h('button', { class: 'btn', onclick: () => dlg.close() }, 'ยกเลิก'),
        h('button', { class: 'btn primary', onclick: async () => {
          try {
            await post('/api/performance-evaluations/salary-policy', {
              name: name.value, effectiveFrom: date.value, companyId: company.value ? Number(company.value) : null,
              ranges: bands.filter((b) => b.min.value !== '').map((b) => ({ minScore: Number(b.min.value), grade: b.grade.value, type: b.type.value, value: Number(b.value.value) })),
            });
            dlg.close();
            toast('บันทึกหลักเกณฑ์แล้ว');
            reload();
          } catch (x) {
            msg.textContent = message(x);
          }
        } }, 'บันทึก'),
      ]);
    };
    mount(main,
      h('div', { class: 'toolbar' }, h('p', { class: 'muted' }, 'หลักเกณฑ์ข้อเสนอการปรับค่าจ้างจากผลประเมินประจำปี ตามช่วงคะแนนและวันที่เริ่มใช้ (Super Admin)'), h('div', { class: 'spacer' }),
        h('button', { class: 'btn primary', onclick: add }, '+ เพิ่มหลักเกณฑ์')),
      d.policies.length ? null : h('p', { class: 'muted' }, 'ยังไม่มีหลักเกณฑ์ ผลประเมินประจำปีจะยังไม่มีข้อเสนอปรับค่าจ้างจนกว่าจะกำหนด'),
      d.policies.map((p) => h('section', { class: 'card' },
        h('h3', null, `${p.name}${p.active ? '' : ' (ปิดใช้งาน)'}`),
        h('p', { class: 'muted' }, `เริ่มใช้ ${p.effective_from} · ${p.company_name ?? 'ทุกบริษัท'}`),
        h('table', { class: 'table' }, h('tbody', null, p.ranges.map((r) => h('tr', null, h('td', null, `${r.min_score} – <${r.max_score === 100 ? '=' : ''} ${r.max_score}`), h('td', null, r.grade ?? ''),
          h('td', null, r.adjustment_type === 'percent' ? `${r.value}%` : `${Number(r.value).toLocaleString('th-TH')} บาท`))))),
        p.active && can('salary_policy.manage') ? h('button', { class: 'btn small', onclick: async () => {
          try {
            await post(`/api/performance-evaluations/salary-policy/${p.id}/deactivate`);
            toast('ปิดใช้งานแล้ว');
            reload();
          } catch (x) {
            toast(message(x), 'error');
          }
        } }, 'ปิดใช้งาน') : null)));
  } catch (e) {
    mount(main, errorBox(e));
  }
}
