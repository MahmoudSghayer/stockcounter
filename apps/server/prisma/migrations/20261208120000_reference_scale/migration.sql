-- Data expansion: the reference table is rebuilt for MILLIONS of rows. Touches ONLY BarcodeReference and its
-- search indexes (ReferenceSource, the integrity triggers and every inventory table are untouched).
--   * an INTEGER key (the rowid) replaces the 36-character text id: a much smaller table and a stable row number
--     for the FTS5 indexes. Deliberately NOT AUTOINCREMENT: that burns a number on every conflicting upsert;
--   * the separate gtin index goes: the UNIQUE (gtin, source) index already serves lookups by gtin;
--   * sourceUpdatedAt becomes optional (the world dumps do not store it);
--   * TWO search indexes. "Near" (the team's products, price files, BarcodeOfIsrael, GS1) stays small and is
--     ranked; "World" holds the huge Open * Facts catalogues and never slows the first one down.

DROP TRIGGER IF EXISTS "BarcodeReference_fts_ai";
DROP TRIGGER IF EXISTS "BarcodeReference_fts_ad";
DROP TRIGGER IF EXISTS "BarcodeReference_fts_au";
DROP TABLE IF EXISTS "BarcodeReferenceFts";

CREATE TABLE "new_BarcodeReference" (
    "seq" INTEGER NOT NULL PRIMARY KEY,
    "gtin" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "nameHe" TEXT,
    "nameEn" TEXT,
    "brand" TEXT,
    "manufacturer" TEXT,
    "sizeText" TEXT,
    "retailPriceAgorot" INTEGER,
    "chainName" TEXT,
    "sourceUpdatedAt" DATETIME,
    "importedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "searchText" TEXT
);

INSERT INTO "new_BarcodeReference" ("seq", "gtin", "source", "nameHe", "nameEn", "brand", "manufacturer", "sizeText", "retailPriceAgorot", "chainName", "sourceUpdatedAt", "importedAt", "searchText")
SELECT rowid, "gtin", "source", "nameHe", "nameEn", "brand", "manufacturer", "sizeText", "retailPriceAgorot", "chainName", "sourceUpdatedAt", "importedAt", "searchText"
FROM "BarcodeReference";

DROP TABLE "BarcodeReference";
ALTER TABLE "new_BarcodeReference" RENAME TO "BarcodeReference";

CREATE UNIQUE INDEX "BarcodeReference_gtin_source_key" ON "BarcodeReference"("gtin", "source");
CREATE INDEX "BarcodeReference_source_idx" ON "BarcodeReference"("source");

-- External-content FTS5 indexes: they store only tokens; rows are read from BarcodeReference by seq.
CREATE VIRTUAL TABLE "BarcodeReferenceFts" USING fts5(
    "searchText",
    content = 'BarcodeReference',
    content_rowid = 'seq',
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE "BarcodeReferenceFtsWorld" USING fts5(
    "searchText",
    content = 'BarcodeReference',
    content_rowid = 'seq',
    tokenize = 'unicode61 remove_diacritics 2'
);

INSERT INTO "BarcodeReferenceFts"(rowid, "searchText")
SELECT "seq", "searchText" FROM "BarcodeReference" WHERE "source" NOT GLOB 'OPEN_*';

INSERT INTO "BarcodeReferenceFtsWorld"(rowid, "searchText")
SELECT "seq", "searchText" FROM "BarcodeReference" WHERE "source" GLOB 'OPEN_*';

-- Keep the indexes in step. A row never changes its source, so each row belongs to one index for its whole life.
-- An update re-indexes only when the text really changed: a weekly re-sync of millions of unchanged rows then
-- writes nothing to the index.
CREATE TRIGGER "BarcodeReference_fts_ai" AFTER INSERT ON "BarcodeReference" WHEN new."source" NOT GLOB 'OPEN_*' BEGIN
    INSERT INTO "BarcodeReferenceFts"(rowid, "searchText") VALUES (new."seq", new."searchText");
END;

CREATE TRIGGER "BarcodeReference_fts_ad" AFTER DELETE ON "BarcodeReference" WHEN old."source" NOT GLOB 'OPEN_*' BEGIN
    INSERT INTO "BarcodeReferenceFts"("BarcodeReferenceFts", rowid, "searchText") VALUES ('delete', old."seq", old."searchText");
END;

CREATE TRIGGER "BarcodeReference_fts_au" AFTER UPDATE OF "searchText" ON "BarcodeReference"
WHEN new."source" NOT GLOB 'OPEN_*' AND old."searchText" IS NOT new."searchText" BEGIN
    INSERT INTO "BarcodeReferenceFts"("BarcodeReferenceFts", rowid, "searchText") VALUES ('delete', old."seq", old."searchText");
    INSERT INTO "BarcodeReferenceFts"(rowid, "searchText") VALUES (new."seq", new."searchText");
END;

CREATE TRIGGER "BarcodeReference_ftsworld_ai" AFTER INSERT ON "BarcodeReference" WHEN new."source" GLOB 'OPEN_*' BEGIN
    INSERT INTO "BarcodeReferenceFtsWorld"(rowid, "searchText") VALUES (new."seq", new."searchText");
END;

CREATE TRIGGER "BarcodeReference_ftsworld_ad" AFTER DELETE ON "BarcodeReference" WHEN old."source" GLOB 'OPEN_*' BEGIN
    INSERT INTO "BarcodeReferenceFtsWorld"("BarcodeReferenceFtsWorld", rowid, "searchText") VALUES ('delete', old."seq", old."searchText");
END;

CREATE TRIGGER "BarcodeReference_ftsworld_au" AFTER UPDATE OF "searchText" ON "BarcodeReference"
WHEN new."source" GLOB 'OPEN_*' AND old."searchText" IS NOT new."searchText" BEGIN
    INSERT INTO "BarcodeReferenceFtsWorld"("BarcodeReferenceFtsWorld", rowid, "searchText") VALUES ('delete', old."seq", old."searchText");
    INSERT INTO "BarcodeReferenceFtsWorld"(rowid, "searchText") VALUES (new."seq", new."searchText");
END;
