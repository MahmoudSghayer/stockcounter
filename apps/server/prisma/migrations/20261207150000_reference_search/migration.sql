-- Session E (reference data): full-text search over BarcodeReference. Touches ONLY BarcodeReference
-- (new column + index) and adds the reference-only FTS5 table and its triggers; the integrity
-- triggers and the single-ACTIVE-session index of the other migrations are not involved.

-- AlterTable
ALTER TABLE "BarcodeReference" ADD COLUMN "searchText" TEXT;

-- CreateIndex
CREATE INDEX "BarcodeReference_source_idx" ON "BarcodeReference"("source");

-- External-content FTS5 index over the normalized text the importers compute (Hebrew niqqud/quotes
-- stripped, final letters folded, units normalized: see modules/reference/text.ts). The index stores
-- only tokens; rows are read from BarcodeReference by rowid. Latin accents are folded by the tokenizer.
CREATE VIRTUAL TABLE "BarcodeReferenceFts" USING fts5(
    "searchText",
    content = 'BarcodeReference',
    content_rowid = 'rowid',
    tokenize = 'unicode61 remove_diacritics 2'
);

-- Keep the index in step with every insert, update and delete (importers upsert in batches,
-- stale rows are deleted after a successful sync).
CREATE TRIGGER "BarcodeReference_fts_ai" AFTER INSERT ON "BarcodeReference" BEGIN
    INSERT INTO "BarcodeReferenceFts"(rowid, "searchText") VALUES (new.rowid, new."searchText");
END;

CREATE TRIGGER "BarcodeReference_fts_ad" AFTER DELETE ON "BarcodeReference" BEGIN
    INSERT INTO "BarcodeReferenceFts"("BarcodeReferenceFts", rowid, "searchText") VALUES ('delete', old.rowid, old."searchText");
END;

CREATE TRIGGER "BarcodeReference_fts_au" AFTER UPDATE ON "BarcodeReference" BEGIN
    INSERT INTO "BarcodeReferenceFts"("BarcodeReferenceFts", rowid, "searchText") VALUES ('delete', old.rowid, old."searchText");
    INSERT INTO "BarcodeReferenceFts"(rowid, "searchText") VALUES (new.rowid, new."searchText");
END;
