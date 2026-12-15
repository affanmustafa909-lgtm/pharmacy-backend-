-- Additive: Prisma schema includes User.blocked; column was never migrated.
-- Default false preserves existing accounts as unblocked.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "blocked" BOOLEAN NOT NULL DEFAULT false;