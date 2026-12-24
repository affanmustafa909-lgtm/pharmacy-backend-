# Historical baseline candidate

The adjacent `rider_historical_baseline_candidate.sql` is a **fresh-database verification artifact**. It is outside the deployed migration directory. Do not apply it to an existing database or treat it as an approved production baseline.

## Evidence

The candidate was generated with Prisma's `migrate diff --from-empty --to-schema-datamodel <schema> --script` from the schema at commit `1b1e40a3ffdbc5afb31ccea66f9628c84853fa28`. That revision precedes the introduction of the earliest migrations on the inspected history. The repository's migration chain alone does not create the original core tables.

For verification, a copy of the current schema and migrations was made outside the workspace. The candidate SQL was placed in a new first migration in that copy. Prisma successfully applied all 35 migrations to a newly created disposable PostgreSQL database on the verified local test container at port 5437. The workspace migration chain was unchanged.

The subsequent Prisma schema comparison reported remaining differences. These include `Notice.kind`, `Notice.storeId`, two Notice indexes, `Store.deliveryCities`, the `PaymentTransaction.currency` default and multiple `updatedAt` defaults.

The adjacent `rider_schema_alignment_candidate.sql` contains that comparison's proposed SQL. A second fresh disposable database successfully replayed the baseline, the 34 workspace migrations and this candidate alignment in a temporary copy. Prisma then reported no schema difference. Neither candidate is in the deployed migration directory. Review the SQL against representative data before considering any deployment. Prisma's comparison does not establish parity for all database features or data.

## Before any deployment

1. Obtain an approved inventory of the target database's schema and migration history through the database owner. No production or development database was inspected in this verification.
2. Compare the inventory with the candidate and current schema. Review existing data, constraints, indexes, defaults, extensions and any manual changes. Resolve the reported drift in a reviewed follow-up migration.
3. For an existing database, establish the correct migration history with the database owner. Never replay the candidate over existing tables or mark migrations applied without verifying their effects.
4. Rehearse the proposed deployment and rollback on an authorized disposable copy with representative data. Verify application behavior and migration status before approving deployment.
