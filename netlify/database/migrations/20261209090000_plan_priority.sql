-- Priority per plan row, so the floor knows what to make first: 1 = Urgent, 2 = High, 3 = Normal (default).
ALTER TABLE production_plan_lines ADD COLUMN IF NOT EXISTS priority SMALLINT NOT NULL DEFAULT 3;
