/* eslint-disable @typescript-eslint/no-explicit-any */
import {get,post,put} from '../api';
import {h,mount,loading,errorBox,modal,toast} from '../dom';
import {can} from '../app';
import {lookup} from './crud';

type T={id:number;name:string;evaluation_type:string;checkpointDays:number[];scoreScale:number[]};
type E={id:number;emp_code:string;first_name:string;last_name:string;company_name:string;template_name:string;evaluation_type:string;checkpoint_day:number|null;cycle_year:number|null;due_date:string;status:string;total_score:number|null};
const f=(s:string,n:HTMLElement)=>h('label',{class:'field'},h('span',null,s),n);
const status:Record<string,string>={draft:'ฉบับร่าง',pending_approval:'รออนุมัติ',rejected:'ส่งกลับแก้ไข',approved:'อนุมัติแล้ว',completed:'รับทราบแล้ว'};

export async function renderPerformanceEvaluation(main:HTMLElement):Promise<void>{
 mount(main,loading());
 try{
  const [list,templates,employees]=await Promise.all([get<E[]>('/api/performance-evaluations'),get<{templates:T[]}>('/api/performance-evaluations/templates'),lookup('employees')]);
  const reload=()=>void renderPerformanceEvaluation(main);
  const open=(id:number)=>void detail(id,reload);
  const add=()=>{
   const emp=h('select',null,h('option',{value:''},'เลือกพนักงาน'),employees.map(x=>h('option',{value:String(x.value)},x.label)));
   const tpl=h('select',null,templates.templates.map(x=>h('option',{value:String(x.id)},x.name)));
   const day=h('select',null),year=h('input',{type:'number',value:String(new Date().getFullYear())}),due=h('input',{type:'date',value:new Date().toISOString().slice(0,10)});
   const dayField=f('รอบทดลองงาน',day),yearField=f('ปีประเมิน',year);
   const sync=()=>{const t=templates.templates.find(x=>x.id===Number(tpl.value));mount(day,(t?.checkpointDays??[]).map(x=>h('option',{value:String(x)},String(x)+' วัน')));dayField.hidden=t?.evaluation_type!=='probation';yearField.hidden=t?.evaluation_type!=='annual';};
   tpl.addEventListener('change',sync);sync();
   const msg=h('p',{class:'form-msg'});
   const dlg=modal('สร้างรายการประเมิน',h('div',{class:'grid-form'},f('พนักงาน',emp),f('แบบประเมิน',tpl),dayField,yearField,f('วันครบกำหนด',due),msg),[
    h('button',{class:'btn',onclick:()=>dlg.close()},'ยกเลิก'),
    h('button',{class:'btn primary',onclick:async()=>{try{const t=templates.templates.find(x=>x.id===Number(tpl.value));if(!t||!emp.value||!due.value)throw Error('กรุณากรอกข้อมูลให้ครบ');const r=await post<{id:number}>('/api/performance-evaluations',{employeeId:Number(emp.value),templateId:t.id,dueDate:due.value,...(t.evaluation_type==='probation'?{checkpointDay:Number(day.value)}:{cycleYear:Number(year.value)})});dlg.close();toast('สร้างรายการประเมินแล้ว');reload();open(r.id);}catch(e){msg.textContent=String(e);}}},'สร้างรายการ')
   ]);
  };
  const cards=[['ทั้งหมด',list.length],['ฉบับร่าง',list.filter(x=>x.status==='draft').length],['รออนุมัติ',list.filter(x=>x.status==='pending_approval').length],['เสร็จสมบูรณ์',list.filter(x=>x.status==='completed').length]];
  mount(main,h('div',{class:'toolbar'},h('p',{class:'muted'},'ประเมินทดลองงาน 7 / 15 / 30 / 60 / 90 วัน และประเมินประจำปี'),h('div',{class:'spacer'}),can('performance_evaluation.create')?h('button',{class:'btn primary',onclick:add},'+ สร้างการประเมิน'):null),
   h('div',{class:'stats-grid'},cards.map(x=>h('div',{class:'card'},h('span',{class:'muted'},x[0]),h('strong',{class:'metric'},String(x[1]))))),
   h('div',{class:'table-wrap'},h('table',{class:'table'},h('thead',null,h('tr',null,['พนักงาน','บริษัท','รอบประเมิน','กำหนด','คะแนน','สถานะ',''].map(x=>h('th',null,x)))),h('tbody',null,list.map(x=>h('tr',null,h('td',null,x.emp_code+' · '+x.first_name+' '+x.last_name),h('td',null,x.company_name),h('td',null,x.evaluation_type==='probation'?x.template_name+' '+x.checkpoint_day+' วัน':x.template_name+' '+x.cycle_year),h('td',null,x.due_date),h('td',null,x.total_score===null?'-':Number(x.total_score).toFixed(1)+'%'),h('td',null,status[x.status]??x.status),h('td',null,h('button',{class:'btn small',onclick:()=>open(x.id)},'เปิด'))))))));
 }catch(e){mount(main,errorBox(e));}
}

async function detail(id:number,reload:()=>void):Promise<void>{
 try{
  const d=await get<any>('/api/performance-evaluations/'+id),e=d.evaluation,scale=JSON.parse(e.score_scale_json) as number[],old=new Map(d.scores.map((x:any)=>[x.criteria_id,x]));
  const rows=d.criteria.map((c:any)=>{const v=old.get(c.id);const sel=h('select',null,h('option',{value:''},'—'),scale.map(n=>h('option',{value:String(n),selected:v?.score===n},String(n))));return{id:c.id,sel,node:h('tr',null,h('td',null,c.category),h('td',null,c.criterion),h('td',null,sel))};});
  const a=d.attendance??{},keys=['sick_days','personal_days','absent_days','late_count','late_minutes','warning_count'];
  const stats=h('div',{class:'grid-form'},keys.map(k=>f(k,h('input',{type:'number',min:0,value:String(a[k]??0),'data-k':k}))));
  const attendance=h('input',{type:'number',min:0,max:100,value:String(e.attendance_score??0)});
  if(e.evaluation_type==='annual')stats.append(f('คะแนนสถิติการมาทำงาน 0–100',attendance));
  const comment=h('textarea',{rows:3,value:e.comment??''}),msg=h('p',{class:'form-msg'});
  const canvas=h('canvas',{width:700,height:140,style:'width:100%;height:140px;border:1px solid #ccc;background:white;touch-action:none'});
  const ctx=canvas.getContext('2d');let down=false,ink=false;if(ctx){ctx.lineWidth=2.5;ctx.lineCap='round';}
  const point=(ev:PointerEvent)=>{const r=canvas.getBoundingClientRect();return{x:(ev.clientX-r.left)*canvas.width/r.width,y:(ev.clientY-r.top)*canvas.height/r.height};};
  canvas.addEventListener('pointerdown',ev=>{down=true;canvas.setPointerCapture(ev.pointerId);const p=point(ev);ctx?.beginPath();ctx?.moveTo(p.x,p.y);});
  canvas.addEventListener('pointermove',ev=>{if(!down||!ctx)return;const p=point(ev);ctx.lineTo(p.x,p.y);ctx.stroke();ink=true;});
  canvas.addEventListener('pointerup',()=>down=false);canvas.addEventListener('pointercancel',()=>down=false);
  const sig=h('select',null,['evaluator','manager','hr','director','employee_ack'].map(x=>h('option',{value:x},x)));
  const actions:HTMLElement[]=[];
  if(['draft','rejected'].includes(e.status)&&can('performance_evaluation.update')){
   actions.push(h('button',{class:'btn primary',onclick:async()=>{try{const scores=rows.map(x=>({criteriaId:x.id,score:Number(x.sel.value)}));if(scores.some(x=>!x.score))throw Error('กรุณาให้คะแนนครบทุกหัวข้อ');const val=(k:string)=>Number((stats.querySelector('[data-k="'+k+'"]') as HTMLInputElement)?.value??0);await put('/api/performance-evaluations/'+id,{scores,attendanceScore:Number(attendance.value),attendance:{sickDays:val('sick_days'),personalDays:val('personal_days'),absentDays:val('absent_days'),lateCount:val('late_count'),lateMinutes:val('late_minutes'),warningCount:val('warning_count')},comment:comment.value});toast('บันทึกคะแนนแล้ว');dlg.close();reload();}catch(x){msg.textContent=String(x);}}},'บันทึกคะแนน'));
   actions.push(h('button',{class:'btn',onclick:async()=>{try{await post('/api/performance-evaluations/'+id+'/submit');toast('ส่งอนุมัติแล้ว');dlg.close();reload();}catch(x){msg.textContent=String(x);}}},'ส่งอนุมัติ'));
  }
  if(e.status==='pending_approval'&&can('performance_evaluation.approve'))actions.push(h('button',{class:'btn primary',onclick:async()=>{try{await post('/api/performance-evaluations/'+id+'/decision',{decision:'approved',comment:comment.value});toast('อนุมัติแล้ว');dlg.close();reload();}catch(x){msg.textContent=String(x);}}},'อนุมัติ'),h('button',{class:'btn',onclick:async()=>{try{await post('/api/performance-evaluations/'+id+'/decision',{decision:'rejected',comment:comment.value});toast('ส่งกลับแก้ไข');dlg.close();reload();}catch(x){msg.textContent=String(x);}}},'ส่งกลับแก้ไข'));
  actions.push(h('button',{class:'btn',onclick:async()=>{try{if(!ink)throw Error('กรุณาเซ็นชื่อ');await post('/api/performance-evaluations/'+id+'/signature',{signatureType:sig.value,dataUrl:canvas.toDataURL('image/png')});toast('บันทึกลายเซ็นแล้ว');dlg.close();reload();}catch(x){msg.textContent=String(x);}}},'บันทึกลายเซ็น'));
  const dlg=modal('แบบประเมิน #'+id,[h('p',{class:'muted'},e.emp_code+' · '+e.first_name+' '+e.last_name+' · '+e.company_name+' · '+e.due_date),h('table',{class:'table'},h('thead',null,h('tr',null,['หมวด','หัวข้อ','คะแนน'].map(x=>h('th',null,x)))),h('tbody',null,rows.map(x=>x.node))),h('h3',null,'สถิติการทำงาน'),stats,f('ความเห็น',comment),h('h3',null,'ขั้นตอนอนุมัติ'),h('ol',null,d.approvals.map((x:any)=>h('li',null,x.role_code+' · '+x.decision))),h('h3',null,'ลงลายมือชื่อ'),f('ประเภทลายเซ็น',sig),canvas,h('button',{class:'btn small',onclick:()=>{ctx?.clearRect(0,0,canvas.width,canvas.height);ink=false;}},'ล้างลายเซ็น'),msg],[...actions,h('button',{class:'btn',onclick:()=>dlg.close()},'ปิด')]);
 }catch(e){toast(String(e),'error');}
}

export async function renderSalaryPolicy(main:HTMLElement):Promise<void>{
 mount(main,loading());
 try{
  const d=await get<any>('/api/performance-evaluations/salary-policy'),companies=await lookup('companies').catch(()=>[]);
  const add=()=>{
   const name=h('input',{value:'หลักเกณฑ์ปรับค่าจ้าง'}),date=h('input',{type:'date',value:new Date().toISOString().slice(0,10)}),company=h('select',null,h('option',{value:''},'ทุกบริษัท'),companies.map(x=>h('option',{value:String(x.value)},x.label)));
   const rs=[{a:91,b:100,c:1000},{a:81,b:90,c:900},{a:60,b:80,c:800},{a:0,b:59,c:0}].map(x=>({a:h('input',{type:'number',value:String(x.a)}),b:h('input',{type:'number',value:String(x.b)}),c:h('input',{type:'number',value:String(x.c)})));
   const msg=h('p',{class:'form-msg'}),dlg=modal('เพิ่มหลักเกณฑ์ปรับค่าจ้าง',h('div',null,f('ชื่อ',name),f('วันที่เริ่มใช้',date),f('บริษัท',company),h('table',{class:'table'},h('thead',null,h('tr',null,['คะแนนต่ำสุด','คะแนนสูงสุด','จำนวนเงิน'].map(x=>h('th',null,x)))),h('tbody',null,rs.map(x=>h('tr',null,h('td',null,x.a),h('td',null,x.b),h('td',null,x.c)))),msg),[
    h('button',{class:'btn',onclick:()=>dlg.close()},'ยกเลิก'),
    h('button',{class:'btn primary',onclick:async()=>{try{await put('/api/performance-evaluations/salary-policy',{name:name.value,effectiveFrom:date.value,companyId:company.value?Number(company.value):null,ranges:rs.map(x=>({minScore:Number(x.a.value),maxScore:Number(x.b.value),amount:Number(x.c.value)}))});dlg.close();toast('บันทึกหลักเกณฑ์แล้ว');void renderSalaryPolicy(main);}catch(x){msg.textContent=String(x);}}},'บันทึก')
   ]);
  };
  mount(main,h('div',{class:'toolbar'},h('p',{class:'muted'},'กำหนดช่วงคะแนนและจำนวนเงินปรับเพิ่ม พร้อมวันที่เริ่มใช้'),h('div',{class:'spacer'}),h('button',{class:'btn primary',onclick:add},'+ เพิ่มหลักเกณฑ์')),
   ...d.policies.map((p:any)=>h('section',{class:'card'},h('h3',null,p.name),h('p',{class:'muted'},'เริ่มใช้ '+p.effective_from),h('table',{class:'table'},h('tbody',null,p.ranges.map((r:any)=>h('tr',null,h('td',null,r.min_score+'–'+r.max_score),h('td',null,Number(r.amount).toLocaleString('th-TH')+' บาท'))))))));
 }catch(e){mount(main,errorBox(e));}
}
