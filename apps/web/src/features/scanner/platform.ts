/**
 * Android Chrome (not Samsung Internet, Edge, Opera, Firefox...): the only browser with the
 * `chrome://flags/#unsafely-treat-insecure-origin-as-secure` switch that makes a plain-http address count as secure.
 */
export function isAndroidChrome(userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  return (
    /Android/i.test(userAgent) &&
    /Chrome\/\d+/.test(userAgent) &&
    !/EdgA|OPR\/|SamsungBrowser|Firefox|DuckDuckGo|UCBrowser|YaBrowser|Vivaldi|Brave/i.test(userAgent)
  );
}

/** Can the page open a LIVE camera? Needs a secure context (https, localhost, or an origin Chrome was told to trust). */
export function canUseLiveCamera(env: { isSecureContext: boolean; hasGetUserMedia: boolean }): boolean {
  return env.isSecureContext && env.hasGetUserMedia;
}
