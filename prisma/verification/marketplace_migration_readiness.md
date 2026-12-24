# Marketplace migration deployment checklist

## Disposable verification

An empty PostgreSQL database could not apply the full checked-in migration
chain. The first migration, `20261127143000_add_store_review`, references
`Order` before that table exists. Prisma reported P3018 / PostgreSQL 42P01.
Confirm the installation's baseline and migration history before attempting
a fresh installation. Do not mark migrations applied without reviewing the
actual schema.

The COD scope migration was separately exercised on isolated fixture schemas
in a newly created local disposable database. The duplicate guard rejected
duplicate scopes. A valid fixture migrated successfully and allowed distinct
stores and riders while rejecting a duplicate scope. Checkout integration
passed against a separate schema initialized from the current Prisma schema.
The payout-reference and COD migrations also passed in sequence on a combined
fixture, including rejection of a duplicate nonempty payout reference.
This does not verify the deployed migration history or production data.

This checklist has not been run against production. Have the database owner
review the preflight results and approve the deployment window.

1. Verify the deployed migration history and actual index definitions against
   the two pending migrations. Check the read-only marketplace preflight SQL
   and COD scope preflight SQL on an approved copy or through the database
   owner's established review process.
2. Resolve duplicate nonempty payout references and duplicate settlement
   scopes through documented financial review. Preserve historical amounts and
   references. Review rider/day records with collections at multiple stores
   for attribution errors before enabling new settlement creation.
3. Rehearse both migrations and application checks on a fresh disposable copy.
   Confirm a recoverable backup and a maintenance window. Both index builds
   may block writes. Apply the payout-reference migration before the COD scope
   migration, then start the matching application version.
4. Verify the new unique indexes, store-specific settlement creation and
   approval, and payout reference behavior. Keep the old application version
   stopped after the scope migration because its unique lookup differs.
5. If deployment fails, stop writes and review the migration state. A rollback
   to rider/day uniqueness can fail once multiple stores have settlements for
   the same rider/day. Preserve those rows and use a reviewed recovery plan
   with the database owner. Do not automatically merge or delete settlements.
