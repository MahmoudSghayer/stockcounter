import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { cameraPrecheck, classifyCameraError, isFatalCameraError } from './cameraErrors';
import type { CameraErrorKind } from './cameraErrors';

const DEVICE_KEY = 'sc.scanner.deviceId';

function readSavedDevice(): string | null {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}

function saveDevice(deviceId: string | null): void {
  try {
    if (deviceId) localStorage.setItem(DEVICE_KEY, deviceId);
    else localStorage.removeItem(DEVICE_KEY);
  } catch {
    // private mode: the choice just is not remembered
  }
}

export type CameraStatus = 'idle' | 'starting' | 'ready' | 'error';

export interface CameraState {
  status: CameraStatus;
  error: CameraErrorKind | null;
  devices: MediaDeviceInfo[];
  deviceId: string | null;
  torchSupported: boolean;
  torchOn: boolean;
}

export interface CameraControls extends CameraState {
  /** (Re)start the camera, e.g. from the "try again" button. */
  start: () => void;
  switchCamera: () => void;
  toggleTorch: () => void;
}

const INITIAL: CameraState = { status: 'idle', error: null, devices: [], deviceId: null, torchSupported: false, torchOn: false };

type TorchConstraint = MediaTrackConstraintSet & { torch?: boolean };
type TorchCapabilities = MediaTrackCapabilities & { torch?: boolean };

/**
 * The phone's camera in the given <video>: rear camera first, a switcher over all cameras, a torch where the browser
 * offers one, and a classified error (insecure page, permission denied, no camera, camera busy) when it fails.
 * The stream is released when the page is hidden, the tab goes to the background or the component unmounts.
 */
export function useCamera(videoRef: RefObject<HTMLVideoElement | null>, enabled: boolean): CameraControls {
  const [state, setState] = useState<CameraState>(INITIAL);
  const streamRef = useRef<MediaStream | null>(null);
  const deviceRef = useRef<string | null>(null);
  const alive = useRef(true);
  const openToken = useRef(0);
  const devicesRef = useRef<MediaDeviceInfo[]>([]);
  const torchRef = useRef(false);

  const release = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    const video = videoRef.current;
    if (video) video.srcObject = null;
  }, [videoRef]);

  const fail = useCallback((error: CameraErrorKind) => {
    setState((s) => ({ ...s, status: 'error', error, torchSupported: false, torchOn: false }));
  }, []);

  const open = useCallback(
    async (preferredId: string | null): Promise<void> => {
      const early = cameraPrecheck({
        isSecureContext: window.isSecureContext,
        hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function',
      });
      if (early) {
        fail(early);
        return;
      }
      const token = ++openToken.current;
      release();
      setState((s) => ({ ...s, status: 'starting', error: null, torchOn: false }));

      const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
      const attempts: MediaStreamConstraints[] = preferredId
        ? [
            { video: { ...base, deviceId: { exact: preferredId } }, audio: false },
            { video: { ...base, facingMode: { ideal: 'environment' } }, audio: false },
          ]
        : [{ video: { ...base, facingMode: { ideal: 'environment' } }, audio: false }, { video: true, audio: false }];

      let stream: MediaStream | null = null;
      let lastError: unknown;
      for (const constraints of attempts) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          break;
        } catch (error) {
          lastError = error;
          if (isFatalCameraError(classifyCameraError(error, window.isSecureContext))) break;
        }
      }
      // A newer open() (or an unmount) happened while we waited: this stream is not wanted any more.
      if (!alive.current || token !== openToken.current) {
        stream?.getTracks().forEach((track) => track.stop());
        return;
      }
      if (!stream) {
        fail(classifyCameraError(lastError, window.isSecureContext));
        return;
      }

      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        video.muted = true;
        video.setAttribute('playsinline', 'true');
        try {
          await video.play();
        } catch (error) {
          // play() is interrupted when a newer stream replaces this one: not a camera problem
          if (!(error instanceof DOMException && error.name === 'AbortError')) {
            fail('unknown');
            return;
          }
        }
      }
      if (!alive.current || token !== openToken.current) return;

      const track = stream.getVideoTracks()[0];
      const capabilities: TorchCapabilities | undefined = track?.getCapabilities?.();
      // Device labels and ids are only available after the permission was granted: list them now.
      const devices = await navigator.mediaDevices
        .enumerateDevices()
        .then((all) => all.filter((d) => d.kind === 'videoinput'))
        .catch((): MediaDeviceInfo[] => []);
      if (!alive.current || token !== openToken.current) return;
      const activeId = track?.getSettings().deviceId ?? preferredId ?? null;
      deviceRef.current = activeId;
      devicesRef.current = devices;
      torchRef.current = false;
      setState({ status: 'ready', error: null, devices, deviceId: activeId, torchSupported: Boolean(capabilities?.torch), torchOn: false });
    },
    [fail, release, videoRef],
  );

  useEffect(() => {
    alive.current = true;
    if (!enabled) return undefined;
    // Deferred one tick: StrictMode's immediate unmount/mount cycle then starts the camera only once.
    const timer = setTimeout(() => void open(readSavedDevice()), 0);
    const onVisibility = (): void => {
      if (document.hidden) {
        release();
        setState((s) => (s.status === 'ready' || s.status === 'starting' ? { ...s, status: 'idle', torchOn: false } : s));
      } else {
        void open(deviceRef.current ?? readSavedDevice());
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      alive.current = false;
      openToken.current += 1;
      release();
    };
  }, [enabled, open, release]);

  const start = useCallback(() => {
    void open(deviceRef.current ?? readSavedDevice());
  }, [open]);

  const switchCamera = useCallback(() => {
    const devices = devicesRef.current;
    if (devices.length < 2) return;
    const index = devices.findIndex((d) => d.deviceId === deviceRef.current);
    const next = devices[(index + 1) % devices.length];
    if (!next) return;
    saveDevice(next.deviceId);
    void open(next.deviceId);
  }, [open]);

  const toggleTorch = useCallback(() => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const on = !torchRef.current;
    track
      .applyConstraints({ advanced: [{ torch: on } as TorchConstraint] })
      .then(() => {
        torchRef.current = on;
        setState((s) => ({ ...s, torchOn: on }));
      })
      .catch(() => {
        torchRef.current = false;
        setState((s) => ({ ...s, torchSupported: false, torchOn: false }));
      });
  }, []);

  return { ...state, start, switchCamera, toggleTorch };
}
