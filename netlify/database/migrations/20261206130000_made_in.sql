-- Production is split into two modules: Pipe forming (PF) and Assembly (AS).
-- NULL = decided automatically from the item's material list (only raw material -> Pipe forming, else Assembly).
ALTER TABLE products ADD COLUMN IF NOT EXISTS made_in TEXT;
