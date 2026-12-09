import { SCAN_FORMATS } from '@stockcounter/shared';
import type { ScanFormat } from '@stockcounter/shared';

export interface DetectedCode {
  text: string;
  format: ScanFormat;
}

export interface CodeDetector {
  detect(video: HTMLVideoElement): Promise<DetectedCode[]>;
}

let loading: Promise<CodeDetector> | null = null;

/**
 * The barcode decoder: the `barcode-detector` ponyfill (ZXing-C++ compiled to WebAssembly).
 * The `.wasm` file is bundled by Vite and served from OUR origin (`?url` import), so scanning works offline and
 * the page never contacts a CDN (the production CSP is `connect-src 'self'`). Loaded on first use, once.
 */
export function loadDetector(): Promise<CodeDetector> {
  loading ??= (async () => {
    const [{ BarcodeDetector, setZXingModuleOverrides }, wasm] = await Promise.all([
      import('barcode-detector/ponyfill'),
      import('zxing-wasm/reader/zxing_reader.wasm?url'),
    ]);
    setZXingModuleOverrides({
      locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasm.default : prefix + path),
    });
    const detector = new BarcodeDetector({ formats: [...SCAN_FORMATS] });
    const detect = async (video: HTMLVideoElement): Promise<DetectedCode[]> =>
      (await detector.detect(video)).flatMap((code) =>
        (SCAN_FORMATS as readonly string[]).includes(code.format) && code.rawValue
          ? [{ text: code.rawValue, format: code.format as ScanFormat }]
          : [],
      );
    return { detect };
  })().catch((error: unknown) => {
    loading = null; // allow a retry (e.g. the chunk failed to load once)
    throw error;
  });
  return loading;
}
