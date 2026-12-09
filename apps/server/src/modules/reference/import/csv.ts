/**
 * Minimal CSV reader (RFC 4180): quoted fields, doubled quotes, commas/newlines inside quotes, CRLF, a
 * UTF-8 byte-order mark. Used for the BarcodeOfIsrael community export (a few hundred KB), so it works
 * on a whole string; the big Open Food Facts file is read line by line elsewhere.
 */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const endField = (): void => {
    row.push(field);
    field = '';
  };
  const endRow = (): void => {
    endField();
    if (row.length > 1 || (row[0] ?? '') !== '') rows.push(row); // skip blank lines
    row = [];
  };
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      endField();
    } else if (ch === '\n') {
      endRow();
    } else if (ch === '\r') {
      if (text[i + 1] !== '\n') endRow();
    } else {
      field += ch;
    }
    i += 1;
  }
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

/** Rows as objects keyed by the header row. Short rows get empty strings; extra cells are ignored. */
export function parseCsvObjects(input: string): Array<Record<string, string>> {
  const [header, ...rows] = parseCsv(input);
  if (header === undefined) return [];
  const names = header.map((name) => name.trim());
  return rows.map((cells) => {
    const record: Record<string, string> = {};
    names.forEach((name, index) => {
      if (name !== '') record[name] = (cells[index] ?? '').trim();
    });
    return record;
  });
}
