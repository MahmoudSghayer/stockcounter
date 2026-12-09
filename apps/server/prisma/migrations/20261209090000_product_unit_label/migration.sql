-- The unit of measure of a product (the "יח מדידה" column of the printable count notebook).
-- ADD COLUMN only, nullable: existing products keep working and are asked once at the scanner.

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "unitLabel" TEXT;
