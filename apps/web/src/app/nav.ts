import type { Role } from '@stockcounter/shared';

/**
 * The navigation items in display order: the 9 of SPEC §14 plus `reference-data` (owner amendment
 * 2026-12-07, admin only). Each routes to `features/<id>/` and owns the i18n namespace of the same name.
 */
export const NAV_IDS = [
  'dashboard',
  'scanner',
  'products',
  'catalog',
  'sessions',
  'activity',
  'excel',
  'analytics',
  'live',
  'reference-data',
  'users',
  'settings',
] as const;
export type NavId = (typeof NAV_IDS)[number];

export interface NavItem {
  id: NavId;
  /** Route path. Pages own everything below it (`/products/*`). */
  path: string;
  /** Hidden from (and blocked for) users that are not ADMIN. */
  adminOnly: boolean;
  /** Shown in the mobile bottom tab bar; everything else lives in the "More" sheet. */
  tab: boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { id: 'dashboard', path: '/', adminOnly: false, tab: true },
  { id: 'scanner', path: '/scanner', adminOnly: false, tab: true },
  { id: 'products', path: '/products', adminOnly: false, tab: true },
  // The shop's own product list: workers scan and add products, admins also import supplier lists and delete.
  { id: 'catalog', path: '/catalog', adminOnly: false, tab: false },
  { id: 'sessions', path: '/sessions', adminOnly: false, tab: true },
  // The full activity log and Excel import/export are admin-only (a Worker sees their OWN recent actions on the dashboard).
  { id: 'activity', path: '/activity', adminOnly: true, tab: false },
  { id: 'excel', path: '/excel', adminOnly: true, tab: false },
  { id: 'analytics', path: '/analytics', adminOnly: true, tab: false },
  { id: 'live', path: '/live', adminOnly: true, tab: false },
  { id: 'reference-data', path: '/reference-data', adminOnly: true, tab: false },
  { id: 'users', path: '/users', adminOnly: true, tab: false },
  { id: 'settings', path: '/settings', adminOnly: true, tab: false },
];

export function visibleNavItems(role: Role | undefined): NavItem[] {
  return NAV_ITEMS.filter((item) => !item.adminOnly || role === 'ADMIN');
}
