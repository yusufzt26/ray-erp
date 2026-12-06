-- Suppliers of each bought item (raw material, bought-out parts, anything purchased): several per item, one preferred.
-- Used to suggest who to buy from when a plan is short, and to make the purchase order.
CREATE TABLE IF NOT EXISTS item_suppliers (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  preferred BOOLEAN NOT NULL DEFAULT FALSE,
  rate DOUBLE PRECISION,          -- agreed / last price per unit, before GST
  lead_days INTEGER,              -- days from order to delivery
  vendor_part_no TEXT,            -- the supplier's own code for it
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (product_id, vendor_id)
);
CREATE INDEX IF NOT EXISTS item_suppliers_product ON item_suppliers (product_id);
