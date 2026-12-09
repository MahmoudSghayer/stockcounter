-- CreateTable
CREATE TABLE "BarcodeReference" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "gtin" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "nameHe" TEXT,
    "nameEn" TEXT,
    "brand" TEXT,
    "manufacturer" TEXT,
    "sizeText" TEXT,
    "retailPriceAgorot" INTEGER,
    "chainName" TEXT,
    "sourceUpdatedAt" DATETIME NOT NULL,
    "importedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "ReferenceSource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncAt" DATETIME,
    "lastSyncStatus" TEXT,
    "lastError" TEXT,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "metaJson" TEXT
);

-- CreateIndex
CREATE INDEX "BarcodeReference_gtin_idx" ON "BarcodeReference"("gtin");

-- CreateIndex
CREATE UNIQUE INDEX "BarcodeReference_gtin_source_key" ON "BarcodeReference"("gtin", "source");

