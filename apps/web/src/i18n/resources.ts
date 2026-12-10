import enActivity from './en/activity.json';
import enAnalytics from './en/analytics.json';
import enAuth from './en/auth.json';
import enCatalog from './en/catalog.json';
import enCommon from './en/common.json';
import enComponents from './en/components.json';
import enDashboard from './en/dashboard.json';
import enExcel from './en/excel.json';
import enHelp from './en/help.json';
import enLive from './en/live.json';
import enProducts from './en/products.json';
import enReferenceData from './en/reference-data.json';
import enScanner from './en/scanner.json';
import enSessions from './en/sessions.json';
import enSettings from './en/settings.json';
import enUsers from './en/users.json';
import heActivity from './he/activity.json';
import heAnalytics from './he/analytics.json';
import heAuth from './he/auth.json';
import heCatalog from './he/catalog.json';
import heCommon from './he/common.json';
import heComponents from './he/components.json';
import heDashboard from './he/dashboard.json';
import heExcel from './he/excel.json';
import heHelp from './he/help.json';
import heLive from './he/live.json';
import heProducts from './he/products.json';
import heReferenceData from './he/reference-data.json';
import heScanner from './he/scanner.json';
import heSessions from './he/sessions.json';
import heSettings from './he/settings.json';
import heUsers from './he/users.json';

/**
 * ONE namespace per feature (plus `common` and `components` for shared UI). Each Wave 2 session
 * edits only its own `he/<feature>.json` and `en/<feature>.json`; this registry is already complete.
 * Hebrew is the source of truth for the key types (see i18next.d.ts), so add every key to BOTH files.
 */
export const resources = {
  he: {
    common: heCommon,
    components: heComponents,
    auth: heAuth,
    dashboard: heDashboard,
    scanner: heScanner,
    products: heProducts,
    catalog: heCatalog,
    sessions: heSessions,
    activity: heActivity,
    excel: heExcel,
    analytics: heAnalytics,
    live: heLive,
    'reference-data': heReferenceData,
    users: heUsers,
    settings: heSettings,
    help: heHelp,
  },
  en: {
    common: enCommon,
    components: enComponents,
    auth: enAuth,
    dashboard: enDashboard,
    scanner: enScanner,
    products: enProducts,
    catalog: enCatalog,
    sessions: enSessions,
    activity: enActivity,
    excel: enExcel,
    analytics: enAnalytics,
    live: enLive,
    'reference-data': enReferenceData,
    users: enUsers,
    settings: enSettings,
    help: enHelp,
  },
} as const;

export const defaultNS = 'common';
export const namespaces = Object.keys(resources.he) as Array<keyof typeof resources.he>;
export const supportedLanguages = ['he', 'en'] as const;
