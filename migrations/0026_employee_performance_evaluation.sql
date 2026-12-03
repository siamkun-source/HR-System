-- Employee performance evaluation: probation checkpoints, annual review, approval, signatures and salary rules.
CREATE TABLE performance_eval_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  evaluation_type TEXT NOT NULL CHECK (evaluation_type IN ('probation','annual')),
  checkpoint_days_json TEXT NOT NULL DEFAULT '[]',
  employee_group TEXT NOT NULL DEFAULT 'all' CHECK (employee_group IN ('all','staff','manager')),
  min_pass_percent REAL NOT NULL DEFAULT 60,
  performance_weight REAL NOT NULL DEFAULT 1,
  attendance_weight REAL NOT NULL DEFAULT 0,
  score_scale_json TEXT NOT NULL DEFAULT '[5,4,2,1]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER
);
CREATE TABLE performance_eval_criteria (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id INTEGER NOT NULL REFERENCES performance_eval_templates(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  criterion TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE performance_evaluations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  company_id INTEGER NOT NULL REFERENCES companies(id),
  template_id INTEGER NOT NULL REFERENCES performance_eval_templates(id),
  evaluation_type TEXT NOT NULL CHECK (evaluation_type IN ('probation','annual')),
  checkpoint_day INTEGER,
  cycle_year INTEGER,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','rejected','approved','completed')),
  current_step INTEGER NOT NULL DEFAULT 0,
  evaluator_user_id INTEGER NOT NULL REFERENCES users(id),
  performance_percent REAL,
  attendance_score REAL,
  total_score REAL,
  result TEXT,
  recommendation TEXT,
  comment TEXT,
  salary_adjustment REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER,
  updated_by INTEGER
);
CREATE UNIQUE INDEX idx_performance_eval_probation_unique
  ON performance_evaluations(employee_id, checkpoint_day) WHERE evaluation_type='probation';
CREATE UNIQUE INDEX idx_performance_eval_annual_unique
  ON performance_evaluations(employee_id, cycle_year) WHERE evaluation_type='annual';
CREATE INDEX idx_performance_evaluations_company_status ON performance_evaluations(company_id,status,due_date);
CREATE TABLE performance_eval_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id INTEGER NOT NULL REFERENCES performance_evaluations(id) ON DELETE CASCADE,
  criteria_id INTEGER NOT NULL REFERENCES performance_eval_criteria(id),
  score REAL NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment TEXT,
  UNIQUE(evaluation_id,criteria_id)
);
CREATE TABLE performance_eval_attendance (
  evaluation_id INTEGER PRIMARY KEY REFERENCES performance_evaluations(id) ON DELETE CASCADE,
  sick_days REAL NOT NULL DEFAULT 0,
  personal_days REAL NOT NULL DEFAULT 0,
  absent_days REAL NOT NULL DEFAULT 0,
  late_count INTEGER NOT NULL DEFAULT 0,
  late_minutes INTEGER NOT NULL DEFAULT 0,
  warning_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE performance_eval_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id INTEGER NOT NULL REFERENCES performance_evaluations(id) ON DELETE CASCADE,
  step INTEGER NOT NULL,
  role_code TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','approved','rejected')),
  actor_user_id INTEGER REFERENCES users(id),
  comment TEXT,
  decided_at TEXT,
  UNIQUE(evaluation_id,step)
);
CREATE TABLE performance_eval_signatures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id INTEGER NOT NULL REFERENCES performance_evaluations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  signature_type TEXT NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  signed_at TEXT NOT NULL DEFAULT (datetime('now')),
  ip TEXT,
  user_agent TEXT,
  UNIQUE(evaluation_id,signature_type)
);
CREATE TABLE salary_adjustment_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER REFERENCES companies(id),
  name TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id)
);
CREATE TABLE salary_adjustment_ranges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id INTEGER NOT NULL REFERENCES salary_adjustment_policies(id) ON DELETE CASCADE,
  min_score REAL NOT NULL,
  max_score REAL NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  CHECK(min_score >= 0 AND max_score <= 100 AND min_score <= max_score AND amount >= 0)
);

-- Initial templates use the requirements summary; HR can edit the template criteria before operational use.
INSERT INTO performance_eval_templates(code,name,evaluation_type,checkpoint_days_json,employee_group,min_pass_percent,performance_weight,attendance_weight,score_scale_json)
VALUES
('PROBATION_7_15','ทดลองงาน 7 / 15 วัน','probation','[7,15]','all',60,1,0,'[4,3,2,1]'),
('PROBATION_30_60_90','ทดลองงาน 30 / 60 / 90 วัน','probation','[30,60,90]','all',60,1,0,'[5,4,2,1]'),
('ANNUAL_STAFF','ประเมินประจำปี - พนักงาน / เจ้าหน้าที่','annual','[]','staff',70,0.6,0.4,'[5,4,3,2,1]'),
('ANNUAL_MANAGER','ประเมินประจำปี - หัวหน้าแผนก / ผู้จัดการขึ้นไป','annual','[]','manager',80,0.6,0.4,'[5,4,3,2,1]');

INSERT INTO performance_eval_criteria(template_id,category,criterion,sort_order)
SELECT id,'ความรู้ความสามารถ','เข้าใจหน้าที่',1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'ความรู้ความสามารถ','มีความรู้และทักษะ',2,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'ความรู้ความสามารถ','แก้ปัญหา',3,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'วินัยและความรับผิดชอบ','ตรงต่อเวลา',4,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'วินัยและความรับผิดชอบ','รับผิดชอบ',5,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'วินัยและความรับผิดชอบ','ตั้งใจทำงาน',6,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'การทำงานร่วมกับทีม','สื่อสาร',7,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'การทำงานร่วมกับทีม','รับฟังคำแนะนำ',8,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'การทำงานร่วมกับทีม','ประสานงาน',9,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'ทัศนคติเชิงบวก','กระตือรือร้น',10,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'ทัศนคติเชิงบวก','สร้างสรรค์',11,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';
INSERT INTO performance_eval_criteria SELECT NULL,id,'ทัศนคติเชิงบวก','ปฏิบัติตามนโยบาย',12,1 FROM performance_eval_templates WHERE code='PROBATION_7_15';

WITH criteria(criterion,category,sort_order) AS (VALUES
  ('ความสามารถในการเรียนรู้งานและเข้าใจหน้าที่','ความรู้ความสามารถ',1),
  ('การเชื่อฟังคำสั่งหัวหน้างาน','วินัยและความรับผิดชอบ',2),
  ('ความรับผิดชอบ','วินัยและความรับผิดชอบ',3),
  ('สถิติการมาทำงาน','วินัยและความรับผิดชอบ',4),
  ('ความคิดริเริ่มสร้างสรรค์','ทัศนคติเชิงบวก',5),
  ('ไหวพริบในการแก้ปัญหา','ความรู้ความสามารถ',6),
  ('การสื่อสาร','การทำงานร่วมกับทีม',7),
  ('การทำงานเป็นทีม','การทำงานร่วมกับทีม',8),
  ('มนุษยสัมพันธ์','การทำงานร่วมกับทีม',9),
  ('ความซื่อสัตย์และความน่าเชื่อถือ','วินัยและความรับผิดชอบ',10),
  ('การปฏิบัติตามกฎระเบียบ','วินัยและความรับผิดชอบ',11),
  ('การเข้าร่วมกิจกรรมและนโยบายบริษัท','ทัศนคติเชิงบวก',12),
  ('ความเอาใจใส่และความพยายามในการทำงาน','ทัศนคติเชิงบวก',13),
  ('ทักษะการบริหารและสอนงาน','ภาวะผู้นำ',14),
  ('การจัดลำดับความสำคัญและวางแผนงาน','การวางแผน',15)
)
INSERT INTO performance_eval_criteria(template_id,category,criterion,sort_order)
SELECT t.id,c.category,c.criterion,c.sort_order FROM performance_eval_templates t CROSS JOIN criteria c
WHERE t.code IN ('PROBATION_30_60_90','ANNUAL_STAFF','ANNUAL_MANAGER')
AND (t.code <> 'ANNUAL_STAFF' OR c.sort_order <= 12);

INSERT INTO salary_adjustment_policies(company_id,name,effective_from,active)
VALUES(NULL,'หลักเกณฑ์ปรับค่าจ้างเริ่มต้น','2026-12-02',1);
INSERT INTO salary_adjustment_ranges(policy_id,min_score,max_score,amount,sort_order)
SELECT id,91,100,1000,1 FROM salary_adjustment_policies WHERE name='หลักเกณฑ์ปรับค่าจ้างเริ่มต้น';
INSERT INTO salary_adjustment_ranges(policy_id,min_score,max_score,amount,sort_order)
SELECT id,81,90,900,2 FROM salary_adjustment_policies WHERE name='หลักเกณฑ์ปรับค่าจ้างเริ่มต้น';
INSERT INTO salary_adjustment_ranges(policy_id,min_score,max_score,amount,sort_order)
SELECT id,60,80,800,3 FROM salary_adjustment_policies WHERE name='หลักเกณฑ์ปรับค่าจ้างเริ่มต้น';
INSERT INTO salary_adjustment_ranges(policy_id,min_score,max_score,amount,sort_order)
SELECT id,0,59,0,4 FROM salary_adjustment_policies WHERE name='หลักเกณฑ์ปรับค่าจ้างเริ่มต้น';

INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.view' FROM roles WHERE code IN ('super_admin','hr_admin','hr_manager','hr_leader','hr_staff','employee');
INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.create' FROM roles WHERE code IN ('super_admin','hr_admin','hr_manager','hr_leader','hr_staff');
INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.update' FROM roles WHERE code IN ('super_admin','hr_admin','hr_manager','hr_leader','hr_staff');
INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.approve' FROM roles WHERE code IN ('super_admin','hr_admin','hr_manager','hr_leader');

-- Give existing logged-in direct supervisors a dedicated evaluation role without granting broad HR access to all employees.
INSERT OR IGNORE INTO roles(code,name,description,privileged,system)
VALUES('performance_manager','ผู้บังคับบัญชาประเมินผล','ประเมินและติดตามผลเฉพาะพนักงานในสายบังคับบัญชา',0,1);
INSERT OR IGNORE INTO user_roles(user_id,role_id)
SELECT DISTINCT manager.user_id, role.id
FROM employees report
JOIN employees manager ON manager.id=report.manager_id
JOIN users u ON u.id=manager.user_id AND u.active=1
JOIN roles role ON role.code='performance_manager'
WHERE manager.user_id IS NOT NULL;
INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.view' FROM roles WHERE code='performance_manager';
INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.create' FROM roles WHERE code='performance_manager';
INSERT OR IGNORE INTO role_permissions(role_id,permission)
SELECT id,'performance_evaluation.update' FROM roles WHERE code='performance_manager';
