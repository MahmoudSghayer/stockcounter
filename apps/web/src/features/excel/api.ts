import { DEVICE_ID_HEADER } from '@stockcounter/shared';
import type {
  ApiErrorBody,
  CommitImportInput,
  CommitImportResponse,
  CountSessionListResponse,
  ImportPreviewResponse,
  ImportRowsQuery,
  ImportRowsResponse,
  Locale,
} from '@stockcounter/shared';
import { useQuery } from '@tanstack/react-query';
import { ApiError, api } from '../../api/client';
import { getDeviceId, newClientOpId } from '../../api/deviceId';

/** Turn a failed fetch response into the app's `ApiError` (same shape as `api/client.ts`). */
async function toApiError(response: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> | undefined;
  try {
    body = (await response.json()) as Partial<ApiErrorBody>;
  } catch {
    body = undefined;
  }
  return new ApiError(response.status, body?.error?.code ?? 'UNKNOWN', body?.error?.message ?? `HTTP ${response.status}`, body?.error?.details);
}

/** Upload the workbook as multipart form data (the JSON client cannot). Returns the stored preview. */
export async function uploadWorkbook(file: File): Promise<ImportPreviewResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  let response: Response;
  try {
    response = await fetch('/api/excel/import/preview', {
      method: 'POST',
      body: form,
      credentials: 'same-origin',
      headers: { Accept: 'application/json', [DEVICE_ID_HEADER]: getDeviceId() },
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Network error');
  }
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as ImportPreviewResponse;
}

export function fetchImportRows(batchId: string, query: Partial<ImportRowsQuery>): Promise<ImportRowsResponse> {
  return api.get<ImportRowsResponse>(`/excel/import/${batchId}/rows`, query);
}

export function commitImport(batchId: string, decisions: Omit<CommitImportInput, 'clientOpId'>): Promise<CommitImportResponse> {
  return api.post<CommitImportResponse>(`/excel/import/${batchId}/commit`, { clientOpId: newClientOpId(), ...decisions });
}

export function cancelImport(batchId: string): Promise<unknown> {
  return api.delete(`/excel/import/${batchId}`);
}

/** The name the server suggests in `Content-Disposition` (plain or RFC 5987), or a fallback. */
export function fileNameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      // fall through to the plain name
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? fallback;
}

/** Download a file from `/api<path>` through an authenticated request and hand it to the browser. Returns its name. */
export async function downloadFile(path: string, query: Record<string, string | undefined>, fallbackName: string): Promise<string> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const qs = params.toString();
  let response: Response;
  try {
    response = await fetch(`/api${path}${qs ? `?${qs}` : ''}`, { credentials: 'same-origin', headers: { [DEVICE_ID_HEADER]: getDeviceId() } });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Network error');
  }
  if (!response.ok) throw await toApiError(response);
  const name = fileNameFromDisposition(response.headers.get('content-disposition'), fallbackName);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return name;
}

export function downloadTemplate(lang: Locale): Promise<string> {
  return downloadFile('/excel/import/template', { lang }, `stockcounter-import-template-${lang}.xlsx`);
}

export function downloadExport(countSessionId: string, lang: Locale): Promise<string> {
  return downloadFile('/excel/export', { countSessionId, lang }, 'stockcounter-export.xlsx');
}

/** The owner's printable count notebook (their own template, filled) of one session. */
export function downloadNotebook(countSessionId: string): Promise<string> {
  return downloadFile('/excel/export/template', { countSessionId }, 'ספירת מלאי 2026.xlsx');
}

/** Every session (the export picks one). 100 is the largest page the API serves; older ones are rarely exported. */
export function useExportSessions() {
  return useQuery({
    queryKey: ['count-sessions', 'export-list'],
    queryFn: () => api.get<CountSessionListResponse>('/count-sessions', { pageSize: 100 }),
  });
}
