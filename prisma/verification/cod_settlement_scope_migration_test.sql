-- Run with psql -v expected_database=<fresh hera_cod_scope_... database>.
-- All fixture tables are temporary. The migration is included verbatim.
SELECT current_database() = :'expected_database'
  AND current_database() ~ '^hera_cod_scope_[0-9]+$' AS disposable
\gset
\if :disposable
\else
  \quit 1
\endif
\set ON_ERROR_STOP on
SET search_path TO pg_temp, pg_catalog;
CREATE TEMP TABLE "CodDailySettlement" (
  id text, "riderId" text, "storeId" text, "settlementDate" text, "collectedCod" numeric
);
CREATE UNIQUE INDEX "CodDailySettlement_riderId_settlementDate_key"
  ON "CodDailySettlement" ("riderId", "settlementDate");
INSERT INTO "CodDailySettlement" VALUES ('legacy', 'r1', 's1', '2026-12-22', 100);
\ir ../migrations/20261222130000_cod_settlement_store_scope/migration.sql
INSERT INTO "CodDailySettlement" VALUES ('second', 'r1', 's2', '2026-12-22', 200);
DO $$
BEGIN
  IF (SELECT "collectedCod" FROM "CodDailySettlement" WHERE id = 'legacy') <> 100 THEN
    RAISE EXCEPTION 'Legacy amount changed';
  END IF;
  BEGIN
    INSERT INTO "CodDailySettlement" VALUES ('duplicate', 'r1', 's1', '2026-12-22', 1);
    RAISE EXCEPTION 'Duplicate scope accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;

-- Simulate schema drift with duplicate historical scopes. The migration must
-- fail and leave both rows intact. Errors during this block are expected.
DROP TABLE pg_temp."CodDailySettlement";
CREATE TEMP TABLE "CodDailySettlement" (
  id text, "riderId" text, "storeId" text, "settlementDate" text, "collectedCod" numeric
);
INSERT INTO "CodDailySettlement" VALUES
  ('a', 'r1', 's1', '2026-12-22', 100), ('b', 'r1', 's1', '2026-12-22', 200);
\set ON_ERROR_STOP off
\ir ../migrations/20261222130000_cod_settlement_store_scope/migration.sql
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF (SELECT count(*) FROM "CodDailySettlement") <> 2 THEN
    RAISE EXCEPTION 'Duplicate historical rows changed';
  END IF;
END $$;
