-- Rwanda's 30 districts with approximate centre coordinates.
-- Coordinates are used only for transport distance estimates; verify before relying on them.
CREATE TABLE districts (
  name TEXT PRIMARY KEY,
  province TEXT NOT NULL,
  latitude NUMERIC(8, 5) NOT NULL,
  longitude NUMERIC(8, 5) NOT NULL
);

INSERT INTO districts (name, province, latitude, longitude) VALUES
  ('Gasabo', 'Kigali City', -1.88000, 30.13000),
  ('Kicukiro', 'Kigali City', -1.98000, 30.12000),
  ('Nyarugenge', 'Kigali City', -1.96000, 30.04000),
  ('Bugesera', 'Eastern', -2.23000, 30.15000),
  ('Gatsibo', 'Eastern', -1.58000, 30.45000),
  ('Kayonza', 'Eastern', -1.90000, 30.55000),
  ('Kirehe', 'Eastern', -2.27000, 30.65000),
  ('Ngoma', 'Eastern', -2.17000, 30.48000),
  ('Nyagatare', 'Eastern', -1.30000, 30.33000),
  ('Rwamagana', 'Eastern', -1.95000, 30.43000),
  ('Burera', 'Northern', -1.47000, 29.83000),
  ('Gakenke', 'Northern', -1.70000, 29.78000),
  ('Gicumbi', 'Northern', -1.58000, 30.07000),
  ('Musanze', 'Northern', -1.50000, 29.63000),
  ('Rulindo', 'Northern', -1.73000, 29.98000),
  ('Gisagara', 'Southern', -2.60000, 29.83000),
  ('Huye', 'Southern', -2.60000, 29.74000),
  ('Kamonyi', 'Southern', -2.00000, 29.90000),
  ('Muhanga', 'Southern', -2.08000, 29.75000),
  ('Nyamagabe', 'Southern', -2.47000, 29.50000),
  ('Nyanza', 'Southern', -2.35000, 29.75000),
  ('Nyaruguru', 'Southern', -2.70000, 29.53000),
  ('Ruhango', 'Southern', -2.22000, 29.78000),
  ('Karongi', 'Western', -2.08000, 29.35000),
  ('Ngororero', 'Western', -1.87000, 29.62000),
  ('Nyabihu', 'Western', -1.65000, 29.50000),
  ('Nyamasheke', 'Western', -2.33000, 29.10000),
  ('Rubavu', 'Western', -1.70000, 29.33000),
  ('Rusizi', 'Western', -2.48000, 29.00000),
  ('Rutsiro', 'Western', -1.93000, 29.33000);
