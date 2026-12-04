// Employee performance evaluation in the browser (local only; fresh local D1; demo seed + synthetic users).
// Reporting line of the demo seed: E007 (employee) → E005 (supervisor) → E001 (department manager).
// Walks one annual review through the UI: the supervisor scores and submits, the department manager returns it without
// a reason (refused) and with one, the supervisor resubmits (round 2), department manager → HR Manager → MD approve,
// the employee sees the result read-only without salary fields. HR / MD are told that no salary policy applies; the
// Super Admin salary-policy page refuses a band set that does not start at 0 and saves a valid one. Phone layout
// without page overflow; no console errors and no HTTP 5xx.
// PDF: no button while pending; once approved the export shows a loading state, names the file, prints only the A4
// document (page.pdf(): A4 size, Thai text decoded from the embedded fonts, approvers, no salary), cleans up, and
// shows a refused export as an error.
// usage: node tests/ui/ui-performance.mjs [--out <dir>]
import { chromium } from 'playwright-core';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { ROOT, EXE, SERVER_SPAWN, arg, outDir, freePort, stopServer } from './lib/env.mjs';
import { readPdf } from './lib/pdf-text.mjs';

const W = join('node_modules', 'wrangler', 'bin', 'wrangler.js');
const OUT = arg('out') || outDir('performance');
mkdirSync(OUT, { recursive: true });
const run = (args, env = {}) => execFileSync(process.execPath, args, { cwd: ROOT, env: { ...process.env, CI: '1', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

run(['scripts/build-web.mjs']);
const persist = join('.tmp', `performance-${Date.now()}`);
run([W, 'd1', 'migrations', 'apply', 'hr-system-db', '--local', '--persist-to', persist]);
run([W, 'd1', 'execute', 'hr-system-db', '--local', '--persist-to', persist, '--file', 'seeds/demo.sql']);
const USERS = {
  p_emp: { roles: ['employee'], employee: 'E007' },
  p_sup: { roles: ['employee'], employee: 'E005' },
  p_dm: { roles: ['employee'], employee: 'E001' },
  p_hr: { roles: ['hr_manager'], employee: 'E002' },
  p_md: { roles: ['managing_director', 'employee'], employee: 'E004' },
  p_admin: { roles: ['super_admin'] },
};
const pw = {};
for (const [u, x] of Object.entries(USERS)) {
  pw[u] = `Pe-${randomBytes(9).toString('base64url')}-7q`;
  const f = join(persist, `${u}.sql`);
  run(['scripts/create-user.mjs', '--username', u, '--display', `ทดสอบ ${u}`, '--out', f, '--cred-file', join(persist, 'c.txt'), ...x.roles.flatMap((r) => ['--role', r]), ...(x.employee ? ['--employee', x.employee] : [])], { NEW_USER_PASSWORD: pw[u] });
  run([W, 'd1', 'execute', 'hr-system-db', '--local', '--persist-to', persist, '--file', f]);
}
const sql = (command) => JSON.parse(run([W, 'd1', 'execute', 'hr-system-db', '--local', '--persist-to', persist, '--json', '--command', command]))[0].results;
const port = await freePort();
const dev = spawn(process.execPath, [W, 'dev', '--local', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', persist, '--var', `MFA_ENCRYPTION_KEY:${randomBytes(32).toString('base64')}`, '--show-interactive-dev-session=false'], SERVER_SPAWN);
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 240; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }

function totp(secret) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
  for (const c of secret.replace(/\s/g, '')) bits += A.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const mac = createHmac('sha1', key).update(msg).digest(); const o = mac[19] & 15;
  return String((mac.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };
const errors = [];
const browser = await chromium.launch({ executablePath: EXE });

async function session(user, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport, locale: 'th-TH' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${user}: ${e.message}`));
  // 4xx answers are expected here (refused actions); only browser errors and 5xx count
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${user}: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() >= 500) errors.push(`${user}: HTTP ${r.status()} ${r.url()}`); });
  await page.goto(BASE + '/login'); await page.waitForSelector('input[name=username]');
  await page.fill('input[name=username]', user); await page.fill('input[name=password]', pw[user]); await page.click('button.auth-submit');
  await page.waitForSelector('nav.sidebar, button:has-text("เริ่มตั้งค่า MFA"), input[name=totp]:visible');
  if (await page.$('button:has-text("เริ่มตั้งค่า MFA")')) {
    await page.click('button:has-text("เริ่มตั้งค่า MFA")');
    const secret = (await page.textContent('code.secret')).trim();
    await page.fill('.mfa-setup input', totp(secret));
    await page.click('text=ยืนยันและเปิดใช้');
  }
  await page.waitForSelector('nav.sidebar');
  return { ctx, page };
}
const openEval = async (page, id) => {
  await page.goto(`${BASE}/performance/evaluations?id=${id}`);
  await page.waitForSelector('.modal .modal-actions');
  return page.locator('.modal').last();
};
const click = async (page, modal, label) => {
  await modal.locator(`.modal-actions button:text-is("${label}")`).click();
  await page.waitForTimeout(900);
};
const state = (id) => sql(`SELECT status, round FROM performance_evaluations WHERE id = ${id}`)[0];
const noPageOverflow = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);

try {
  // ---- HR Manager: page, create dialog, the annual review of E007 --------------------------------------------------
  const hr = await session('p_hr');
  await hr.page.goto(BASE + '/performance/evaluations');
  await hr.page.waitForSelector('main button:has-text("+ สร้างการประเมิน")');
  const head = await hr.page.textContent('main');
  check('HR: the page renders in Thai with the status tabs', head.includes('รอฉันอนุมัติ') && head.includes('ประเมินทดลองงาน'));
  await hr.page.click('main button:has-text("+ สร้างการประเมิน")');
  await hr.page.waitForSelector('.modal select');
  const options = await hr.page.$$eval('.modal select >> nth=0', (s) => s[0] ? [...s[0].options].map((o) => o.textContent) : []);
  check('HR: the create dialog lists employees of the company', options.some((o) => o.includes('E007')), `${options.length} options`);
  await hr.page.click('.modal .modal-actions button:text-is("ยกเลิก")');
  const tplId = sql("SELECT id FROM performance_eval_templates WHERE code = 'ANNUAL_STAFF'")[0].id;
  const empId = sql("SELECT id FROM employees WHERE emp_code = 'E007'")[0].id;
  const y = new Date().getUTCFullYear();
  const made = await hr.page.evaluate(async (b) => {
    const r = await fetch('/api/performance-evaluations', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hr-requested': '1' }, body: JSON.stringify(b) });
    return { status: r.status, body: await r.json() };
  }, { employeeId: empId, templateId: tplId, dueDate: `${y}-12-31`, cycleYear: y });
  check('HR created the annual review (the supervisor becomes the evaluator)', made.status === 201, JSON.stringify(made).slice(0, 120));
  const id = made.body.id;
  await hr.page.screenshot({ path: join(OUT, 'hr-list-1440.png'), fullPage: true });

  // ---- supervisor: scores in the UI, incomplete submit refused, then submits --------------------------------------
  const sup = await session('p_sup');
  let m = await openEval(sup.page, id);
  await click(sup.page, m, 'บันทึกและส่งอนุมัติ');
  const incomplete = (await m.locator('.form-msg').last().textContent()) ?? '';
  check('supervisor: submitting without scores is refused with a Thai message', state(id).status === 'draft' && incomplete.trim().length > 0, incomplete.trim().slice(0, 80));
  for (const s of await m.locator('tbody select:not([disabled])').all()) await s.selectOption('4');
  for (const n of await m.locator('input[type=number]:not([disabled])').all()) await n.fill('1');
  const preview = await m.locator('.card').first().textContent();
  check('supervisor: the score preview shows a total and a grade', /เกรด/.test(preview ?? ''), (preview ?? '').slice(-60));
  await click(sup.page, m, 'บันทึกและส่งอนุมัติ');
  check('supervisor submitted (pending approval, round 1)', state(id).status === 'pending_approval' && state(id).round === 1, JSON.stringify(state(id)));

  // ---- department manager: return without a reason (refused), with a reason ---------------------------------------
  const dm = await session('p_dm');
  await dm.page.goto(BASE + '/performance/evaluations?filter=mine');
  await dm.page.waitForSelector('main table');
  check('department manager: the review is under "รอฉันอนุมัติ"', (await dm.page.textContent('main table')).includes('E007'));
  m = await openEval(dm.page, id);
  await click(dm.page, m, 'ส่งกลับแก้ไข');
  check('department manager: a return without a reason is refused', state(id).status === 'pending_approval' && /เหตุผล/.test((await m.locator('.form-msg').last().textContent()) ?? ''));
  await m.locator('textarea[placeholder^="ความเห็นของผู้อนุมัติ"]').fill('uitest กรุณาตรวจ KPI อีกครั้ง');
  await click(dm.page, m, 'ส่งกลับแก้ไข');
  check('department manager returned it with a reason', state(id).status === 'rejected', JSON.stringify(state(id)));

  // ---- supervisor resubmits: round 2, round 1 kept ----------------------------------------------------------------
  m = await openEval(sup.page, id);
  check('supervisor: the timeline shows the reason of round 1', ((await m.textContent()) ?? '').includes('uitest กรุณาตรวจ KPI อีกครั้ง'));
  await click(sup.page, m, 'บันทึกและส่งอนุมัติ');
  check('supervisor resubmitted as round 2', state(id).status === 'pending_approval' && state(id).round === 2, JSON.stringify(state(id)));

  // ---- department manager → HR Manager → MD ------------------------------------------------------------------------
  m = await openEval(dm.page, id);
  await click(dm.page, m, 'อนุมัติ');
  m = await openEval(hr.page, id);
  const hrText = (await m.textContent()) ?? '';
  check('HR: the missing salary policy is announced before the final approval', hrText.includes('ยังไม่มีหลักเกณฑ์ปรับค่าจ้าง'));
  check('HR: both rounds are in the timeline', hrText.includes('การส่งครั้งที่ 1') && hrText.includes('การส่งครั้งที่ 2'));
  check('HR: no "บันทึก PDF" while the review is still pending', (await m.locator('.modal-actions button:text-is("บันทึก PDF")').count()) === 0);
  await click(hr.page, m, 'อนุมัติ');
  const md = await session('p_md');
  m = await openEval(md.page, id);
  check('MD: the MD step is the current one', ((await m.textContent()) ?? '').includes('ขั้นตอนปัจจุบัน: กรรมการผู้จัดการ (MD)'));
  await click(md.page, m, 'อนุมัติ');
  check('MD approved: the review is approved', state(id).status === 'approved', JSON.stringify(state(id)));
  m = await openEval(md.page, id);
  check('MD: approved without a recommendation is said explicitly', ((await m.textContent()) ?? '').includes('อนุมัติแล้วโดยไม่มีข้อเสนอปรับค่าจ้าง'));
  const decisions = sql(`SELECT step_code, decision FROM performance_eval_approvals WHERE evaluation_id = ${id} AND round = 2 ORDER BY step`);
  check('approvals of round 2: supervisor, department manager, HR, MD all approved', decisions.map((d) => `${d.step_code}:${d.decision}`).join() === 'supervisor:approved,department_manager:approved,hr:approved,md:approved', JSON.stringify(decisions));

  // ---- the employee: read-only, no salary fields, can acknowledge ---------------------------------------------------
  const emp = await session('p_emp');
  m = await openEval(emp.page, id);
  const empText = (await m.textContent()) ?? '';
  check('employee: sees the approved result', empText.includes('อนุมัติแล้ว'));
  check('employee: no salary recommendation or policy notice', !empText.includes('ปรับค่าจ้าง'));
  check('employee: no edit or approve buttons; scores are read-only', !(await m.locator('.modal-actions button:text-is("อนุมัติ"), .modal-actions button:text-is("บันทึกคะแนน")').count()) && (await m.locator('tbody select:not([disabled])').count()) === 0);
  check('employee: the acknowledgement signature is offered', empText.includes('บันทึกลายเซ็น'));

  // ---- PDF of the approved review: MD and the employee get the button; the document is a real A4 PDF in Thai --------
  m = await openEval(md.page, id);
  check('MD: "บันทึก PDF" is offered once every step is approved', (await m.locator('.modal-actions button:text-is("บันทึก PDF")').count()) === 1);
  const p = emp.page;
  m = await openEval(p, id);
  // the print dialog cannot be driven headless: record the call instead, and keep the print layout for page.pdf()
  await p.evaluate(() => { window.__printed = null; window.print = () => { window.__printed = { title: document.title, cls: document.body.className }; }; });
  await p.route('**/api/performance-evaluations/*/export', async (r) => { await new Promise((x) => setTimeout(x, 700)); await r.continue(); });
  const pdfBtn = m.locator('.modal-actions button[data-action="export-pdf"]');
  await pdfBtn.click();
  check('PDF: a loading state while the data is fetched', (await pdfBtn.textContent())?.includes('กำลังเตรียม PDF') && await pdfBtn.isDisabled());
  await p.waitForFunction(() => window.__printed !== null, null, { timeout: 15000 });
  await p.unroute('**/api/performance-evaluations/*/export');
  const printed = await p.evaluate(() => window.__printed);
  check('PDF: the file name is Performance-Evaluation-{code}-{period}', printed.title === `Performance-Evaluation-E007-${y}`, printed.title);
  check('PDF: success message and the button is ready again', ((await p.textContent('#toasts')) ?? '').includes('บันทึกเป็น PDF') && (await pdfBtn.textContent()) === 'บันทึก PDF' && !(await pdfBtn.isDisabled()));
  const docText = (await p.textContent('#eval-print')) ?? '';
  const salary = String(sql("SELECT base_salary FROM employees WHERE emp_code = 'E007'")[0].base_salary ?? '');
  const people = ['ทดสอบ p_sup', 'ทดสอบ p_dm', 'ทดสอบ p_hr', 'ทดสอบ p_md'];
  check('PDF document: employee, criteria scores, total, grade, approvers by name with times', docText.includes('E007') && docText.includes('4 / 5') && /เกรด/.test(docText)
    && people.every((x) => docText.includes(x)) && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(docText) && docText.includes('uitest กรุณาตรวจ KPI อีกครั้ง'));
  check('PDF document: no salary amount or recommendation', !!salary && !docText.includes(salary) && !docText.includes(Number(salary).toLocaleString('en-US')) && !docText.includes('ข้อเสนอปรับค่าจ้าง'));
  await p.emulateMedia({ media: 'print' });
  await p.setViewportSize({ width: 794, height: 1123 });
  await p.screenshot({ path: join(OUT, 'pdf-print-layout.png'), fullPage: true });
  const pdfPath = join(OUT, `${printed.title}.pdf`);
  const pdf = readPdf(await p.pdf({ path: pdfPath, preferCSSPageSize: true, printBackground: true }));
  const flat = pdf.text.replace(/\s+/g, '');
  check('PDF file: A4 portrait (595 × 842 pt)', !!pdf.size && Math.abs(pdf.size.width - 595.3) < 2 && Math.abs(pdf.size.height - 841.9) < 2, JSON.stringify(pdf.size) + ` · ${pdf.pages} page(s)`);
  check('PDF file: Thai text is embedded as Thai characters (title, labels, approvers)', ['แบบบันทึกผลการประเมินการปฏิบัติงาน', 'ประวัติการอนุมัติ', 'กรรมการผู้จัดการ(MD)', 'ทดสอบp_md', 'E007'].every((x) => flat.includes(x)), `fonts: ${pdf.fonts.join(', ')}`);
  check('PDF file: only the evaluation document is printed (no menu or dialog)', !flat.includes('รอฉันอนุมัติ') && !flat.includes('บันทึกลายเซ็น'));
  await p.emulateMedia({ media: 'screen' });
  await p.evaluate(() => window.dispatchEvent(new window.Event('afterprint')));
  check('PDF: after printing the document is removed and the title restored', (await p.locator('#eval-print').count()) === 0 && !(await p.evaluate(() => document.body.classList.contains('print-eval'))) && !(await p.title()).startsWith('Performance-Evaluation'));
  // an export refused by the server (e.g. the evaluation changed meanwhile) shows the reason and keeps the dialog usable
  await p.route('**/api/performance-evaluations/*/export', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'conflict', message: 'บันทึก PDF ได้เฉพาะแบบประเมินที่อนุมัติครบทุกขั้นตอนแล้วเท่านั้น' } }) }));
  await pdfBtn.click();
  await p.waitForTimeout(600);
  check('PDF: an error is shown and nothing is printed', ((await m.locator('.form-msg').last().textContent()) ?? '').includes('บันทึก PDF ไม่สำเร็จ') && (await p.locator('#eval-print').count()) === 0 && (await pdfBtn.textContent()) === 'บันทึก PDF');
  await p.unroute('**/api/performance-evaluations/*/export');

  // ---- Super Admin: salary policy page ------------------------------------------------------------------------------
  const admin = await session('p_admin');
  await admin.page.goto(BASE + '/admin/salary-policy');
  await admin.page.waitForSelector('main button:has-text("+ เพิ่มหลักเกณฑ์")');
  check('Super Admin: the empty state explains that no recommendation is made', ((await admin.page.textContent('main')) ?? '').includes('ยังไม่มีหลักเกณฑ์'));
  await admin.page.click('main button:has-text("+ เพิ่มหลักเกณฑ์")');
  const dlg = admin.page.locator('.modal').last();
  await dlg.locator('input[type=date]').fill('2000-01-01');
  await dlg.locator('tbody tr').first().locator('input[type=number]').first().fill('10');
  await dlg.locator('tbody tr').first().locator('input[type=number]').last().fill('3');
  await dlg.locator('.modal-actions button:text-is("บันทึก")').click();
  await admin.page.waitForTimeout(800);
  check('Super Admin: a band set not starting at 0 is refused', /เริ่มที่ 0/.test((await dlg.locator('.form-msg').textContent()) ?? '') && sql('SELECT COUNT(*) AS n FROM salary_adjustment_policies')[0].n === 0);
  await dlg.locator('tbody tr').first().locator('input[type=number]').first().fill('0');
  await dlg.locator('.modal-actions button:text-is("บันทึก")').click();
  await admin.page.waitForSelector('main section.card');
  check('Super Admin: a valid policy is saved and listed', sql('SELECT COUNT(*) AS n FROM salary_adjustment_ranges')[0].n === 1 && ((await admin.page.textContent('main section.card')) ?? '').includes('3%'));
  check('salary policy changed no salary', sql("SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'salary_history.%' OR action LIKE 'employee.update%'")[0].n === 0);

  // ---- phone layout --------------------------------------------------------------------------------------------------
  const phone = await session('p_hr', { width: 375, height: 800 });
  await phone.page.goto(BASE + '/performance/evaluations');
  await phone.page.waitForSelector('main table');
  check('HR at 375px: list without page overflow', await noPageOverflow(phone.page));
  await openEval(phone.page, id);
  check('HR at 375px: detail dialog without page overflow', await noPageOverflow(phone.page));
  await phone.page.screenshot({ path: join(OUT, 'hr-detail-375.png'), fullPage: true });
  for (const s of [hr, sup, dm, md, emp, admin, phone]) await s.ctx.close();
} catch (e) {
  check('suite ran to the end', false, e instanceof Error ? e.message : String(e));
} finally {
  await browser.close();
  await stopServer(dev);
}
check('no console errors, page errors or HTTP 5xx', errors.length === 0, errors.slice(0, 5).join(' | '));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed · screenshots in ${OUT}`);
process.exit(failed ? 1 : 0);
