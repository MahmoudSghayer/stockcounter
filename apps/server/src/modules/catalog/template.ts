import ExcelJS from 'exceljs';
import type { Locale } from '@stockcounter/shared';

/**
 * The empty supplier-list template: ONE header row (barcode, name, unit of measure, price) on the first sheet, and a
 * short "how to fill it" sheet. The barcode and unit columns are formatted as TEXT so Excel keeps leading zeros and does
 * not turn "1/6" into the date 6 January.
 */

const HEADERS: Record<Locale, readonly string[]> = {
  he: ['ברקוד', 'שם', 'יח מדידה', 'מחיר'],
  en: ['Barcode', 'Name', 'Unit of measure', 'Price'],
};

const NOTES: Record<Locale, readonly string[]> = {
  he: [
    'איך ממלאים את התבנית',
    'ברקוד: חובה. ספרות בלבד (EAN-13 / UPC / EAN-8). ספרת הביקורת נבדקת.',
    'שם: חובה. שם המוצר כפי שיופיע בקטלוג.',
    'יח מדידה: לא חובה. בצורה 1/1, 1/6, 1/24 או 1/N. כל ערך אחר מתעלמים ממנו (נשאר ריק).',
    'מחיר: לא חובה. מחיר צרכן בשקלים, למשל 12.90.',
    'אפשר לשמור גם כ-CSV. הכותרות יכולות להיות בעברית, בערבית או באנגלית.',
  ],
  en: [
    'How to fill the template',
    'Barcode: required. Digits only (EAN-13 / UPC / EAN-8). The check digit is verified.',
    'Name: required. The product name as it should appear in the catalog.',
    'Unit of measure: optional. Written 1/1, 1/6, 1/24 or 1/N. Any other value is ignored (left empty).',
    'Price: optional. Consumer price in shekels, e.g. 12.90.',
    'You may save it as CSV too. Headers may be in Hebrew, Arabic or English.',
  ],
};

export async function buildCatalogTemplate(lang: Locale): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const rtl = lang === 'he';
  const sheet = workbook.addWorksheet(lang === 'he' ? 'קטלוג' : 'Catalog', { views: [{ rightToLeft: rtl, state: 'frozen', ySplit: 1 }] });
  sheet.columns = [
    { header: HEADERS[lang][0]!, key: 'barcode', width: 20, style: { numFmt: '@' } },
    { header: HEADERS[lang][1]!, key: 'name', width: 44 },
    { header: HEADERS[lang][2]!, key: 'unit', width: 16, style: { numFmt: '@' } },
    { header: HEADERS[lang][3]!, key: 'price', width: 12, style: { numFmt: '0.00' } },
  ];
  const header = sheet.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0E7FF' } };

  const notes = workbook.addWorksheet(lang === 'he' ? 'הסבר' : 'Notes', { views: [{ rightToLeft: rtl }] });
  notes.getColumn(1).width = 100;
  NOTES[lang].forEach((line, index) => {
    const row = notes.addRow([line]);
    if (index === 0) row.font = { bold: true, size: 14 };
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
