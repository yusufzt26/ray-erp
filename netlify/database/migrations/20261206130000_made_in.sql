-- Production is split into two modules: Pipe forming (PF) and Assembly (AS), each with its own plans.
-- products.made_in: NULL = decided from the item's material list (parts in it -> Assembly; only raw material,
-- or a child part with no list -> Pipe forming; anything else -> Assembly).
ALTER TABLE products ADD COLUMN IF NOT EXISTS made_in TEXT;

ALTER TABLE production_plans ADD COLUMN IF NOT EXISTS module TEXT NOT NULL DEFAULT 'PF';
ALTER TABLE production_plans DROP CONSTRAINT IF EXISTS production_plans_period_start_date_key;
CREATE UNIQUE INDEX IF NOT EXISTS production_plans_period_start_module ON production_plans (period, start_date, module);

-- split the plans made so far: assembly rows move to an Assembly plan of the same week / month (status, notes kept;
-- their production entries stay linked to the same rows)
CREATE TEMP TABLE as_lines AS
  SELECT l.id, l.plan_id FROM production_plan_lines l JOIN products p ON p.id = l.product_id
  WHERE COALESCE(p.made_in, CASE
    WHEN EXISTS (SELECT 1 FROM product_bom b JOIN products cp ON cp.id = b.component_id WHERE b.product_id = p.id AND cp.category <> 'RM') THEN 'AS'
    WHEN EXISTS (SELECT 1 FROM product_bom b WHERE b.product_id = p.id) OR p.category = 'CP' THEN 'PF' ELSE 'AS' END) = 'AS';
INSERT INTO production_plans (period, start_date, end_date, status, notes, created_by, created_at, module)
  SELECT pl.period, pl.start_date, pl.end_date, pl.status, pl.notes, pl.created_by, pl.created_at, 'AS'
  FROM production_plans pl WHERE pl.module = 'PF' AND EXISTS (SELECT 1 FROM as_lines a WHERE a.plan_id = pl.id);
UPDATE production_plan_lines l SET plan_id = n.id
  FROM as_lines a, production_plans o, production_plans n
  WHERE a.id = l.id AND o.id = a.plan_id AND n.module = 'AS' AND n.period = o.period AND n.start_date = o.start_date;
-- a plan that held only assembly rows is now empty: drop it
DELETE FROM production_plans pl WHERE pl.module = 'PF'
  AND NOT EXISTS (SELECT 1 FROM production_plan_lines l WHERE l.plan_id = pl.id)
  AND EXISTS (SELECT 1 FROM production_plans n WHERE n.module = 'AS' AND n.period = pl.period AND n.start_date = pl.start_date);
DROP TABLE as_lines;
