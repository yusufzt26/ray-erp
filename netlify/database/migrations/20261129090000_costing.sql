-- Profit & Material Cost report: shows purchase cost and profit, so only Admin and the
-- Accounts role see it to start with. Admin can give it to other roles on Role Permissions.
INSERT INTO role_permissions (role, module, level) VALUES
  ('Accounts', 'costing', 'view'), ('Purchaser', 'costing', 'none'), ('Sales', 'costing', 'none'),
  ('Store', 'costing', 'none'), ('Production', 'costing', 'none')
ON CONFLICT (role, module) DO NOTHING;
