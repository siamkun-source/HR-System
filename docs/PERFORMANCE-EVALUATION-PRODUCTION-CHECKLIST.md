# Performance Evaluation — Production Checklist

ใช้คู่กับ [PERFORMANCE-EVALUATION.md](PERFORMANCE-EVALUATION.md) (กติกาของระบบ) และ
[PERFORMANCE-EVALUATION-OPERATIONS.md](PERFORMANCE-EVALUATION-OPERATIONS.md) (วิธีใช้งานของ HR)

Production: https://hr-systems.siamhrbp.com · Worker `hr-system` · D1 `hr-system-db` · migration `0026_employee_performance_evaluation.sql`

คำสั่ง `wrangler` ในเอกสารนี้เป็นคำสั่งอ่านอย่างเดียว ยกเว้นที่ระบุไว้ ห้ามพิมพ์ชื่อหรือข้อมูลส่วนบุคคลของพนักงานลง Log หรือ Ticket

## 1. Production verification (หลัง deploy ทุกครั้ง)

- [ ] ไม่มี migration ค้าง: `npx wrangler d1 migrations list hr-system-db --remote` ต้องได้ `No migrations to apply`
- [ ] Worker version ตรงกับรอบ release: `npx wrangler deployments list` (รายการล่าสุด 100%)
- [ ] `curl -s https://hr-systems.siamhrbp.com/api/health` ได้ `"ok":true` และ `"tables":116` (0026 เพิ่ม 9 ตาราง)
- [ ] เมื่อไม่ได้ล็อกอิน `/` และ `/login` ตอบ 200 ส่วน `/api/performance-evaluations`, `/api/performance-evaluations/templates`, `/api/employees` ตอบ 401
- [ ] ไฟล์ `/assets/app.js` ที่ production เสิร์ฟ ตรงกับไฟล์ที่ build จาก commit ที่ deploy
- [ ] เปิด `npx wrangler tail hr-system --format json` แบบมีเวลาจำกัด ระหว่างเรียกหน้าเว็บ ต้องไม่มี outcome `exception` / `exceededCpu`
- [ ] ข้อมูลเดิมไม่เปลี่ยน: จำนวน employees, payslips, payroll_periods, users และ user_roles ก่อนและหลังต้องเท่ากัน

## 2. Cron verification

Cron ที่ตั้งไว้: `5 17 * * *` (00:05 เวลาไทย) และ `5 1 * * *` (08:05 เวลาไทย) ตรวจได้จากผลของ `wrangler deploy`
(บรรทัด `schedule:`)

1. ดูผลการรันจาก audit log (บันทึกเฉพาะรอบที่สร้าง ยกเลิก หรือข้ามรายการ)

   ```sh
   npx wrangler d1 execute hr-system-db --remote --command "SELECT at, details FROM audit_logs WHERE action = 'performance_evaluation.schedule' ORDER BY id DESC LIMIT 5"
   ```

2. ดูจำนวนรายการแยกตามบริษัท checkpoint และสถานะ (ไม่มีชื่อพนักงาน)

   ```sh
   npx wrangler d1 execute hr-system-db --remote --command "SELECT company_id, checkpoint_day, status, COUNT(*) n, MIN(due_date) first_due, MAX(due_date) last_due FROM performance_evaluations WHERE evaluation_type = 'probation' GROUP BY 1, 2, 3 ORDER BY 1, 2"
   ```

3. ต้องไม่มีรายการซ้ำ (ผลต้องว่าง)

   ```sh
   npx wrangler d1 execute hr-system-db --remote --command "SELECT employee_id, checkpoint_day, COUNT(*) n FROM performance_evaluations WHERE evaluation_type = 'probation' AND status <> 'cancelled' GROUP BY 1, 2 HAVING n > 1"
   ```

4. บริษัทของรายการต้องตรงกับบริษัทของพนักงาน และต้องสร้างเฉพาะพนักงานที่อยู่ในสถานะ `probation` (ผลต้องว่างทั้งสองคำสั่ง)

   ```sh
   npx wrangler d1 execute hr-system-db --remote --command "SELECT v.id FROM performance_evaluations v JOIN employees e ON e.id = v.employee_id WHERE v.company_id <> e.company_id"
   npx wrangler d1 execute hr-system-db --remote --command "SELECT v.id FROM performance_evaluations v JOIN employees e ON e.id = v.employee_id WHERE v.evaluation_type = 'probation' AND v.status = 'draft' AND v.round = 0 AND e.status <> 'probation' AND v.due_date > date('now', '+7 hours')"
   ```

5. Due date ต้องเป็น `hire_date + (checkpoint − 1)` วัน (ผลต้องว่าง)

   ```sh
   npx wrangler d1 execute hr-system-db --remote --command "SELECT v.id FROM performance_evaluations v JOIN employees e ON e.id = v.employee_id WHERE v.evaluation_type = 'probation' AND v.due_date <> date(e.hire_date, '+' || (v.checkpoint_day - 1) || ' days')"
   ```

6. ถ้าต้องการดู log ของ cron แบบสด ให้รัน `npx wrangler tail hr-system --format json` ไว้ในช่วงเวลาที่ cron ทำงาน
   (event ของ cron มี `"cron":"5 17 * * *"`) Logs ย้อนหลังดูได้ใน Cloudflare dashboard → Workers & Pages → hr-system →
   Logs (เปิด observability ไว้แล้ว)

## 3. HR user acceptance test

ทดสอบด้วยบัญชีจริงของแต่ละบทบาท โดยแต่ละคนล็อกอินด้วยบัญชีของตนเอง ห้ามใช้บัญชีของผู้อื่น ใช้แบบประเมินที่มีอยู่จริง
หรือสร้างแบบประเมินประจำปีของพนักงานที่ HR กำหนดไว้สำหรับทดสอบ แล้วกด "ยกเลิกแบบประเมิน" พร้อมเหตุผลเมื่อทดสอบเสร็จ
ห้ามทดสอบบนข้อมูลเงินเดือนหรือ Payroll

| # | ผู้ทดสอบ | ขั้นตอน | ผลที่ต้องได้ |
|---|---|---|---|
| 1 | HR Staff | เปิด เมนู ประเมินผลพนักงาน (`/performance/evaluations`) | เห็นรายการ checkpoint ของพนักงานทดลองงาน ไม่มีหน้าว่าง ไม่มีข้อความ error |
| 2 | HR Staff | เปิดรายการที่ครบกำหนด กรอกคะแนนครบ กด "บันทึกคะแนน" | บันทึกสำเร็จ คะแนนรวมและผลแสดงในหน้า |
| 3 | HR Staff | ไม่กรอกคะแนนครบแล้วกด "บันทึกและส่งอนุมัติ" | ระบบแจ้ง error ภาษาไทยชัดเจน และไม่ส่ง |
| 4 | ผู้บังคับบัญชา | เปิดหน้าเดียวกัน | เห็นเฉพาะแบบประเมินของลูกน้องตนเอง |
| 5 | ผู้บังคับบัญชา | ส่งอนุมัติ | สถานะเป็น "รออนุมัติ" ขั้นตอนถัดไปคือผู้จัดการฝ่าย/แผนก |
| 6 | ผู้จัดการฝ่าย | แท็บ "รอฉันอนุมัติ" → "ส่งกลับแก้ไข" โดยไม่ใส่ความเห็น | ระบบไม่ยอม ต้องระบุเหตุผล |
| 7 | ผู้จัดการฝ่าย | "ส่งกลับแก้ไข" พร้อมเหตุผล | สถานะเป็น "ส่งกลับแก้ไข" ผู้ประเมินแก้ไขและส่งใหม่ได้ ประวัติแสดงเป็น "การส่งครั้งที่ 1" |
| 8 | ผู้จัดการฝ่าย → HR Manager → MD | อนุมัติตามลำดับ | แต่ละคนอนุมัติได้เฉพาะขั้นของตนเอง และอนุมัติข้ามลำดับไม่ได้ |
| 9 | พนักงาน | เปิดหน้าหลังจากอนุมัติครบแล้ว | เห็นผลของตนเองแบบอ่านอย่างเดียว ลงนามรับทราบได้หนึ่งครั้ง ไม่เห็นข้อเสนอปรับค่าจ้าง |
| 10 | พนักงานบริษัทอื่น / HR ที่ไม่มีสิทธิ์ทุกบริษัท | เปิดลิงก์ `?id=` ของแบบประเมินบริษัทอื่น | ไม่พบแบบประเมิน |
| 11 | ทุกคน | เปิดหน้าบนมือถือ | ตารางเลื่อนได้ ปุ่มกดได้ ภาษาไทยไม่ตัดหรือเพี้ยน |
| 12 | ทุกคน | ใช้หน้า HRM เดิม (พนักงาน การลา Payroll) | ทำงานเหมือนเดิม |
| 13 | HR / ผู้อนุมัติ / พนักงาน | เปิดแบบประเมินที่อนุมัติครบ → **บันทึก PDF** → บันทึกเป็น PDF | ได้ไฟล์ A4 ภาษาไทยอ่านได้ชัด (สระ วรรณยุกต์ไม่ซ้อน) ชื่อไฟล์ `Performance-Evaluation-…` มีคะแนนและประวัติการอนุมัติตรงกับหน้าจอ ไม่มีเงินเดือน; แบบประเมินที่ยังไม่อนุมัติครบไม่มีปุ่มนี้ |

## 4. MD role setup (Super Admin)

ห้ามเดาบัญชี MD จากชื่อหรืออีเมล ผู้บริหารต้องยืนยันก่อนว่าบัญชีใดเป็นของ MD

1. ล็อกอินด้วยบัญชี Super Admin **อีกบัญชีหนึ่ง** ที่ไม่ใช่บัญชีของ MD เพราะระบบไม่ยอมให้ผู้ใช้เปลี่ยนบทบาทของตัวเอง
2. ไปที่ เมนู ผู้ใช้ระบบ (`/admin/users`) → แก้ไขบัญชีของ MD → ในช่องบทบาท **เพิ่ม** "Managing Director (MD)"
   โดยคงบทบาทเดิมไว้ทั้งหมด → บันทึก
3. ขอบเขตบริษัทของ MD:
   - MD อนุมัติได้เฉพาะบริษัทที่อยู่ในขอบเขตของบัญชี ถ้าบัญชีผูกกับประวัติพนักงานไว้ ขอบเขตคือบริษัทของพนักงานคนนั้น
   - ถ้า MD อนุมัติให้ทุกบริษัท (production มีพนักงานอยู่ใน 3 บริษัท) บัญชีต้องมีสิทธิ์ `employees.all` จากบทบาทใดบทบาทหนึ่ง
   - วิธีที่แนะนำคือไปที่ บทบาท & สิทธิ์ (`/admin/roles`) แก้บทบาท Managing Director (MD) แล้วเพิ่มสิทธิ์ `employees.all`
     สิทธิ์นี้ขยายขอบเขตเป็นทุกบริษัทในทุกเมนูที่ใช้กติกาเดียวกัน เช่น MD จะเปิดรูปพนักงานของทุกบริษัทได้
     แต่หน้าข้อมูลพนักงานยังต้องใช้ `employees.view` แยกต่างหาก
   - **ต้องได้รับอนุมัติจากผู้บริหารก่อน** เพราะเป็นการขยายขอบเขตข้อมูล
   - ถ้าแต่ละบริษัทมี MD ของตนเอง ไม่ต้องเพิ่ม `employees.all` ให้ผูกบัญชีของ MD แต่ละคนกับประวัติพนักงานในบริษัทนั้น
4. MD ต้องออกจากระบบแล้วล็อกอินใหม่ เพราะการเปลี่ยนบทบาทจะยกเลิก session เดิมของบัญชีนั้น
5. ตรวจผล (อ่านอย่างเดียว ไม่มีข้อมูลส่วนบุคคล):

   ```sh
   npx wrangler d1 execute hr-system-db --remote --command "SELECT COUNT(*) md_holders FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id WHERE r.code = 'managing_director' AND u.active = 1"
   ```

6. MD เปิดแท็บ "รอฉันอนุมัติ" แล้วต้องเห็นแบบประเมินประจำปีหรือ 90 วันที่รอขั้น MD

ถ้าผู้ที่ทำหน้าที่ HR Manager เป็นคนเดียวกับ MD คนนั้นจะอนุมัติได้เพียงขั้นเดียวต่อรอบ ต้องมีอีกคนหนึ่งอนุมัติอีกขั้น

## 5. Salary policy setup (Super Admin)

Production ยังไม่มีหลักเกณฑ์ จนกว่าจะกำหนด แบบประเมินประจำปีที่อนุมัติครบจะไม่มีข้อเสนอปรับค่าจ้าง ระบบแจ้งเรื่องนี้ในหน้า
รายละเอียดให้ HR, MD และ Super Admin เห็น การอนุมัติไม่ถูกบล็อก

ค่าที่ใช้ต้องมาจากการตัดสินใจของผู้บริหาร ระบบไม่มีค่าเริ่มต้นและไม่เดาให้

**ข้อจำกัดที่ต้องรู้ก่อน:** ใน sheet "การคำนวน" อัตราปรับของแต่ละเกรดขึ้นกับเกรดที่เกิดขึ้นจริงในแต่ละกลุ่มการประเมินของปีนั้น
- เกรดสูงสุดที่มีในกลุ่มได้อัตราของบริษัท (อ้างอิง 5%)
- เกรดถัดลงมาได้อัตราก่อนหน้าลบ Step โดย Step = อัตราของบริษัท ÷ จำนวนระดับเกรดที่มีในกลุ่ม
- ตัวอย่างใน sheet: กลุ่มที่มี 5 ระดับ (A+ ถึง C+) ได้ 5 / 4 / 3 / 2 / 1% ส่วนกลุ่มที่มี 2 ระดับ (B, C+) ได้ 5 / 2.5%

ระบบเก็บได้เพียงตารางเดียวต่อบริษัท และบันทึกข้อเสนอตอน MD อนุมัติ จึงให้ทำตามลำดับนี้:
1. รอให้แบบประเมินประจำปีของรอบนั้นมาถึงขั้น MD ครบทุกคน (คะแนนนิ่งแล้ว)
2. HR ดูว่าแต่ละกลุ่มมีเกรดใดบ้าง แล้วคำนวณอัตราตามสูตรข้างต้น ให้ผู้บริหารอนุมัติ
3. Super Admin บันทึกหลักเกณฑ์ตามขั้นตอนด้านล่าง
4. MD จึงกดอนุมัติ

ถ้าสองกลุ่มได้อัตราไม่เท่ากันสำหรับเกรดเดียวกัน ระบบให้ข้อเสนอที่ตรงกับไฟล์ได้เพียงกลุ่มเดียว อีกกลุ่มต้องให้ HR ปรับเองในขั้นตอน
ปรับเงินเดือนจริง ต้องให้ HR และผู้บริหารยืนยันนิยามของกลุ่มก่อน จึงจะพัฒนาการคำนวณแยกกลุ่มได้

ขั้นตอนบันทึก:

1. ใช้อัตราที่ผู้บริหารอนุมัติจากข้อ 2 ข้างต้น และใช้เกณฑ์เกรดตาม sheet Bonus2026 คอลัมน์ AE (ระบบใช้สูตรเดียวกัน):

   | คะแนนเริ่มต้น | เกรด |
   |---|---|
   | 0 | D |
   | 65 | C- |
   | 70 | C |
   | 75 | C+ |
   | 80 | B |
   | 85 | B+ |
   | 90 | A |
   | 95 | A+ |

2. ไปที่ เมนู หลักเกณฑ์ปรับค่าจ้าง (`/admin/salary-policy`) → "+ เพิ่มหลักเกณฑ์"
3. กรอกชื่อ วันที่เริ่มใช้ (ต้องไม่เกินวันครบกำหนดของรอบประเมิน เช่น 31 ธ.ค. ของปีที่ประเมิน) และบริษัท ("ทุกบริษัท"
   หรือเลือกบริษัทที่ใช้อัตราต่างออกไป ระบบใช้หลักเกณฑ์เฉพาะบริษัทก่อน)
4. "+ เพิ่มช่วง" ให้ครบ 8 ช่วงตามตาราง แต่ละช่วงใส่ประเภท (% ของเงินเดือน หรือ จำนวนเงิน) และอัตราที่ผู้บริหารอนุมัติ
   เกรดที่ไม่ได้ปรับให้ใส่ 0
5. บันทึก ระบบจะไม่รับข้อมูลถ้าช่วงแรกไม่เริ่มที่ 0 ถ้ามีคะแนนเริ่มต้นซ้ำ ถ้าอัตราอยู่นอก 0–100% หรือถ้ามีหลักเกณฑ์ของ
   บริษัทและวันที่เดียวกันอยู่แล้ว
6. ถ้าต้องการแก้ ให้กด "ปิดใช้งาน" แล้วเพิ่มใหม่ ประวัติเดิมยังเก็บไว้ แบบประเมินที่อนุมัติไปแล้วจะไม่ถูกคำนวณใหม่

หลักเกณฑ์นี้ใช้สร้าง **ข้อเสนอแนะ** เท่านั้น ไม่เปลี่ยนเงินเดือน ประวัติพนักงาน Payroll หรือ Payslip การปรับเงินเดือนจริงต้อง
ทำผ่านหน้าประวัติเงินเดือนหรือรายการเงินได้ตามขั้นตอนอนุมัติเดิม

## 6. GitHub Actions deploy setup (เจ้าของ repository)

ตอนนี้ repository `siamkun-source/HR-System` ยังไม่มี secret เลย (ตรวจด้วยบัญชีที่มีสิทธิ์ admin แล้วได้ 0 รายการ) workflow
`Deploy Production` จึงหยุดที่ขั้น "Guard - Cloudflare credentials configured"

1. Cloudflare dashboard → My Profile → API Tokens → Create Token → template "Edit Cloudflare Workers" จำกัดสิทธิ์ไว้ที่
   account ของ Worker `hr-system` เพิ่มสิทธิ์ Account → D1 → Edit และตั้งวันหมดอายุ
2. GitHub → repository → Settings → Secrets and variables → Actions → New repository secret
   - `CLOUDFLARE_API_TOKEN` = token จากข้อ 1
   - `CLOUDFLARE_ACCOUNT_ID` = Account ID ของ account ที่มี Worker `hr-system` (ดูได้ที่หน้า Workers & Pages)
3. แนะนำให้ตั้งค่า Settings → Environments → `production` → Required reviewers เพื่อให้มีคนกดอนุมัติก่อน deploy
4. ห้ามส่ง token ทางแชต อีเมล หรือ ticket ให้ใส่ในหน้า GitHub โดยตรงเท่านั้น
5. ทดสอบ: Actions → Deploy Production → Run workflow (branch `main`, ติ๊ก confirm) ถ้าไม่มี migration ใหม่ ขั้น migration
   จะแสดง `No migrations to apply` แล้ว deploy โค้ดเดิมของ `main` ซ้ำ

## 7. Rollback

ต้องทำทั้ง Worker และฐานข้อมูลไปพร้อมกัน เพราะโค้ดใหม่ต้องใช้ตารางของ 0026

1. Worker: `npx wrangler rollback <version ก่อนหน้า>` (ดู version ได้จาก `npx wrangler deployments list` รอบก่อน 0026 คือ
   `eff30599`)
2. ฐานข้อมูล ให้เลือกวิธีเดียว:
   - D1 Time Travel ไปยัง bookmark ที่บันทึกไว้ก่อน migrate: `npx wrangler d1 time-travel restore hr-system-db --bookmark <bookmark>`
     วิธีนี้จะย้อนข้อมูล **ทุกตาราง** รวมถึงสิ่งที่ผู้ใช้บันทึกหลัง migrate ใช้เมื่อข้อมูลเสียหายเท่านั้น
   - สคริปต์ `scripts/rollback/0026_employee_performance_evaluation.down.sql` ลบเฉพาะตาราง สิทธิ์ และบทบาทของ 0026
     ต้อง export ตาราง `performance_*` และ `salary_adjustment_*` เก็บไว้ก่อน (ดูคำสั่งในหัวไฟล์)
3. ตรวจซ้ำตามข้อ 1 (health ต้องได้ 107 ตารางหลังรันสคริปต์ down)
