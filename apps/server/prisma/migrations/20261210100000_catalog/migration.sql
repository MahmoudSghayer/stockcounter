-- The shop's own product catalog (Catalog mode, the "+" button, supplier price lists).
-- It lives in the APP database on purpose: that file is part of every backup, while the reference database (millions of
-- downloadable rows) is not. The reference database keeps a LOCAL row per catalog item (a mirror for lookups and name search).

-- CreateTable
CREATE TABLE "CatalogItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "barcode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "unitLabel" TEXT,
    "priceAgorot" INTEGER,
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,
    "updatedByName" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "CatalogItem_barcode_key" ON "CatalogItem"("barcode");

-- CreateIndex
CREATE INDEX "CatalogItem_createdAt_idx" ON "CatalogItem"("createdAt");

-- CreateIndex
CREATE INDEX "CatalogItem_name_idx" ON "CatalogItem"("name");

-- The shop's unit of measure ("1/N") on a reference row: only LOCAL rows that come from the catalog carry it
-- (the price goes in the existing "retailPriceAgorot" column). ADD COLUMN only, nullable.
-- AlterTable
ALTER TABLE "BarcodeReference" ADD COLUMN "unitLabel" TEXT;
