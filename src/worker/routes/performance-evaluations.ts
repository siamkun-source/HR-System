/* eslint-disable @typescript-eslint/no-explicit-any */
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { currentUser, requireAuth, requirePerm, requireSuperAdmin } from '../auth';
import { audit } from '../lib/audit';
import { badRequest, conflict, forbidden, intParam, notFound, readJson, str } from '../lib/http';

export const performanceEvaluationRoutes = new Hono<AppEnv>();
performanceEvaluationRoutes.use('*', requireAuth);

const STAFF_ROLES = ['super_admin','hr_admin','hr_manager','hr_leader','hr_staff'];
const canSeeAll = (roles: string[]) => roles.some((r) => STAFF_ROLES.includes(r));
const num = (v: unknown, label: string, min = 0, max = 100000): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw badRequest(label + ' ไม่ถูกต้อง');
  return n;
};

async function evaluation(db: D1Database, id: number) {
  return db.prepare(`SELECT v.*, e.emp_code, e.first_name, e.last_name, e.company_id, e.department_id,
      c.name AS company_name, e.manager_id, t.name AS template_name, t.min_pass_percent, t.performance_weight,
      t.attendance_weight, t.score_scale_json
    FROM performance_evaluations v
    JOIN employees e ON e.id=v.employee_id
    JOIN companies c ON c.id=v.company_id
    JOIN performance_eval_templates t ON t.id=v.template_id
    WHERE v.id=?`).bind(id).first<Record<string, any>>();
}
function assertScope(user: ReturnType<typeof currentUser>, row: Record<string, any>) {
  if (canSeeAll(user.roles) || user.employeeId === row.employee_id) return;
  if (user.roles.includes('performance_manager') && user.employeeId !== null && row.manager_id === user.employeeId) return;
  throw forbidden('ดูได้เฉพาะผลประเมินของตนเองหรือพนักงานในสายบังคับบัญชา');
}

performanceEvaluationRoutes.get('/templates', requirePerm('performance_evaluation.view'), async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT id,code,name,evaluation_type,checkpoint_days_json,employee_group,
      min_pass_percent,performance_weight,attendance_weight,score_scale_json
    FROM performance_eval_templates WHERE active=1 ORDER BY id`).all<Record<string, any>>();
  const criteria = await c.env.DB.prepare(`SELECT id,template_id,category,criterion,sort_order
    FROM performance_eval_criteria WHERE active=1 ORDER BY template_id,sort_order`).all<Record<string, any>>();
  return c.json({ templates: results.map((t) => ({...t, checkpointDays: JSON.parse(t.checkpoint_days_json), scoreScale: JSON.parse(t.score_scale_json),
    criteria: criteria.results.filter((x) => x.template_id === t.id) })) });
});

performanceEvaluationRoutes.get('/salary-policy', requireSuperAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT * FROM salary_adjustment_policies ORDER BY effective_from DESC,id DESC`).all<Record<string, any>>();
  const ranges = await c.env.DB.prepare(`SELECT * FROM salary_adjustment_ranges ORDER BY policy_id,sort_order`).all<Record<string, any>>();
  return c.json({ policies: results.map((p) => ({...p, ranges: ranges.results.filter((r) => r.policy_id === p.id)})) });
});

performanceEvaluationRoutes.put('/salary-policy', requireSuperAdmin, async (c) => {
  const user = currentUser(c);
  const body = await readJson(c);
  const name = str(body,'name',{required:true,max:120}) as string;
  const effectiveFrom = str(body,'effectiveFrom',{required:true,max:10}) as string;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) throw badRequest('วันที่เริ่มใช้ไม่ถูกต้อง');
  const companyId = body.companyId === null || body.companyId === undefined || body.companyId === '' ? null : num(body.companyId,'บริษัท',1,10000000);
  if (!Array.isArray(body.ranges) || body.ranges.length < 1 || body.ranges.length > 20) throw badRequest('กรุณาระบุช่วงคะแนน');
  const ranges = body.ranges.map((r: any, i: number) => ({min:num(r.minScore,'คะแนนต่ำสุด',0,100),max:num(r.maxScore,'คะแนนสูงสุด',0,100),amount:num(r.amount,'จำนวนเงิน',0,100000000),sort:i+1}));
  ranges.sort((a,b)=>a.min-b.min);
  for(let i=0;i<ranges.length;i++){
    const current=ranges[i],previous=i>0?ranges[i-1]:undefined;
    if(!current || current.min>current.max || (previous && current.min<=previous.max)) throw badRequest('ช่วงคะแนนต้องไม่ทับซ้อนกัน');
  }
  const first=ranges.at(0),last=ranges.at(-1);
  if(!first || !last || first.min!==0 || last.max!==100) throw badRequest('ช่วงคะแนนต้องครอบคลุม 0 ถึง 100');
  const db=c.env.DB;
  const created=await db.prepare(`INSERT INTO salary_adjustment_policies(company_id,name,effective_from,active,created_by)
    VALUES(?,?,?,1,?) RETURNING id`).bind(companyId,name,effectiveFrom,user.id).first<{id:number}>();
  if(!created) throw new Error('สร้างหลักเกณฑ์ไม่สำเร็จ');
  await db.batch(ranges.map((r)=>db.prepare(`INSERT INTO salary_adjustment_ranges(policy_id,min_score,max_score,amount,sort_order) VALUES(?,?,?,?,?)`)
    .bind(created.id,r.min,r.max,r.amount,r.sort)));
  await audit(c,'salary_policy.created','salary_adjustment_policy',created.id,{companyId,effectiveFrom,ranges:ranges.length});
  return c.json({ok:true,id:created.id},201);
});

performanceEvaluationRoutes.get('/', requirePerm('performance_evaluation.view'), async (c) => {
  const user=currentUser(c);
  const managerOnly=user.roles.includes('performance_manager')&&!canSeeAll(user.roles);
  const ownOnly=!canSeeAll(user.roles)&&!managerOnly;
  const sql=`SELECT v.id,v.employee_id,v.company_id,v.evaluation_type,v.checkpoint_day,v.cycle_year,v.due_date,v.status,
      v.total_score,v.result,v.salary_adjustment,e.emp_code,e.first_name,e.last_name,c.name AS company_name,t.name AS template_name
    FROM performance_evaluations v JOIN employees e ON e.id=v.employee_id
    JOIN companies c ON c.id=v.company_id JOIN performance_eval_templates t ON t.id=v.template_id
    ${managerOnly?'WHERE (e.manager_id=? OR v.employee_id=?)':ownOnly?'WHERE v.employee_id=?':''} ORDER BY v.due_date DESC,v.id DESC LIMIT 300`;
  const q=c.env.DB.prepare(sql);
  const {results}=managerOnly?await q.bind(user.employeeId ?? -1,user.employeeId ?? -1).all<Record<string,any>>():ownOnly?await q.bind(user.employeeId ?? -1).all<Record<string,any>>():await q.all<Record<string,any>>();
  return c.json(results);
});

performanceEvaluationRoutes.post('/', requirePerm('performance_evaluation.create'), async (c) => {
  const user=currentUser(c), body=await readJson(c), db=c.env.DB;
  const employeeId=num(body.employeeId,'พนักงาน',1,10000000), templateId=num(body.templateId,'แบบประเมิน',1,10000000);
  const dueDate=str(body,'dueDate',{required:true,max:10}) as string;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw badRequest('วันที่ประเมินไม่ถูกต้อง');
  const emp=await db.prepare('SELECT id,company_id,manager_id FROM employees WHERE id=? AND status IN (\'active\',\'probation\')').bind(employeeId).first<{id:number;company_id:number;manager_id:number|null}>();
  if(!emp) throw notFound('ไม่พบพนักงานที่ยังปฏิบัติงาน');
  if(!canSeeAll(user.roles) && user.employeeId!==employeeId && !(user.roles.includes('performance_manager') && emp.manager_id===user.employeeId)) throw forbidden();
  const template=await db.prepare('SELECT * FROM performance_eval_templates WHERE id=? AND active=1').bind(templateId).first<Record<string,any>>();
  if(!template) throw notFound('ไม่พบแบบประเมิน');
  const checkpoint=template.evaluation_type==='probation'?num(body.checkpointDay,'รอบทดลองงาน',1,120):null;
  if(checkpoint!==null && !(JSON.parse(template.checkpoint_days_json) as number[]).includes(checkpoint)) throw badRequest('รอบประเมินไม่ตรงกับแบบประเมิน');
  const year=template.evaluation_type==='annual'?num(body.cycleYear,'ปีประเมิน',2000,2600):null;
  try {
    const row=await db.prepare(`INSERT INTO performance_evaluations(employee_id,company_id,template_id,evaluation_type,checkpoint_day,cycle_year,due_date,evaluator_user_id,created_by)
      VALUES(?,?,?,?,?,?,?,?,?) RETURNING id`).bind(employeeId,emp.company_id,templateId,template.evaluation_type,checkpoint,year,dueDate,user.id,user.id).first<{id:number}>();
    if(!row) throw new Error('insert failed');
    await db.prepare('INSERT INTO performance_eval_attendance(evaluation_id) VALUES(?)').bind(row.id).run();
    await audit(c,'performance_evaluation.created','performance_evaluation',row.id,{employeeId,templateCode:template.code,checkpoint,year});
    return c.json({id:row.id},201);
  } catch(e) {
    if(e instanceof Error && /UNIQUE/i.test(e.message)) throw conflict('มีรายการประเมินรอบนี้อยู่แล้ว');
    throw e;
  }
});

performanceEvaluationRoutes.get('/:id', requirePerm('performance_evaluation.view'), async (c) => {
  const user=currentUser(c),id=intParam(c.req.param('id'));
  const row=await evaluation(c.env.DB,id);
  if(!row) throw notFound('ไม่พบแบบประเมิน');
  assertScope(user,row);
  const [scores,attendance,approvals,signatures]=await Promise.all([
    c.env.DB.prepare(`SELECT s.criteria_id,s.score,s.comment,c.category,c.criterion,c.sort_order
      FROM performance_eval_scores s JOIN performance_eval_criteria c ON c.id=s.criteria_id
      WHERE s.evaluation_id=? ORDER BY c.sort_order`).bind(id).all<Record<string,any>>(),
    c.env.DB.prepare('SELECT * FROM performance_eval_attendance WHERE evaluation_id=?').bind(id).first<Record<string,any>>(),
    c.env.DB.prepare('SELECT step,role_code,decision,actor_user_id,comment,decided_at FROM performance_eval_approvals WHERE evaluation_id=? ORDER BY step').bind(id).all<Record<string,any>>(),
    c.env.DB.prepare('SELECT signature_type,user_id,signed_at,sha256 FROM performance_eval_signatures WHERE evaluation_id=? ORDER BY id').bind(id).all<Record<string,any>>()
  ]);
  const criteria=await c.env.DB.prepare('SELECT id,category,criterion,sort_order FROM performance_eval_criteria WHERE template_id=? AND active=1 ORDER BY sort_order').bind(row.template_id).all<Record<string,any>>();
  return c.json({evaluation:row,criteria:criteria.results,scores:scores.results,attendance,approvals:approvals.results,signatures:signatures.results});
});

performanceEvaluationRoutes.put('/:id', requirePerm('performance_evaluation.update'), async (c) => {
  const user=currentUser(c),id=intParam(c.req.param('id')),body=await readJson(c),db=c.env.DB;
  const row=await evaluation(db,id);
  if(!row) throw notFound('ไม่พบแบบประเมิน');
  assertScope(user,row);
  if(!['draft','rejected'].includes(row.status)) throw conflict('รายการที่ส่งอนุมัติแล้วไม่สามารถแก้ไขได้');
  if(!Array.isArray(body.scores)) throw badRequest('กรุณาระบุคะแนนรายหัวข้อ');
  const criteria=await db.prepare('SELECT id FROM performance_eval_criteria WHERE template_id=? AND active=1').bind(row.template_id).all<{id:number}>();
  if(body.scores.length!==criteria.results.length) throw badRequest('กรุณาให้คะแนนครบทุกหัวข้อ');
  const validIds=new Set(criteria.results.map(x=>x.id));
  const scale=JSON.parse(row.score_scale_json) as number[];
  const scores=body.scores.map((s:any)=>{
    const cid=num(s.criteriaId,'หัวข้อ',1,10000000),score=num(s.score,'คะแนน',1,5);
    if(!validIds.has(cid)||!scale.includes(score)) throw badRequest('หัวข้อหรือคะแนนไม่ถูกต้อง');
    return {criteriaId:cid,score,comment:typeof s.comment==='string'?s.comment.slice(0,1000):null};
  });
  const sum=scores.reduce((a,s)=>a+s.score,0),max=scores.length*Math.max(...scale);
  const performancePercent=max?sum/max*100:0;
  const attendanceScore=row.evaluation_type==='annual'?num(body.attendanceScore,'คะแนนสถิติ',0,100):null;
  const attendanceBody=body.attendance&&typeof body.attendance==='object'?body.attendance as Record<string,unknown>:{};
  const attendance={
    sick:num(attendanceBody.sickDays??0,'วันลาป่วย',0,366),
    personal:num(attendanceBody.personalDays??0,'วันลากิจ',0,366),
    absent:num(attendanceBody.absentDays??0,'วันขาดงาน',0,366),
    lateCount:num(attendanceBody.lateCount??0,'จำนวนครั้งมาสาย',0,10000),
    lateMinutes:num(attendanceBody.lateMinutes??0,'นาทีมาสาย',0,100000),
    warnings:num(attendanceBody.warningCount??0,'จำนวนใบเตือน',0,1000)
  };
  const total=row.evaluation_type==='annual'
    ? performancePercent*Number(row.performance_weight)+Number(attendanceScore)*Number(row.attendance_weight)
    : performancePercent;
  const recommendation=str(body,'recommendation',{max:1000});
  const comment=str(body,'comment',{max:3000});
  const statements=[
    db.prepare('DELETE FROM performance_eval_scores WHERE evaluation_id=?').bind(id),
    ...scores.map(s=>db.prepare('INSERT INTO performance_eval_scores(evaluation_id,criteria_id,score,comment) VALUES(?,?,?,?)').bind(id,s.criteriaId,s.score,s.comment)),
    db.prepare(`INSERT INTO performance_eval_attendance(evaluation_id,sick_days,personal_days,absent_days,late_count,late_minutes,warning_count)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(evaluation_id) DO UPDATE SET sick_days=excluded.sick_days,personal_days=excluded.personal_days,
      absent_days=excluded.absent_days,late_count=excluded.late_count,late_minutes=excluded.late_minutes,warning_count=excluded.warning_count,updated_at=datetime('now')`)
      .bind(id,attendance.sick,attendance.personal,attendance.absent,attendance.lateCount,attendance.lateMinutes,attendance.warnings),
    db.prepare(`UPDATE performance_evaluations SET performance_percent=?,attendance_score=?,total_score=?,recommendation=?,comment=?,
      result=?,updated_at=datetime('now'),updated_by=? WHERE id=?`).bind(performancePercent,attendanceScore,total,recommendation,comment,
        total>=Number(row.min_pass_percent)?'ผ่านเกณฑ์':'ไม่ผ่านเกณฑ์',user.id,id)
  ];
  await db.batch(statements);
  await audit(c,'performance_evaluation.updated','performance_evaluation',id,{scoreCount:scores.length,totalScore:total});
  return c.json({ok:true,performancePercent,totalScore:total,result:total>=Number(row.min_pass_percent)?'ผ่านเกณฑ์':'ไม่ผ่านเกณฑ์'});
});

performanceEvaluationRoutes.post('/:id/submit', requirePerm('performance_evaluation.update'), async (c) => {
  const user=currentUser(c),id=intParam(c.req.param('id')),db=c.env.DB;
  const row=await evaluation(db,id);
  if(!row) throw notFound('ไม่พบแบบประเมิน');
  assertScope(user,row);
  if(!['draft','rejected'].includes(row.status)) throw conflict('รายการนี้ส่งอนุมัติไปแล้ว');
  const count=await db.prepare('SELECT COUNT(*) n FROM performance_eval_scores WHERE evaluation_id=?').bind(id).first<{n:number}>();
  const expected=await db.prepare('SELECT COUNT(*) n FROM performance_eval_criteria WHERE template_id=? AND active=1').bind(row.template_id).first<{n:number}>();
  if((count?.n??0)!==(expected?.n??0)||(expected?.n??0)===0) throw conflict('กรุณาบันทึกคะแนนครบทุกหัวข้อก่อนส่งอนุมัติ');
  const roles=row.evaluation_type==='probation'&&row.checkpoint_day===90?['hr_manager','hr_leader','super_admin']:['hr_manager','hr_leader'];
  await db.batch([
    db.prepare('DELETE FROM performance_eval_approvals WHERE evaluation_id=?').bind(id),
    ...roles.map((role:string,i:number)=>db.prepare('INSERT INTO performance_eval_approvals(evaluation_id,step,role_code) VALUES(?,?,?)').bind(id,i+1,role)),
    db.prepare(`UPDATE performance_evaluations SET status='pending_approval',current_step=1,updated_at=datetime('now'),updated_by=? WHERE id=?`).bind(user.id,id)
  ]);
  await audit(c,'performance_evaluation.submitted','performance_evaluation',id,{approvalRoles:roles});
  return c.json({ok:true});
});

performanceEvaluationRoutes.post('/:id/decision', requirePerm('performance_evaluation.approve'), async (c) => {
  const user=currentUser(c),id=intParam(c.req.param('id')),body=await readJson(c),db=c.env.DB;
  const row=await evaluation(db,id);
  if(!row) throw notFound('ไม่พบแบบประเมิน');
  if(row.status!=='pending_approval') throw conflict('รายการนี้ไม่ได้อยู่ระหว่างอนุมัติ');
  if(row.evaluator_user_id===user.id) throw forbidden('ผู้ประเมินไม่สามารถอนุมัติรายการที่ตนเองประเมินได้');
  const decision=body.decision;
  if(!['approved','rejected'].includes(String(decision))) throw badRequest('ผลอนุมัติไม่ถูกต้อง');
  const pending=await db.prepare(`SELECT * FROM performance_eval_approvals WHERE evaluation_id=? AND decision='pending' ORDER BY step LIMIT 1`).bind(id).first<Record<string,any>>();
  if(!pending) throw conflict('ไม่พบขั้นตอนอนุมัติที่รอดำเนินการ');
  const approverRoles:Record<string,string[]>={hr_manager:['hr_manager'],hr_leader:['hr_leader'],super_admin:['super_admin']};
  if(!(approverRoles[pending.role_code]??[pending.role_code]).some((role)=>user.roles.includes(role))) throw forbidden('ไม่มีสิทธิ์อนุมัติในขั้นตอนนี้');
  const comment=str(body,'comment',{max:1000});
  if(decision==='rejected'){
    await db.batch([
      db.prepare(`UPDATE performance_eval_approvals SET decision='rejected',actor_user_id=?,comment=?,decided_at=datetime('now') WHERE id=?`).bind(user.id,comment,pending.id),
      db.prepare(`UPDATE performance_evaluations SET status='rejected',updated_at=datetime('now'),updated_by=? WHERE id=?`).bind(user.id,id)
    ]);
  }else{
    await db.prepare(`UPDATE performance_eval_approvals SET decision='approved',actor_user_id=?,comment=?,decided_at=datetime('now') WHERE id=?`).bind(user.id,comment,pending.id).run();
    const next=await db.prepare(`SELECT * FROM performance_eval_approvals WHERE evaluation_id=? AND decision='pending' ORDER BY step LIMIT 1`).bind(id).first<{step:number}>();
    if(next) await db.prepare('UPDATE performance_evaluations SET current_step=?,updated_at=datetime(\'now\'),updated_by=? WHERE id=?').bind(next.step,user.id,id).run();
    else {
      const policy=await db.prepare(`SELECT p.id,r.amount FROM salary_adjustment_policies p
        JOIN salary_adjustment_ranges r ON r.policy_id=p.id
        WHERE p.active=1 AND (p.company_id=? OR p.company_id IS NULL) AND p.effective_from<=?
        AND (p.effective_to IS NULL OR p.effective_to>=?)
        AND r.min_score<=? AND r.max_score>=?
        ORDER BY CASE WHEN p.company_id=? THEN 0 ELSE 1 END,p.effective_from DESC LIMIT 1`)
        .bind(row.company_id,row.due_date,row.due_date,row.total_score??0,row.total_score??0,row.company_id).first<{id:number;amount:number}>();
      const passed=Number(row.total_score??0)>=Number(row.min_pass_percent);
      await db.prepare(`UPDATE performance_evaluations SET status='approved',current_step=0,result=?,salary_adjustment=?,updated_at=datetime('now'),updated_by=? WHERE id=?`)
        .bind(passed?'ผ่านเกณฑ์':'ไม่ผ่านเกณฑ์',row.evaluation_type==='annual'?(passed?(policy?.amount??0):0):null,user.id,id).run();
    }
  }
  await audit(c,'performance_evaluation.decision','performance_evaluation',id,{decision,step:pending.step,role:pending.role_code});
  return c.json({ok:true});
});

performanceEvaluationRoutes.post('/:id/signature', requirePerm('performance_evaluation.view'), async (c) => {
  const user=currentUser(c),id=intParam(c.req.param('id')),body=await readJson(c),db=c.env.DB;
  const row=await evaluation(db,id);
  if(!row) throw notFound('ไม่พบแบบประเมิน');
  assertScope(user,row);
  const type=str(body,'signatureType',{required:true,max:30}) as string;
  if(!['evaluator','manager','hr','director','employee_ack'].includes(type)) throw badRequest('ประเภทลายเซ็นไม่ถูกต้อง');
  if(type==='evaluator'&&row.evaluator_user_id!==user.id) throw forbidden('เฉพาะผู้ประเมินที่สร้างรายการเท่านั้นที่ลงนามได้');
  if(type==='employee_ack'&&(user.employeeId!==row.employee_id||row.status!=='approved')) throw forbidden('พนักงานลงนามรับทราบได้หลังอนุมัติครบแล้วเท่านั้น');
  if(['manager','hr','director'].includes(type)){
    const role=type==='manager'?'hr_manager':type==='hr'?'hr_leader':'super_admin';
    const approved=await db.prepare(`SELECT id FROM performance_eval_approvals WHERE evaluation_id=? AND role_code=? AND decision='approved' AND actor_user_id=?`).bind(id,role,user.id).first();
    if(!approved) throw forbidden('ต้องอนุมัติในขั้นตอนของตนก่อนลงนาม');
  }
  const dataUrl=str(body,'dataUrl',{required:true,max:180000}) as string;
  const match=/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if(!match) throw badRequest('ไฟล์ลายเซ็นต้องเป็น PNG');
  const binary=atob(match[1] ?? '');
  if(binary.length<100||binary.length>120000) throw badRequest('ขนาดลายเซ็นไม่ถูกต้อง');
  const bytes=Uint8Array.from(binary,(ch)=>ch.charCodeAt(0));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  const sha=[...new Uint8Array(digest)].map((x)=>x.toString(16).padStart(2,'0')).join('');
  const key=`performance-signatures/${id}/${type}-${user.id}-${Date.now()}.png`;
  await c.env.AVATARS.put(key,bytes,{httpMetadata:{contentType:'image/png'}});
  await db.prepare(`INSERT INTO performance_eval_signatures(evaluation_id,user_id,signature_type,object_key,sha256,ip,user_agent)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(evaluation_id,signature_type) DO UPDATE SET user_id=excluded.user_id,object_key=excluded.object_key,
    sha256=excluded.sha256,signed_at=datetime('now'),ip=excluded.ip,user_agent=excluded.user_agent`)
    .bind(id,user.id,type,key,sha,c.req.header('cf-connecting-ip')??null,(c.req.header('user-agent')??'').slice(0,200)).run();
  if(type==='employee_ack') await db.prepare(`UPDATE performance_evaluations SET status='completed',updated_at=datetime('now') WHERE id=?`).bind(id).run();
  await audit(c,'performance_evaluation.signed','performance_evaluation',id,{signatureType:type,sha256:sha});
  return c.json({ok:true,signedAt:new Date().toISOString()});
});
