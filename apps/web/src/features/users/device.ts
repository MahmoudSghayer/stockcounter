export interface DeviceInfo {
  browser: string | null;
  os: string | null;
}

/**
 * A short, human label for a login session's User-Agent: "Chrome on Windows", "Safari on iPhone". Brand names are not
 * translated. Anything unrecognised comes back as `null`, and the screen then shows a translated "Unknown device".
 */
export function describeDevice(userAgent: string | null | undefined): DeviceInfo {
  const ua = userAgent ?? '';
  let os: string | null = null;
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser: string | null = null;
  if (/Edg(e|A|iOS)?\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser\//i.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  return { browser, os };
}

/** The first characters of the (informational) device id, enough to tell two devices apart. */
export function shortDeviceId(deviceId: string | null | undefined): string | null {
  return deviceId ? deviceId.slice(0, 8) : null;
}
