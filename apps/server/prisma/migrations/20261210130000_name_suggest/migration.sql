-- Name suggestions across scripts (rambo / ראמבו / رامبو find the same product).
-- The reference table gets a flag: 0 = the row's search text has no "sounds like" tokens yet, 1 = it has. New and updated
-- rows are written with the tokens (flag 1); the existing rows are brought up to date by a background job after start-up
-- (in small batches, so lookups and imports keep working while it runs). The flag keeps the job resumable and idempotent.
-- Additive only: a default value on a new column does not rewrite the table.
ALTER TABLE "BarcodeReference" ADD COLUMN "phoneticDone" INTEGER NOT NULL DEFAULT 0;
