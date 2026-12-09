import ExcelJS from 'exceljs';
import { IMPORT_COLUMNS, IMPORT_COLUMN_DEFINITIONS, IMPORT_MAX_ROWS, MAX_QUANTITY, MAX_UNITS_PER_SCAN } from '@stockcounter/shared';
import type { ImportColumn, Locale } from '@stockcounter/shared';

/** Append the GS1 check digit to a barcode body (12 digits → EAN-13). */
export function withCheckDigit(body: string): string {
  let sum = 0;
  let weight = 3;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    sum += Number(body[i]) * weight;
    weight = weight === 3 ? 1 : 3;
  }
  return `${body}${(10 - (sum % 10)) % 10}`;
}

const TEXT = {
  en: {
    sheet: 'Products',
    guide: 'Instructions',
    title: 'How to fill in the import file',
    columnHeader: ['Column', 'Required', 'What to enter'],
    required: 'Yes',
    optional: 'Optional (both pack columns together)',
    meaning: {
      barcode: 'The product barcode (EAN-13, EAN-8, UPC-A, UPC-E or GTIN-14). The check digit is verified. Format the column as Text so Excel keeps leading zeros.',
      name: 'The product name (up to 200 characters).',
      unitPrice: 'Price of ONE unit in shekels, at most 2 decimals, e.g. 35.90 (not negative).',
      quantity: `The counted quantity: a whole number from 0 to ${MAX_QUANTITY.toLocaleString('en')}.`,
      packBarcode: 'The barcode of a multi-pack (e.g. a 6-pack) of this product. Scanning it adds "Units per Pack" units.',
      unitsPerPack: `How many units one pack holds: a whole number from 2 to ${MAX_UNITS_PER_SCAN}.`,
    } satisfies Record<ImportColumn, string>,
    rules: [
      `Up to ${IMPORT_MAX_ROWS.toLocaleString('en')} product rows per file. Blank rows are ignored.`,
      'Column names may be in English or Hebrew. Other columns are ignored.',
      'You see a preview first: invalid rows, duplicates inside the file and products that already exist are listed. Nothing is saved until you confirm.',
      'For products that already exist in the active session you choose what to do: skip, update name and price, replace the quantity, or add to the quantity.',
    ],
    example: 'Example (do not import these rows)',
  },
  he: {
    sheet: 'מוצרים',
    guide: 'הוראות',
    title: 'איך ממלאים את קובץ הייבוא',
    columnHeader: ['עמודה', 'חובה', 'מה להזין'],
    required: 'כן',
    optional: 'אופציונלי (שתי עמודות המארז ביחד)',
    meaning: {
      barcode: 'ברקוד המוצר (EAN-13, EAN-8, UPC-A, UPC-E או GTIN-14). ספרת הביקורת נבדקת. מומלץ לעצב את העמודה כטקסט כדי שאקסל ישמור אפסים מובילים.',
      name: 'שם המוצר (עד 200 תווים).',
      unitPrice: 'מחיר יחידה אחת בשקלים, עד 2 ספרות אחרי הנקודה, למשל 35.90 (לא שלילי).',
      quantity: `הכמות שנספרה: מספר שלם מ-0 עד ${MAX_QUANTITY.toLocaleString('en')}.`,
      packBarcode: 'ברקוד של מארז (למשל שישייה) של המוצר. סריקה שלו מוסיפה את מספר היחידות שבעמודה "יחידות במארז".',
      unitsPerPack: `כמה יחידות יש במארז: מספר שלם מ-2 עד ${MAX_UNITS_PER_SCAN}.`,
    } satisfies Record<ImportColumn, string>,
    rules: [
      `עד ${IMPORT_MAX_ROWS.toLocaleString('en')} שורות מוצרים בקובץ. שורות ריקות מתעלמים מהן.`,
      'שמות העמודות יכולים להיות בעברית או באנגלית. עמודות אחרות מתעלמים מהן.',
      'קודם מוצגת תצוגה מקדימה: שורות לא תקינות, כפילויות בקובץ ומוצרים שכבר קיימים. שום דבר לא נשמר עד שמאשרים.',
      'למוצרים שכבר קיימים בספירה הפעילה בוחרים מה לעשות: לדלג, לעדכן שם ומחיר, להחליף כמות או להוסיף לכמות.',
    ],
    example: 'דוגמה (אל תייבאו את השורות האלה)',
  },
} as const;

/** The downloadable import template: a Products sheet with only the headers, and an Instructions sheet with examples. */
export async function buildImportTemplate(lang: Locale): Promise<Buffer> {
  const text = TEXT[lang];
  const rtl = lang === 'he';
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'StockCounter';

  const data = workbook.addWorksheet(text.sheet, { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
  data.columns = IMPORT_COLUMNS.map((column) => ({
    key: column,
    header: IMPORT_COLUMN_DEFINITIONS[column][lang],
    width: column === 'name' ? 40 : 20,
    // Text for barcodes keeps leading zeros; the others get the right number format for typing.
    style: { numFmt: column === 'barcode' || column === 'packBarcode' ? '@' : column === 'unitPrice' ? '0.00' : '0' },
  }));
  const header = data.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0E7FF' } };
  header.alignment = { vertical: 'middle', horizontal: rtl ? 'right' : 'left' };

  const guide = workbook.addWorksheet(text.guide, { views: [{ rightToLeft: rtl }] });
  guide.columns = [{ width: 24 }, { width: 28 }, { width: 100 }];
  guide.addRow([text.title]).font = { bold: true, size: 14 };
  guide.addRow([]);
  const columnsHeader = guide.addRow(text.columnHeader);
  columnsHeader.font = { bold: true };
  for (const column of IMPORT_COLUMNS) {
    const definition = IMPORT_COLUMN_DEFINITIONS[column];
    guide.addRow([definition[lang], definition.required ? text.required : text.optional, text.meaning[column]]);
  }
  guide.addRow([]);
  for (const rule of text.rules) guide.addRow([rule]);
  guide.addRow([]);
  guide.addRow([text.example]).font = { bold: true };
  const exampleHeader = guide.addRow(IMPORT_COLUMNS.map((column) => IMPORT_COLUMN_DEFINITIONS[column][lang]));
  exampleHeader.font = { bold: true };
  const barcodeCell = guide.addRow([withCheckDigit('729000000001'), lang === 'he' ? 'חלב 3% 1 ליטר' : 'Milk 3% 1 L', 6.9, 24]);
  barcodeCell.getCell(1).numFmt = '@';
  const packRow = guide.addRow([
    withCheckDigit('729000000002'),
    lang === 'he' ? 'בירה 330 מ״ל' : 'Beer 330 ml',
    5.5,
    48,
    withCheckDigit('729000000003'),
    6,
  ]);
  packRow.getCell(1).numFmt = '@';
  packRow.getCell(5).numFmt = '@';

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
