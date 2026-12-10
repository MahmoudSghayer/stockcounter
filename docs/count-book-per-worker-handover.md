# Count book: one worker per sheet

Code: `apps/server/src/modules/excel/template-export.ts` (`planNotebookRows`, `layoutNotebook`, `buildNotebookWorkbook`). Tests: `apps/server/test/template-export.test.ts`.

Rules (owner decision):
- Each sheet belongs to ONE worker. A worker's lines fill sheets of 35; the unused rows of their last sheet stay empty; the next worker starts a NEW sheet.
- A worker's own scans are their own lines, never merged: quantity = sum of THEIR OWN count `qtyDelta` (QTY_*, plus Excel-import events, which belong to the importing admin) for that product. No combined row, no joined names: H is exactly one worker's name.
- A worker-product line with net 0 is skipped. A negative net (a downward correction of somebody else's count) is shown as that worker's own line with the negative quantity.
- Order: workers by their first count in the session; within a worker, products in the order that worker first counted them.
- "מס' דף N מתוך T": T = total sheets of the file. Column A runs 1, 2, 3... through the whole file; empty rows are not numbered (A cleared, because the template's pre-printed 1..35 would repeat numbers).
- Unchanged: template fidelity (row 1, rows 40-41, styles, print setup), F empty, G `=F*D`, G39 `=SUM(G4:G38)`, tab names "גיליון1"…, admin-only single download, EXCEL_EXPORT audit.
- A product with a quantity but no counting events (nothing to attribute to a worker) is not in the book.
