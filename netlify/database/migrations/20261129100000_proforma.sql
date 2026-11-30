-- Proforma invoices: ask the customer for an advance (as per the payment terms) or the balance still due,
-- made from a quotation, a sales order or a sales invoice. Not a tax invoice: no stock or accounts entries.
CREATE TABLE proformas (
  id SERIAL PRIMARY KEY,
  pi_no TEXT UNIQUE NOT NULL,
  pi_date DATE NOT NULL,
  source_type TEXT NOT NULL,          -- quotation | customer_po | invoice
  source_id INTEGER NOT NULL,
  source_ref TEXT,
  customer_id INTEGER,
  party_name TEXT,
  party_gstin TEXT,
  po_no TEXT,
  po_date DATE,
  lines JSONB NOT NULL DEFAULT '[]',  -- copy of the items at the time it was made
  tax_type TEXT,
  subtotal DOUBLE PRECISION,
  cgst DOUBLE PRECISION,
  sgst DOUBLE PRECISION,
  igst DOUBLE PRECISION,
  total DOUBLE PRECISION,             -- full value of the order / invoice, incl. GST
  received DOUBLE PRECISION DEFAULT 0, -- already received against it when the proforma was made
  kind TEXT NOT NULL DEFAULT 'advance', -- advance | balance | full | other
  advance_pct DOUBLE PRECISION,
  amount_due DOUBLE PRECISION NOT NULL,
  terms TEXT,
  notes TEXT,
  status TEXT DEFAULT 'Sent',
  created_by INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_proforma_source ON proformas(source_type, source_id);
