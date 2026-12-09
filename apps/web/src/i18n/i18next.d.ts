import 'i18next';
import type { defaultNS, resources } from './resources';

// Typed keys: `t('quantity.add')` is checked against the Hebrew resources.
declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: typeof defaultNS;
    resources: (typeof resources)['he'];
  }
}
