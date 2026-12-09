import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { loadDetector } from './detector';
import type { DetectedCode } from './detector';

/** How often a frame is decoded. ~9 fps is plenty for a barcode held still, and it keeps a phone cool. */
const FRAME_INTERVAL_MS = 110;

/**
 * Continuous scanning: while `active`, decode the video about nine times a second (never two decodes at once) and
 * hand every batch of codes to `onCodes`. `active` goes false while the action sheet is open or a request is running,
 * which is how the scanner "pauses". Decoding errors never stop the loop.
 */
export function useScanLoop(
  videoRef: RefObject<HTMLVideoElement | null>,
  active: boolean,
  onCodes: (codes: DetectedCode[]) => void,
): void {
  const handler = useRef(onCodes);
  useEffect(() => {
    handler.current = onCodes;
  });

  useEffect(() => {
    if (!active) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async (): Promise<void> => {
      let detector;
      try {
        detector = await loadDetector();
      } catch {
        return; // the decoder chunk could not load; the manual entry still works
      }
      const tick = async (): Promise<void> => {
        if (stopped) return;
        const video = videoRef.current;
        if (video && video.readyState >= 2 && video.videoWidth > 0) {
          try {
            const codes = await detector.detect(video);
            if (!stopped && codes.length > 0) handler.current(codes);
          } catch {
            // a frame that cannot be decoded is simply skipped
          }
        }
        if (!stopped) timer = setTimeout(() => void tick(), FRAME_INTERVAL_MS);
      };
      void tick();
    };
    void run();

    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, videoRef]);
}
