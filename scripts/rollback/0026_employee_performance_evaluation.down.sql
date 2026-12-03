-- Rollback of migrations/0026_employee_performance_evaluation.sql. Run only after a backup (docs/BACKUP-RECOVERY.md)
-- and after the Worker has been rolled back to a version without /api/performance-evaluations (that Worker's scheduled
-- job writes performance_evaluations).
-- Lost with the rollback (export first if they must be kept):
--   SELECT * FROM performance_evaluations; SELECT * FROM performance_eval_scores; SELECT * FROM performance_eval_attendance;
--   SELECT * FROM performance_eval_approvals; SELECT * FROM performance_eval_signatures;
--   SELECT * FROM salary_adjustment_policies; SELECT * FROM salary_adjustment_ranges;
-- Signature images stay in R2 under performance-signatures/ (delete them separately if required).
-- No employee, salary, payroll or payslip row was changed by 0026.
--   npx wrangler d1 execute hr-system-db --remote --file scripts/rollback/0026_employee_performance_evaluation.down.sql
DROP TABLE IF EXISTS performance_eval_signatures;
DROP TABLE IF EXISTS performance_eval_approvals;
DROP TABLE IF EXISTS performance_eval_attendance;
DROP TABLE IF EXISTS performance_eval_scores;
DROP TABLE IF EXISTS performance_evaluations;
DROP TABLE IF EXISTS salary_adjustment_ranges;
DROP TABLE IF EXISTS salary_adjustment_policies;
DROP TABLE IF EXISTS performance_eval_criteria;
DROP TABLE IF EXISTS performance_eval_templates;

DELETE FROM role_permissions WHERE permission IN ('performance_evaluation.view', 'performance_evaluation.manage');
DELETE FROM user_roles WHERE role_id IN (SELECT id FROM roles WHERE code = 'managing_director');
DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE code = 'managing_director');
DELETE FROM roles WHERE code = 'managing_director';
DELETE FROM d1_migrations WHERE name = '0026_employee_performance_evaluation.sql';
