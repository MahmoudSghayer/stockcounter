import { useTranslation } from 'react-i18next';
import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';

const ODBL = 'https://opendatacommons.org/licenses/odbl/1-0/';
const CC_BY_SA = 'https://creativecommons.org/licenses/by-sa/3.0/';

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-indigo-700 underline dark:text-indigo-300">
      {children}
    </a>
  );
}

/** The attributions the sources require: ODbL (the Open Facts databases, BarcodeOfIsrael) and a source link for WizStore and UPCitemdb. */
export function Attributions() {
  const { t } = useTranslation('reference-data');
  return (
    <section aria-labelledby="attribution-heading" className="mt-8 rounded-2xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-900/60">
      <h2 id="attribution-heading" className="text-xl font-bold text-slate-900 dark:text-slate-50">
        {t('attribution.heading')}
      </h2>
      <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{t('attribution.intro')}</p>
      <ul className="mt-3 space-y-3 text-sm text-slate-800 dark:text-slate-200">
        <li>
          {t('attribution.priceFile')}
        </li>
        <li>
          {t('attribution.off')}{' '}
          <ExternalLink href={REFERENCE_ATTRIBUTIONS.OPEN_FOOD_FACTS.url ?? 'https://world.openfoodfacts.org'}>Open Food Facts</ExternalLink>{' · '}
          <ExternalLink href={ODBL}>{`${t('attribution.license')}: ODbL 1.0`}</ExternalLink>
        </li>
        <li>
          {t('attribution.openFacts')}{' '}
          {(['OPEN_PRODUCTS_FACTS', 'OPEN_BEAUTY_FACTS', 'OPEN_PET_FOOD_FACTS'] as const).map((source) => (
            <span key={source}>
              <ExternalLink href={REFERENCE_ATTRIBUTIONS[source].url ?? 'https://world.openfoodfacts.org'}>
                {REFERENCE_ATTRIBUTIONS[source].label.replace(' (ODbL)', '')}
              </ExternalLink>
              {' · '}
            </span>
          ))}
          <ExternalLink href={ODBL}>{`${t('attribution.license')}: ODbL 1.0`}</ExternalLink>
        </li>
        <li>
          {t('attribution.boi')}{' '}
          <ExternalLink href={REFERENCE_ATTRIBUTIONS.BARCODE_OF_ISRAEL.url ?? 'https://barcodeofisrael.co.il'}>BarcodeOfIsrael</ExternalLink>{' · '}
          <ExternalLink href={CC_BY_SA}>CC BY-SA 3.0</ExternalLink>
        </li>
        <li>
          <ExternalLink href={REFERENCE_ATTRIBUTIONS.WIZSTORE.url ?? 'https://wizstore.co.il'}>{t('attribution.wizstore')}</ExternalLink>
          {' - '}
          {t('attribution.wizstoreNote')}
        </li>
        <li>
          <ExternalLink href={REFERENCE_ATTRIBUTIONS.UPCITEMDB.url ?? 'https://www.upcitemdb.com'}>{t('attribution.upcitemdb')}</ExternalLink>
          {' - '}
          {t('attribution.upcitemdbNote')}
        </li>
      </ul>
    </section>
  );
}
