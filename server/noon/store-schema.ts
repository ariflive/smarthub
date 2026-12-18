import type { DatabaseSync } from 'node:sqlite'

export function migrateNoonStores(database: DatabaseSync) {
  const hadExports = !!database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'noon_catalog_exports'").get()
  if (hadExports) database.exec('ALTER TABLE noon_catalog_exports RENAME TO noon_catalog_exports_uae_v16')
  database.exec(`
    CREATE TABLE noon_catalog_exports (
      project_code TEXT NOT NULL,
      country TEXT NOT NULL CHECK (country IN ('ae', 'sa')),
      export_code TEXT,
      completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
      PRIMARY KEY (project_code, country)
    ) STRICT;
    ALTER TABLE noon_inventory_runs ADD COLUMN country TEXT NOT NULL DEFAULT 'ae'
      CHECK (country IN ('ae', 'sa'));
    ALTER TABLE noon_inventory RENAME TO noon_inventory_uae_v16;
    CREATE TABLE noon_inventory (
      marketplace TEXT NOT NULL CHECK (marketplace = 'Noon'),
      project_code TEXT NOT NULL,
      country TEXT NOT NULL CHECK (country IN ('ae', 'sa')),
      partner_sku TEXT NOT NULL,
      warehouse_code TEXT NOT NULL,
      warehouse_name TEXT NOT NULL,
      fulfillment_system_code TEXT NOT NULL,
      warehouse_active INTEGER NOT NULL CHECK (warehouse_active IN (0, 1)),
      quantity INTEGER CHECK (quantity IS NULL OR quantity >= 0),
      stock_updated_at TEXT,
      processing_time TEXT,
      fetched_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('confirmed', 'unavailable', 'failed', 'ambiguous')),
      status_code TEXT,
      run_id TEXT REFERENCES noon_inventory_runs (id) ON DELETE SET NULL,
      PRIMARY KEY (marketplace, project_code, country, partner_sku, warehouse_code, fetched_at),
      FOREIGN KEY (marketplace, project_code, country, partner_sku)
        REFERENCES marketplace_listings (marketplace, project_code, country, partner_sku) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO noon_inventory (rowid, marketplace, project_code, country, partner_sku, warehouse_code,
      warehouse_name, fulfillment_system_code, warehouse_active, quantity, stock_updated_at,
      processing_time, fetched_at, outcome, status_code, run_id)
    SELECT rowid, marketplace, project_code, country, partner_sku, warehouse_code, warehouse_name,
      fulfillment_system_code, warehouse_active, quantity, stock_updated_at,
      processing_time, fetched_at, outcome, status_code, run_id
    FROM noon_inventory_uae_v16;
    DROP TABLE noon_inventory_uae_v16;
    CREATE INDEX noon_inventory_listing_idx
      ON noon_inventory (marketplace, project_code, country, partner_sku, fetched_at DESC);
    CREATE INDEX noon_inventory_run_idx ON noon_inventory (run_id);
    CREATE TABLE noon_production_sync (
      project_code TEXT NOT NULL,
      country TEXT NOT NULL CHECK (country IN ('ae', 'sa')),
      export_code TEXT NOT NULL,
      finished_at TEXT,
      last_success_at TEXT,
      PRIMARY KEY (project_code, country),
      FOREIGN KEY (project_code, export_code) REFERENCES noon_catalog_imports (project_code, export_code)
    ) STRICT;
  `)
  if (hadExports) database.exec(`
    INSERT INTO noon_catalog_exports (project_code, country, export_code, completed)
    SELECT project_code, 'ae', export_code, completed FROM noon_catalog_exports_uae_v16;
    DROP TABLE noon_catalog_exports_uae_v16;
  `)
}
