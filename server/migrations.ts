import type { DatabaseSync } from 'node:sqlite'
import { migrateNoonCatalogMembership } from './noon/catalog-membership.js'
import { migrateNoonStores } from './noon/store-schema.js'

export function migrateCatalog(database: DatabaseSync) {
  database.exec('BEGIN IMMEDIATE')
  try {
    const version = database.prepare('PRAGMA user_version').get()?.user_version
    switch (version) {
      case 0:
      case 1:
        database.exec(`
          CREATE TABLE noon_product_samples (
            project_code TEXT NOT NULL,
            partner_sku TEXT NOT NULL,
            noon_product_id TEXT NOT NULL,
            title TEXT NOT NULL,
            listing_status INTEGER NOT NULL CHECK (listing_status IN (0, 1)),
            stock_quantity INTEGER NOT NULL CHECK (stock_quantity >= 0),
            last_fetched_at TEXT NOT NULL,
            PRIMARY KEY (project_code, partner_sku)
          ) STRICT;
          CREATE TABLE noon_sample_limits (
            project_code TEXT PRIMARY KEY,
            next_run_at INTEGER NOT NULL
          ) STRICT;
          PRAGMA user_version = 2;
        `)
      case 2:
        database.exec(`
          CREATE TABLE noon_catalog_exports (
            project_code TEXT PRIMARY KEY,
            export_code TEXT,
            completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
          ) STRICT;
          PRAGMA user_version = 3;
        `)
      case 3:
        database.exec(`
          CREATE TABLE marketplace_listings (
            marketplace TEXT NOT NULL,
            project_code TEXT NOT NULL,
            country TEXT NOT NULL,
            partner_sku TEXT NOT NULL CHECK (length(trim(partner_sku)) > 0),
            psku_code TEXT,
            noon_sku TEXT,
            title TEXT,
            description TEXT,
            listing_status TEXT,
            image_url TEXT,
            last_fetched_at TEXT NOT NULL,
            PRIMARY KEY (marketplace, project_code, country, partner_sku)
          ) STRICT;
          CREATE TABLE noon_catalog_imports (
            project_code TEXT NOT NULL,
            export_code TEXT NOT NULL,
            country TEXT NOT NULL,
            total_rows INTEGER NOT NULL,
            inserted INTEGER NOT NULL,
            updated INTEGER NOT NULL,
            duplicates INTEGER NOT NULL,
            errors INTEGER NOT NULL,
            imported_at TEXT NOT NULL,
            PRIMARY KEY (project_code, export_code)
          ) STRICT;
          PRAGMA user_version = 4;
        `)
      case 4:
        database.exec(`
          ALTER TABLE marketplace_listings ADD COLUMN metadata_fetched_at TEXT;
          PRAGMA user_version = 5;
        `)
      case 5:
        database.exec(`
          ALTER TABLE marketplace_listings ADD COLUMN metadata_attempted_at TEXT;
          ALTER TABLE marketplace_listings ADD COLUMN metadata_status TEXT
            CHECK (metadata_status IN ('complete', 'partial', 'unavailable', 'failed'));
          UPDATE marketplace_listings
            SET metadata_attempted_at = metadata_fetched_at,
              metadata_status = CASE
                WHEN nullif(trim(title), '') IS NOT NULL AND nullif(trim(noon_sku), '') IS NOT NULL
                THEN 'complete' ELSE 'partial' END
            WHERE metadata_fetched_at IS NOT NULL;
          PRAGMA user_version = 6;
        `)
      case 6:
        database.exec(`
          CREATE TABLE noon_inventory (
            marketplace TEXT NOT NULL CHECK (marketplace = 'Noon'),
            project_code TEXT NOT NULL,
            country TEXT NOT NULL CHECK (country = 'ae'),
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
            PRIMARY KEY (marketplace, project_code, country, partner_sku, warehouse_code, fetched_at),
            FOREIGN KEY (marketplace, project_code, country, partner_sku)
              REFERENCES marketplace_listings (marketplace, project_code, country, partner_sku)
              ON DELETE CASCADE
          ) STRICT;
          CREATE INDEX noon_inventory_listing_idx
            ON noon_inventory (marketplace, project_code, country, partner_sku, fetched_at DESC);
          PRAGMA user_version = 7;
        `)
      case 7:
        database.exec(`
          CREATE TABLE noon_inventory_runs (
            id TEXT PRIMARY KEY,
            marketplace TEXT NOT NULL CHECK (marketplace = 'Noon'),
            project_code TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
            started_at TEXT NOT NULL,
            ended_at TEXT,
            checked_sku_count INTEGER NOT NULL DEFAULT 0 CHECK (checked_sku_count >= 0),
            confirmed_count INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_count >= 0),
            unavailable_count INTEGER NOT NULL DEFAULT 0 CHECK (unavailable_count >= 0),
            failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
            ambiguous_count INTEGER NOT NULL DEFAULT 0 CHECK (ambiguous_count >= 0),
            error_code TEXT,
            error_detail TEXT,
            CHECK ((status = 'running' AND ended_at IS NULL) OR
              (status IN ('completed', 'failed') AND ended_at IS NOT NULL)),
            CHECK ((status = 'failed' AND error_code IS NOT NULL AND error_detail IS NOT NULL) OR
              (status != 'failed' AND error_code IS NULL AND error_detail IS NULL))
          ) STRICT;
          CREATE INDEX noon_inventory_runs_project_idx
            ON noon_inventory_runs (marketplace, project_code, started_at DESC);
          ALTER TABLE noon_inventory ADD COLUMN run_id TEXT
            REFERENCES noon_inventory_runs (id) ON DELETE SET NULL;
          CREATE INDEX noon_inventory_run_idx ON noon_inventory (run_id);
          PRAGMA user_version = 8;
        `)
      case 8:
        database.exec(`
          CREATE TABLE noon_request_limits (
            project_code TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            main_theoretical_arrival INTEGER NOT NULL DEFAULT 0,
            burst_theoretical_arrival INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (project_code, endpoint)
          ) STRICT;
          CREATE TABLE noon_request_cooldowns (
            project_code TEXT PRIMARY KEY,
            cooldown_until INTEGER NOT NULL,
            request_lease_until INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          PRAGMA user_version = 9;
        `)
      case 9:
        database.exec(`
          ALTER TABLE noon_catalog_imports ADD COLUMN report_source TEXT NOT NULL
            DEFAULT 'legacy_unknown';
          ALTER TABLE noon_catalog_imports ADD COLUMN unique_partner_skus INTEGER;
          ALTER TABLE noon_catalog_imports ADD COLUMN rows_with_description INTEGER;
          ALTER TABLE noon_catalog_imports ADD COLUMN rows_with_image_url INTEGER;
          ALTER TABLE noon_catalog_imports ADD COLUMN report_scope TEXT NOT NULL
            DEFAULT 'legacy_unknown';
          ALTER TABLE noon_catalog_imports ADD COLUMN cached_listing_count INTEGER;
          UPDATE noon_catalog_imports SET unique_partner_skus = inserted + updated;
          PRAGMA user_version = 10;
        `)
      case 10:
        database.exec(`
          ALTER TABLE marketplace_listings ADD COLUMN asin TEXT;
          CREATE TABLE amazon_inventory_snapshots (
            id INTEGER PRIMARY KEY,
            marketplace TEXT NOT NULL CHECK (marketplace = 'Amazon'),
            project_code TEXT NOT NULL,
            country TEXT NOT NULL CHECK (country = 'ae'),
            partner_sku TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('listing', 'fba')),
            asin TEXT,
            fn_sku TEXT,
            fulfillment_channel_code TEXT,
            quantity INTEGER CHECK (quantity IS NULL OR quantity >= 0),
            total_quantity INTEGER CHECK (total_quantity IS NULL OR total_quantity >= 0),
            fulfillable_quantity INTEGER CHECK (fulfillable_quantity IS NULL OR fulfillable_quantity >= 0),
            inbound_working_quantity INTEGER CHECK (inbound_working_quantity IS NULL OR inbound_working_quantity >= 0),
            inbound_shipped_quantity INTEGER CHECK (inbound_shipped_quantity IS NULL OR inbound_shipped_quantity >= 0),
            inbound_receiving_quantity INTEGER CHECK (inbound_receiving_quantity IS NULL OR inbound_receiving_quantity >= 0),
            total_reserved_quantity INTEGER CHECK (total_reserved_quantity IS NULL OR total_reserved_quantity >= 0),
            pending_customer_order_quantity INTEGER CHECK (pending_customer_order_quantity IS NULL OR pending_customer_order_quantity >= 0),
            pending_transshipment_quantity INTEGER CHECK (pending_transshipment_quantity IS NULL OR pending_transshipment_quantity >= 0),
            fc_processing_quantity INTEGER CHECK (fc_processing_quantity IS NULL OR fc_processing_quantity >= 0),
            total_researching_quantity INTEGER CHECK (total_researching_quantity IS NULL OR total_researching_quantity >= 0),
            total_unfulfillable_quantity INTEGER CHECK (total_unfulfillable_quantity IS NULL OR total_unfulfillable_quantity >= 0),
            customer_damaged_quantity INTEGER CHECK (customer_damaged_quantity IS NULL OR customer_damaged_quantity >= 0),
            warehouse_damaged_quantity INTEGER CHECK (warehouse_damaged_quantity IS NULL OR warehouse_damaged_quantity >= 0),
            distributor_damaged_quantity INTEGER CHECK (distributor_damaged_quantity IS NULL OR distributor_damaged_quantity >= 0),
            carrier_damaged_quantity INTEGER CHECK (carrier_damaged_quantity IS NULL OR carrier_damaged_quantity >= 0),
            defective_quantity INTEGER CHECK (defective_quantity IS NULL OR defective_quantity >= 0),
            expired_quantity INTEGER CHECK (expired_quantity IS NULL OR expired_quantity >= 0),
            fetched_at TEXT NOT NULL,
            CHECK ((source = 'listing' AND fulfillment_channel_code IS NOT NULL) OR source = 'fba'),
            FOREIGN KEY (marketplace, project_code, country, partner_sku)
              REFERENCES marketplace_listings (marketplace, project_code, country, partner_sku)
              ON DELETE CASCADE
          ) STRICT;
          CREATE INDEX amazon_inventory_listing_idx
            ON amazon_inventory_snapshots (project_code, partner_sku, fetched_at DESC);
          PRAGMA user_version = 11;
        `)
      case 11:
        database.exec(`
          CREATE TABLE amazon_sync_runs (
            id TEXT PRIMARY KEY,
            marketplace TEXT NOT NULL CHECK (marketplace = 'Amazon'),
            project_code TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed')),
            started_at TEXT NOT NULL,
            ended_at TEXT,
            listing_count INTEGER NOT NULL DEFAULT 0 CHECK (listing_count >= 0),
            catalog_count INTEGER NOT NULL DEFAULT 0 CHECK (catalog_count >= 0),
            fba_count INTEGER NOT NULL DEFAULT 0 CHECK (fba_count >= 0),
            fba_skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (fba_skipped_count >= 0),
            CHECK ((status = 'running' AND ended_at IS NULL) OR
              (status IN ('completed', 'partial', 'failed') AND ended_at IS NOT NULL))
          ) STRICT;
          CREATE INDEX amazon_sync_runs_project_idx
            ON amazon_sync_runs (marketplace, project_code, started_at DESC);
          CREATE UNIQUE INDEX amazon_sync_runs_one_active
            ON amazon_sync_runs (marketplace, project_code) WHERE status = 'running';
          CREATE TABLE amazon_sync_run_errors (
            id INTEGER PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES amazon_sync_runs (id) ON DELETE CASCADE,
            phase TEXT NOT NULL CHECK (phase IN ('listings', 'catalog', 'fba')),
            code TEXT NOT NULL,
            detail TEXT NOT NULL,
            status_code INTEGER CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599)
          ) STRICT;
          CREATE INDEX amazon_sync_run_errors_run_idx ON amazon_sync_run_errors (run_id, id);
          PRAGMA user_version = 12;
        `)
      case 12:
        database.exec(`
          ALTER TABLE amazon_inventory_snapshots ADD COLUMN run_id TEXT
            REFERENCES amazon_sync_runs (id) ON DELETE SET NULL;
          CREATE INDEX amazon_inventory_run_idx ON amazon_inventory_snapshots (run_id);
          PRAGMA user_version = 13;
        `)
      case 13:
        database.exec(`
          ALTER TABLE amazon_sync_runs ADD COLUMN listing_details_count INTEGER NOT NULL
            DEFAULT 0 CHECK (listing_details_count >= 0);
          CREATE TABLE amazon_listing_details (
            marketplace TEXT NOT NULL CHECK (marketplace = 'Amazon'),
            project_code TEXT NOT NULL,
            country TEXT NOT NULL CHECK (country = 'ae'),
            partner_sku TEXT NOT NULL,
            details_json TEXT,
            status TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'unavailable', 'failed')),
            last_attempted_at TEXT NOT NULL,
            last_fetched_at TEXT,
            error_code TEXT,
            PRIMARY KEY (marketplace, project_code, country, partner_sku),
            FOREIGN KEY (marketplace, project_code, country, partner_sku)
              REFERENCES marketplace_listings (marketplace, project_code, country, partner_sku)
          ) STRICT;
          CREATE INDEX amazon_listing_details_attempt_idx
            ON amazon_listing_details (status, last_attempted_at);
          PRAGMA user_version = 14;
        `)
      case 14:
        database.exec(`
          ALTER TABLE amazon_inventory_snapshots ADD COLUMN product_name TEXT;
          PRAGMA user_version = 15;
        `)
      case 15:
        // Older version-15 databases can predate these additions to earlier migrations.
        if (database.prepare("SELECT 1 FROM pragma_table_info('noon_catalog_imports') WHERE name = 'export_code'").get() &&
            !database.prepare("SELECT 1 FROM pragma_table_info('noon_catalog_imports') WHERE name = 'cached_listing_count'").get()) {
          database.exec('ALTER TABLE noon_catalog_imports ADD COLUMN cached_listing_count INTEGER')
        }
        if (database.prepare("SELECT 1 FROM pragma_table_info('noon_request_cooldowns') WHERE name = 'cooldown_until'").get() &&
            !database.prepare("SELECT 1 FROM pragma_table_info('noon_request_cooldowns') WHERE name = 'request_lease_until'").get()) {
          database.exec('ALTER TABLE noon_request_cooldowns ADD COLUMN request_lease_until INTEGER NOT NULL DEFAULT 0')
        }
        if (database.prepare("SELECT 1 FROM pragma_table_info('noon_catalog_imports') WHERE name = 'export_code'").get()) {
          migrateNoonCatalogMembership(database)
          database.exec('PRAGMA user_version = 16')
        }
      case 16:
        if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'noon_inventory_runs'").get()) {
          migrateNoonStores(database)
          database.exec('PRAGMA user_version = 17')
        }
      case 17:
        if (database.prepare('PRAGMA user_version').get()?.user_version !== 17) break
        database.exec(`
          CREATE TABLE trendyol_uae_listings (
            variant_id INTEGER PRIMARY KEY,
            content_id INTEGER NOT NULL,
            product_main_id TEXT,
            seller_sku TEXT,
            barcode TEXT NOT NULL,
            title TEXT,
            description TEXT,
            image_urls TEXT NOT NULL,
            sale_price REAL,
            list_price REAL,
            quantity INTEGER CHECK (quantity >= 0),
            stock_fetched_at TEXT,
            stock_modified_at TEXT,
            marketplace_updated_at TEXT,
            last_fetched_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE trendyol_uae_sync (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            last_successful_at TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version = 18;
        `)
      case 18:
        database.exec(`
          ALTER TABLE marketplace_listings ADD COLUMN noon_selling_price REAL CHECK (noon_selling_price >= 0);
          ALTER TABLE marketplace_listings ADD COLUMN noon_price_checked_at TEXT;
          PRAGMA user_version = 19;
        `)
      case 19:
        database.exec(`
          CREATE TABLE IF NOT EXISTS stock_operations (
            id TEXT PRIMARY KEY, project TEXT NOT NULL, sku TEXT NOT NULL, warehouse TEXT NOT NULL,
            checked_at TEXT NOT NULL, quantity INTEGER NOT NULL, state TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          CREATE UNIQUE INDEX IF NOT EXISTS pending_stock_target ON stock_operations(project, sku, warehouse)
            WHERE state IN ('pending','submitted','uncertain');
          PRAGMA user_version = 20;
        `)
      case 20:
        database.exec(`
          CREATE TABLE IF NOT EXISTS trendyol_uae_stock_operations (
            id TEXT PRIMARY KEY, variant_id INTEGER NOT NULL, content_id INTEGER NOT NULL,
            barcode TEXT NOT NULL, checked_at TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity >= 0),
            state TEXT NOT NULL CHECK(state IN ('pending','submitted','accepted','confirmed','failed','uncertain')),
            batch_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          ) STRICT;
          CREATE UNIQUE INDEX IF NOT EXISTS trendyol_pending_barcode ON trendyol_uae_stock_operations(barcode)
            WHERE state IN ('pending','submitted','accepted','uncertain');
          PRAGMA user_version = 21;
        `)
      case 21:
        database.exec(`
          ALTER TABLE trendyol_uae_sync ADD COLUMN seller_id TEXT;
          PRAGMA user_version = 22;
        `)
      case 22:
        break
      default:
        throw new Error('Unsupported SmartHub database schema version')
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
