-- Rejected pieces on a production entry: their material is used up, but they do not go into stock.
ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS rejected DOUBLE PRECISION NOT NULL DEFAULT 0;
