-- A finished good on a sales order can list the parts / sub-items that make it up
-- (read from the customer PO or typed in): [{product_id, part_no, description, qty_per, uom}], qty per 1 piece.
ALTER TABLE document_lines ADD COLUMN IF NOT EXISTS parts JSONB;
