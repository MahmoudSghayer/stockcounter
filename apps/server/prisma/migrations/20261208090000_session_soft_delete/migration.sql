-- Inventory sessions can be moved to the trash (soft delete): the rows, their products and every audit event stay.
-- ADD COLUMN only. CountSession must never be redefined (DROP + CREATE): the "one ACTIVE session" partial unique
-- index of the integrity migration would silently disappear (database.test.ts guards it).

-- AlterTable
ALTER TABLE "CountSession" ADD COLUMN "deletedAt" DATETIME;
ALTER TABLE "CountSession" ADD COLUMN "deletedById" TEXT;
