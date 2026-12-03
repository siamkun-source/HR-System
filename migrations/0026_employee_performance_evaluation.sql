-- 0026 Employee performance evaluation: probation checkpoints (7/15/30/60/90 days) and the 2569 annual review,
-- a four-step approval chain with history per submission round, signatures, and Super Admin salary-adjustment policies.
-- Additive only: new tables, new permissions, one new role (managing_director) assigned to nobody.
-- Rollback: scripts/rollback/0026_employee_performance_evaluation.down.sql (drops only the objects created here).
-- Rules and sources: src/shared/performance.ts and docs/PERFORMANCE-EVALUATION.md.

CREATE TABLE performance_eval_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  evaluation_type TEXT NOT NULL CHECK (evaluation_type IN ('probation', 'annual')),
  checkpoint_days_json TEXT NOT NULL DEFAULT '[]',
  employee_group TEXT NOT NULL DEFAULT 'all' CHECK (employee_group IN ('all', 'staff', 'head', 'management')),
  score_scale_json TEXT NOT NULL,
  pass_percent REAL NOT NULL CHECK (pass_percent BETWEEN 0 AND 100),
  excellent_percent REAL CHECK (excellent_percent IS NULL OR excellent_percent BETWEEN 0 AND 100),
  weights_json TEXT,
  source TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((evaluation_type = 'annual') = (weights_json IS NOT NULL))
);

CREATE TABLE performance_eval_criteria (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id INTEGER NOT NULL REFERENCES performance_eval_templates(id),
  category TEXT NOT NULL,
  criterion TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  UNIQUE (template_id, sort_order)
);

CREATE TABLE performance_evaluations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  company_id INTEGER NOT NULL REFERENCES companies(id),
  template_id INTEGER NOT NULL REFERENCES performance_eval_templates(id),
  evaluation_type TEXT NOT NULL CHECK (evaluation_type IN ('probation', 'annual')),
  checkpoint_day INTEGER CHECK (checkpoint_day IS NULL OR checkpoint_day IN (7, 15, 30, 60, 90)),
  cycle_year INTEGER CHECK (cycle_year IS NULL OR cycle_year BETWEEN 2000 AND 2700),
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'rejected', 'approved', 'completed', 'cancelled')),
  round INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  evaluator_user_id INTEGER NOT NULL REFERENCES users(id),
  submitted_by INTEGER REFERENCES users(id),
  submitted_at TEXT,
  kpi_json TEXT,
  performance_percent REAL CHECK (performance_percent IS NULL OR performance_percent BETWEEN 0 AND 100),
  total_score REAL CHECK (total_score IS NULL OR total_score BETWEEN 0 AND 100),
  breakdown_json TEXT,
  grade TEXT,
  result TEXT,
  probation_decision TEXT CHECK (probation_decision IS NULL OR probation_decision IN ('pass', 'extend', 'fail')),
  probation_extend_days INTEGER CHECK (probation_extend_days IS NULL OR probation_extend_days BETWEEN 1 AND 120),
  strengths TEXT,
  improvements TEXT,
  recommendation TEXT,
  comment TEXT,
  employee_comment TEXT,
  salary_policy_id INTEGER REFERENCES salary_adjustment_policies(id),
  salary_adjustment_type TEXT CHECK (salary_adjustment_type IS NULL OR salary_adjustment_type IN ('percent', 'amount')),
  salary_adjustment_value REAL CHECK (salary_adjustment_value IS NULL OR salary_adjustment_value >= 0),
  cancel_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id),
  CHECK ((evaluation_type = 'probation' AND checkpoint_day IS NOT NULL AND cycle_year IS NULL)
      OR (evaluation_type = 'annual' AND checkpoint_day IS NULL AND cycle_year IS NOT NULL))
);
-- one evaluation per probation checkpoint and per annual cycle; a cancelled one does not block a new one
CREATE UNIQUE INDEX idx_performance_eval_probation_unique
  ON performance_evaluations(employee_id, checkpoint_day) WHERE evaluation_type = 'probation' AND status <> 'cancelled';
CREATE UNIQUE INDEX idx_performance_eval_annual_unique
  ON performance_evaluations(employee_id, cycle_year) WHERE evaluation_type = 'annual' AND status <> 'cancelled';
CREATE INDEX idx_performance_evaluations_company_status ON performance_evaluations(company_id, status, due_date);
CREATE INDEX idx_performance_evaluations_employee ON performance_evaluations(employee_id);
CREATE INDEX idx_performance_evaluations_evaluator ON performance_evaluations(evaluator_user_id);

CREATE TABLE performance_eval_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id INTEGER NOT NULL REFERENCES performance_evaluations(id),
  criteria_id INTEGER NOT NULL REFERENCES performance_eval_criteria(id),
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment TEXT,
  UNIQUE (evaluation_id, criteria_id)
);

CREATE TABLE performance_eval_attendance (
  evaluation_id INTEGER PRIMARY KEY REFERENCES performance_evaluations(id),
  sick_days REAL NOT NULL DEFAULT 0 CHECK (sick_days >= 0),
  personal_days REAL NOT NULL DEFAULT 0 CHECK (personal_days >= 0),
  absent_days REAL NOT NULL DEFAULT 0 CHECK (absent_days >= 0),
  late_count INTEGER NOT NULL DEFAULT 0 CHECK (late_count >= 0),
  late_minutes INTEGER NOT NULL DEFAULT 0 CHECK (late_minutes >= 0),
  warning_count INTEGER NOT NULL DEFAULT 0 CHECK (warning_count >= 0),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- one row per step per submission round; earlier rounds stay as history
CREATE TABLE performance_eval_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id INTEGER NOT NULL REFERENCES performance_evaluations(id),
  round INTEGER NOT NULL CHECK (round >= 1),
  step INTEGER NOT NULL CHECK (step >= 1),
  step_code TEXT NOT NULL CHECK (step_code IN ('supervisor', 'department_manager', 'hr', 'md')),
  approver_user_id INTEGER REFERENCES users(id),
  role_code TEXT,
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'rejected', 'skipped')),
  actor_user_id INTEGER REFERENCES users(id),
  comment TEXT,
  decided_at TEXT,
  UNIQUE (evaluation_id, round, step),
  CHECK ((approver_user_id IS NULL) <> (role_code IS NULL) OR decision = 'skipped')
);
CREATE INDEX idx_performance_eval_approvals_approver ON performance_eval_approvals(approver_user_id, decision);

CREATE TABLE performance_eval_signatures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id INTEGER NOT NULL REFERENCES performance_evaluations(id),
  round INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  signature_type TEXT NOT NULL CHECK (signature_type IN ('evaluator', 'supervisor', 'department_manager', 'hr', 'md', 'employee_ack')),
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  signed_at TEXT NOT NULL DEFAULT (datetime('now')),
  ip TEXT,
  user_agent TEXT,
  UNIQUE (evaluation_id, round, signature_type)
);

CREATE TABLE salary_adjustment_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER REFERENCES companies(id),
  name TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  deactivated_at TEXT,
  deactivated_by INTEGER REFERENCES users(id)
);
CREATE UNIQUE INDEX idx_salary_policy_active_unique
  ON salary_adjustment_policies(COALESCE(company_id, 0), effective_from) WHERE active = 1;

CREATE TABLE salary_adjustment_ranges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id INTEGER NOT NULL REFERENCES salary_adjustment_policies(id),
  min_score REAL NOT NULL,
  max_score REAL NOT NULL,
  grade TEXT,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('percent', 'amount')),
  value REAL NOT NULL CHECK (value >= 0),
  sort_order INTEGER NOT NULL,
  CHECK (min_score >= 0 AND max_score <= 100 AND min_score < max_score),
  UNIQUE (policy_id, sort_order)
);

-- Templates. Probation 7/15: 4-level scale [4,3,2,1]. Probation 30/60/90: แบบประเมินผลทดลองงาน.pdf.
-- Annual: weights of sheet "เกณฑ์" (2569), behaviour criteria of แบบประเมินพนักงานแบบใหม่ 2569.xlsx.
INSERT INTO performance_eval_templates (code, name, evaluation_type, checkpoint_days_json, employee_group, score_scale_json, pass_percent, excellent_percent, weights_json, source) VALUES
('PROBATION_7_15', 'ประเมินทดลองงาน 7 / 15 วัน', 'probation', '[7,15]', 'all', '[4,3,2,1]', 60, NULL, NULL, 'requirement: probation 7/15 days, scale 4-1'),
('PROBATION_30_60_90', 'ประเมินทดลองงาน 30 / 60 / 90 วัน', 'probation', '[30,60,90]', 'all', '[5,4,3,2,1]', 60, 80, NULL, 'แบบประเมินผลทดลองงาน.pdf'),
('ANNUAL_MANAGEMENT', 'ประเมินประจำปี - MD / AMD / ผู้จัดการ', 'annual', '[]', 'management', '[5,4,3,2,1]', 65, NULL,
  '{"kpi_org":50,"kpi_dept":15,"kpi_unit":0,"kpi_personal":0,"behavior":15,"attendance":5,"leave":10,"warning":5}', 'เกณฑ์ 2569 (MD/AMD/MGR)'),
('ANNUAL_HEAD', 'ประเมินประจำปี - หัวหน้าแผนก (Head of Department)', 'annual', '[]', 'head', '[5,4,3,2,1]', 65, NULL,
  '{"kpi_org":0,"kpi_dept":15,"kpi_unit":50,"kpi_personal":0,"behavior":15,"attendance":5,"leave":10,"warning":5}', 'เกณฑ์ 2569 (Head of Department)'),
('ANNUAL_STAFF', 'ประเมินประจำปี - พนักงาน (Staff)', 'annual', '[]', 'staff', '[5,4,3,2,1]', 65, NULL,
  '{"kpi_org":0,"kpi_dept":15,"kpi_unit":0,"kpi_personal":50,"behavior":5,"attendance":10,"leave":15,"warning":5}', 'เกณฑ์ 2569 (Staff)');

WITH c(category, criterion, sort_order) AS (VALUES
  ('ความรู้ความสามารถ', 'เข้าใจหน้าที่', 1),
  ('ความรู้ความสามารถ', 'มีความรู้และทักษะ', 2),
  ('ความรู้ความสามารถ', 'แก้ปัญหา', 3),
  ('วินัยและความรับผิดชอบ', 'ตรงต่อเวลา', 4),
  ('วินัยและความรับผิดชอบ', 'รับผิดชอบ', 5),
  ('วินัยและความรับผิดชอบ', 'ตั้งใจทำงาน', 6),
  ('การทำงานร่วมกับทีม', 'สื่อสาร', 7),
  ('การทำงานร่วมกับทีม', 'รับฟังคำแนะนำ', 8),
  ('การทำงานร่วมกับทีม', 'ประสานงาน', 9),
  ('ทัศนคติเชิงบวก', 'กระตือรือร้น', 10),
  ('ทัศนคติเชิงบวก', 'สร้างสรรค์', 11),
  ('ทัศนคติเชิงบวก', 'ปฏิบัติตามนโยบาย', 12))
INSERT INTO performance_eval_criteria (template_id, category, criterion, sort_order)
SELECT t.id, c.category, c.criterion, c.sort_order FROM performance_eval_templates t, c WHERE t.code = 'PROBATION_7_15';

WITH c(criterion, sort_order) AS (VALUES
  ('การเรียนรู้งาน', 1),
  ('ความรู้และทักษะในงาน', 2),
  ('ความรับผิดชอบในงาน', 3),
  ('การแก้ปัญหาในงาน', 4),
  ('ความสามารถในการสื่อสาร', 5),
  ('การทำงานร่วมกับผู้อื่น', 6),
  ('ความคิดริเริ่มสร้างสรรค์', 7),
  ('ทัศนคติที่ดีต่องาน และองค์กร', 8),
  ('การปรับตัว', 9),
  ('การปฏิบัติตามระเบียบวินัยบริษัท', 10))
INSERT INTO performance_eval_criteria (template_id, category, criterion, sort_order)
SELECT t.id, 'หัวข้อการประเมินทดลองงาน', c.criterion, c.sort_order FROM performance_eval_templates t, c WHERE t.code = 'PROBATION_30_60_90';

WITH c(criterion, sort_order) AS (VALUES
  ('ความรู้ความชำนาญในงาน', 1),
  ('ความสามารถในการเรียนรู้และพัฒนาตนเอง', 2),
  ('ความคิดริเริ่มสร้างสรรค์', 3),
  ('ความสามารถด้านการสื่อสาร', 4),
  ('การแก้ปัญหาและการตัดสินใจ', 5),
  ('การให้ความร่วมมือช่วยเหลืองานบริษัทฯ ผู้บังคับบัญชา เพื่อนร่วมงาน และบุคคลที่เกี่ยวข้อง', 6),
  ('ความกระตือรือร้นและขยันหมั่นเพียร ปฏิบัติงานให้สำเร็จลุล่วง', 7),
  ('การปฏิบัติตามคำสั่ง/คำแนะนำของผู้บังคับบัญชา ความประพฤติและมารยาท', 8),
  ('ความพร้อมในการให้บริการ', 9),
  ('การใช้และรักษาเครื่องมือและอุปกรณ์ต่าง ๆ ของบริษัทฯ', 10))
INSERT INTO performance_eval_criteria (template_id, category, criterion, sort_order)
SELECT t.id, 'พฤติกรรมและคุณลักษณะ', c.criterion, c.sort_order FROM performance_eval_templates t, c WHERE t.code = 'ANNUAL_STAFF';

WITH c(criterion, sort_order) AS (VALUES
  ('ความรู้ความชำนาญในงาน', 1),
  ('ความสามารถในการเรียนรู้และพัฒนาตนเอง', 2),
  ('ความเป็นผู้นำ', 3),
  ('ความคิดริเริ่มสร้างสรรค์', 4),
  ('ความสามารถด้านการสื่อสาร', 5),
  ('การวางแผนและการจัดระบบงาน', 6),
  ('การแก้ปัญหาและการตัดสินใจ', 7),
  ('การบริหารผลงานของทีมงาน', 8),
  ('ปรับปรุงและพัฒนางาน', 9),
  ('พัฒนาผู้ใต้บังคับบัญชา', 10))
INSERT INTO performance_eval_criteria (template_id, category, criterion, sort_order)
SELECT t.id, 'พฤติกรรมและคุณลักษณะ (ระดับบริหาร)', c.criterion, c.sort_order FROM performance_eval_templates t, c WHERE t.code IN ('ANNUAL_MANAGEMENT', 'ANNUAL_HEAD');

-- Managing Director: decides the last step of the annual and 90-day reviews. Assigned to nobody here: a Super Admin
-- assigns it to the real MD account in บทบาท & สิทธิ์. No existing role stands in for it.
INSERT OR IGNORE INTO roles (code, name, description, privileged, system)
VALUES ('managing_director', 'Managing Director (MD)', 'อนุมัติขั้นสุดท้ายของการประเมินผลประจำปีและการประเมินทดลองงาน 90 วัน', 0, 1);

-- view: open the page. It shows only the evaluations related to the user (own approved results, direct and
-- second-level reports, assigned evaluations and approval steps), so every role gets it: a supervisor may hold a role
-- without the employee role (e.g. ACC Manager) and must still evaluate their reports. super_admin already has '*'.
INSERT OR IGNORE INTO role_permissions (role_id, permission)
SELECT id, 'performance_evaluation.view' FROM roles WHERE code <> 'super_admin' AND code NOT LIKE 'zz%';
-- manage: organisation-wide HR access (create for anyone, act as fallback evaluator, cancel)
INSERT OR IGNORE INTO role_permissions (role_id, permission)
SELECT id, 'performance_evaluation.manage' FROM roles WHERE code IN ('hr_admin', 'hr_manager', 'hr_staff');
