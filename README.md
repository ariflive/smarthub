# SmartHub

**One Workspace. Multiple Marketplaces. Smarter Operations.**

A local-first marketplace catalogue and inventory workspace for Windows.

[Explore the SmartHub case study](https://ariflive.com/case-studies/smarthub-engineering-a-scalable-marketplace-inventory-reporting-platform)

## Overview

Marketplace operators often have to check separate seller portals for listings,
stock and synchronization history. SmartHub brings cached marketplace records
into one workspace for e-commerce sellers, retailers, distributors and their
operations teams. It is a local application, not a hosted SaaS or order manager.

## Features

- Dashboard with store-level catalogue, stock and synchronization summaries.
- Searchable product cards, store filters, stock buckets, sorting and pagination.
- Local inventory history and marketplace synchronization history.
- Read-only cached browsing and an isolated Amazon Sandbox mode.
- Marketplace catalogue and inventory integrations, with controlled,
  confirmation-based stock-update paths for supported targets.
- Local SQLite storage, marketplace-specific adapters, rate coordination and
  preservation of confirmed data when synchronization fails.

Availability depends on authorization, configuration and the selected startup
mode. Missing or unconfirmed quantities are not treated as zero.

## Marketplace status

| Environment | Implementation and current status |
| --- | --- |
| Noon UAE | Catalogue, inventory and a guarded stock-update path exist. This independent installation has not been authorized or verified against a seller account. |
| Noon KSA | Catalogue and inventory support exist; account and warehouse authorization are required. |
| Trendyol UAE | Catalogue and guarded stock-update paths exist; independent account authorization and validation are required. |
| Amazon UAE | Cached reads and a manual sync implementation exist; live reads are disabled by default and authorization remains pending. |
| Amazon SP-API Sandbox | Separate database, credentials, endpoint and ports; synchronization is disabled by the supplied startup script. |

The account-scoping changes in this copy require independent review and
marketplace-specific validation. Do not enable live operations until they are
authorized and validated against current marketplace requirements. No
marketplace credentials are needed for the read-only local setup below.

## Architecture and technology

React, TypeScript, Vite and Tailwind CSS provide the browser interface. A
loopback-only Express/Node.js API serves cached data from SQLite. Marketplace
adapters, synchronization logic and credential handling stay on the backend.
Windows DPAPI protects provisioned credentials for the current Windows user.
Tests use Node's test runner and local fixtures; Git and npm manage the source
and dependencies.

```mermaid
flowchart LR
  UI[React UI] -->|same-origin API| API[Express API]
  API --> DB[(SQLite cache)]
  API --> AD[Marketplace adapters]
  AD -->|explicitly authorized operations| M[Marketplace APIs]
  AD --> C[Windows DPAPI credentials]
```

In development Vite proxies `/api` to Express. In the production build Express
can serve the frontend and API together. Read-only mode exposes cached GET routes
and does not expose marketplace operation routes.

## Project structure

```text
src/       React UI and styles
server/    Express API, SQLite repositories, migrations and adapters
shared/    Browser-safe types and domain helpers
tests/     Automated tests and synthetic fixtures
```

## Requirements

- Windows, PowerShell and Git.
- Node.js 22.15 or newer and npm. The read-only SQLite URI requires Node 22.15+
  on the Node 22 line. Windows DPAPI credential provisioning requires Windows.
- No marketplace account or credentials are required for cached read-only use.

## Installation and local setup

From an authorized checkout on `master`, open PowerShell:

```powershell
npm.cmd ci
npm.cmd run build
$env:SMARTHUB_DATA_DIR = Join-Path $env:LOCALAPPDATA 'SmartHub-independent'
node --experimental-sqlite --input-type=module -e "import { openCatalogRepository } from './dist/server/server/catalog-repository.js'; const db = openCatalogRepository(); db.close()"
npm.cmd run dev:readonly
```

Open [http://127.0.0.1:5174](http://127.0.0.1:5174). The read-only backend is
at `127.0.0.1:4311`. Stop the foreground command with Ctrl+C. Set
`SMARTHUB_DATA_DIR` again in each new session. Initialization creates a
database if absent and reuses an existing one; choose a fresh directory, not
another installation's data. Do not delete SQLite sidecars to force startup.

Read-only mode requires an existing supported schema and refuses databases with
WAL, SHM or journal sidecars. It does not initialize or migrate the database.
The existing Settings offer lookup is unavailable in this mode; the UI may
request a Noon refresh-status route that read-only mode intentionally omits.

## Configuration and security

`SMARTHUB_DATA_DIR` selects an absolute database directory.
`SMARTHUB_SANDBOX_DATA_DIR` selects the separate Amazon Sandbox database
directory. Keep both outside the checkout and protect local files using Windows
account permissions. Database files and cached data are not encrypted by the
application.

Provisioning scripts store marketplace credentials using Windows DPAPI under
the current account. Use only the operator's own authorized credentials.
Do not put secrets in source files, command history, logs, documentation or
Git. Environment flags and confirmation are not substitutes for marketplace
authorization. This localhost application has no user authentication and is
not intended to be exposed on a network.

For an authorized account, `SMARTHUB_NOON_UAE_PROJECT` and
`SMARTHUB_NOON_UAE_WAREHOUSE` select one UAE project and warehouse for cached
stock display. Without both, the UAE warehouse quantity is unavailable.
`SMARTHUB_NOON_KSA_PROJECT` specifies the separately authorized KSA project;
verified KSA warehouse codes are configured with
`SMARTHUB_NOON_KSA_AUTHORIZED_WAREHOUSES`. Never copy another account's values.

`SMARTHUB_TRENDYOL_UAE_SELLER_ID` must match the protected seller credentials.
The Trendyol cache is bound to the seller that first synchronizes it. Use a
separate database for another seller; an existing cache with no seller binding
is refused rather than silently adopted. Stock writes require additional
explicit flags, target scope and maximum quantities; leave them disabled until
the implementation and marketplace permissions have been reviewed.

Production and Sandbox use separate database and credential files. Normal mode
contains on-demand marketplace routes; the read-only mode above does not.
Inventory writes are disabled unless explicitly enabled and subject to
additional checks, but they must not be enabled for an unverified account.
Inspect the code and current marketplace documentation before any live access.

## Testing and quality assurance

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
```

Build before running tests because tests import compiled server files. Tests
exercise local fixtures, API boundaries, migrations, synchronization and stock
safeguards; passing fixtures does not establish marketplace authorization or
verify live integration behavior.

## Limitations and roadmap

This copy is not a multi-tenant product. Account scoping requires further
review and marketplace validation. Read-only browsing requires
an initialized local database; an empty database contains no product records.
Marketplace authorization, live tests, broader account management and
additional marketplaces are future work. Order management, analytics and cloud
hosting are not implemented.

## Project case study

[Explore the SmartHub case study](https://ariflive.com/case-studies/smarthub-engineering-a-scalable-marketplace-inventory-reporting-platform)
for product strategy, interface design, architecture and engineering context.
Statements about earlier deployments do not establish this copy's current
account authorization or verification status.

## Developer

**Arif Muhammad** — Digital Product & Technology Specialist

[Website](https://ariflive.com) · [GitHub](https://github.com/ariflive) ·
[LinkedIn](https://www.linkedin.com/in/ariflive)

## Licensing

No public license is granted by this document. Applicable third-party rights
must be respected when sharing or using the source or assets.
