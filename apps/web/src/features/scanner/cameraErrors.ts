/** Why the camera is not working, as far as the browser tells us. Each kind has its own help text and next step. */
export type CameraErrorKind =
  /** The page is not a secure context (plain http): browsers refuse the camera. Fix: HTTPS + the trusted certificate. */
  | 'insecure'
  /** The person (or the phone's settings) said no to the camera permission. */
  | 'denied'
  /** No camera on this device, or the chosen one is gone. */
  | 'no-camera'
  /** The camera exists but another app or tab is using it. */
  | 'busy'
  /** The browser has no camera API at all. */
  | 'unsupported'
  | 'unknown';

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';
}

/** Map the error `getUserMedia` threw to a kind. `secure` = `window.isSecureContext`. */
export function classifyCameraError(error: unknown, secure: boolean): CameraErrorKind {
  switch (errorName(error)) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'denied';
    case 'SecurityError':
      // Chrome reports an insecure page as SecurityError; on a secure page it means a policy blocked the camera.
      return secure ? 'denied' : 'insecure';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'no-camera';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'busy';
    case 'TypeError':
      return 'unsupported';
    default:
      return 'unknown';
  }
}

/** Check BEFORE asking for the camera: an insecure page never gets a permission prompt. */
export function cameraPrecheck(env: { isSecureContext: boolean; hasGetUserMedia: boolean }): CameraErrorKind | null {
  if (!env.isSecureContext) return 'insecure';
  if (!env.hasGetUserMedia) return 'unsupported';
  return null;
}

/** Errors that mean "stop asking" (retrying with other constraints cannot help). */
export function isFatalCameraError(kind: CameraErrorKind): boolean {
  return kind === 'denied' || kind === 'insecure' || kind === 'busy' || kind === 'unsupported';
}
