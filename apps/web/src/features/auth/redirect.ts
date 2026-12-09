/** Where to go after login: the page the user was trying to open (if it is a local path), else the dashboard. */
export function postLoginTarget(from: unknown): string {
  if (typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') && !from.startsWith('/login')) {
    return from;
  }
  return '/';
}
