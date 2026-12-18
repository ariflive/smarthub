# SmartHub development instructions

## Project and scope

SmartHub is a local-first marketplace catalogue and inventory workspace for
Windows. Read this file and README.md before implementation. Verify current
behavior in code instead of assuming planned features exist. Preserve the
existing architecture and verified functionality unless explicitly approved.
Do not represent the application as SaaS, an ERP or an order manager.

## Architecture and conventions

Use the existing React, TypeScript, Vite and Tailwind frontend in `src/`, the
Express/Node.js backend and SQLite repositories in `server/`, and browser-safe
contracts and domain helpers in `shared/`. Use strict TypeScript, validate
untrusted input, keep modules focused, and reuse existing components and
patterns. Do not introduce infrastructure or dependencies without a concrete
need and approval where appropriate.

Bind the API and development server to loopback; retain host validation and
same-origin requests. Keep marketplace transport and credentials on the server.
The localhost application has no authentication and must not be exposed as a
network service.

## User experience

Preserve the premium dark interface, visual hierarchy and responsive behavior.
Use accessible labels, keyboard navigation, readable contrast and clear
loading, empty, unavailable and error states. Do not use client-owned branding
or assets without authorization. Never display unavailable quantities as zero.

## Marketplace integrations

Follow current official marketplace documentation and obtain authorization
before enabling any live operation. Keep Production and Sandbox credentials,
endpoints, databases and quotas isolated. Keep marketplace, country, seller,
warehouse and fulfillment identities distinct. Never hardcode private account
identifiers, credentials or sensitive configuration.

Apply documented rate and burst limits, bounded timeouts and retries; honor
`Retry-After`, coordinate shared quotas and preserve confirmed cached data
when requests fail. Keep product metadata and price writes disabled.

Stock updates require an explicitly configured and verified seller, target and
warehouse, a non-negative integer within configured and marketplace limits,
explicit user confirmation and current confirmed stock. Prevent duplicate
submissions, record operation state, do not automatically retry uncertain
writes, and confirm the exact target and quantity through supported read-back.
Never weaken these protections. Account-scoping changes require review and
validation before use with another account.

## Persistence and secrets

Use SQLite migrations, parameterized statements and transactions for related
changes. Enable foreign keys and preserve the last confirmed state on partial
failure. Keep databases, journals, WAL/SHM files, exports, backups and caches
outside source control; use SQLite-consistent backups.

Store credentials using the existing Windows DPAPI mechanism under the
appropriate user account. Never place secrets in source, environment templates,
browser responses, logs, tests or documentation. Sanitize errors and avoid
exposing account identifiers or business data.

No sensitive, confidential, private or security-related information may ever
be committed or pushed to any Git remote. A comprehensive security audit is
mandatory before every commit and push. Any unresolved security concern must
block publication. Explicit user approval is required before committing or
pushing.

## Tests and verification

Use synthetic fixtures and mocked transports; do not make unauthorized live
marketplace requests. Test relevant success, validation, isolation, timeout,
partial failure, duplicate and uncertain-state behavior. Run relevant tests,
`npm run typecheck`, `npm run build`, API health checks and browser checks when
applicable. Report exactly what was run and any failure or limitation.

## Documentation and dependencies

Update README.md when behavior, setup or configuration changes. Distinguish
implemented features from planned or unverified integrations. Use npm and
maintain manifest and lockfile consistency. Preserve confidential information
and respect third-party and client intellectual-property rights.

## Git and workflow

Use `master` as the primary branch and preserve the configured
`https://github.com/ariflive/smarthub.git` origin. Do not rewrite history,
change repository visibility, stage, commit or push without explicit user
approval. Review the complete intended change and security state before any
publication. Do not infer redistribution rights or add a license without
authorization.

Work in focused changes, preserve unrelated work and report assumptions,
verification results and blockers. A task is complete only when requested
behavior is implemented, applicable checks have run, documentation is
consistent and unresolved risks are clearly reported.
