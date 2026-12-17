-- Ensure at most one open duty shift (active|on_break) per rider.
-- Preserve history: close duplicate open shifts instead of deleting them.

WITH ranked AS (
  SELECT
    id,
    "riderId",
    ROW_NUMBER() OVER (
      PARTITION BY "riderId"
      ORDER BY "startedAt" DESC, "createdAt" DESC, id DESC
    ) AS rn
  FROM "RiderDutyShift"
  WHERE status IN ('active', 'on_break')
)
UPDATE "RiderDutyShift" AS s
SET
  status = 'completed',
  "endedAt" = COALESCE(s."endedAt", CURRENT_TIMESTAMP),
  "breakStartedAt" = NULL,
  "updatedAt" = CURRENT_TIMESTAMP
FROM ranked AS r
WHERE s.id = r.id
  AND r.rn > 1;

-- Close any open break rows belonging to shifts we just completed.
UPDATE "RiderDutyBreak" AS b
SET "endedAt" = COALESCE(b."endedAt", CURRENT_TIMESTAMP)
FROM "RiderDutyShift" AS s
WHERE b."shiftId" = s.id
  AND b."endedAt" IS NULL
  AND s.status = 'completed';

CREATE UNIQUE INDEX IF NOT EXISTS "RiderDutyShift_one_open_per_rider_uidx"
ON "RiderDutyShift" ("riderId")
WHERE status IN ('active', 'on_break');
