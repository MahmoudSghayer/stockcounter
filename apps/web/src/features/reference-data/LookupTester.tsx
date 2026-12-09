import { useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { formatILS, isValidGtin } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Field } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';
import { referenceApi } from './api';

/** One suggestion with its source badge, the live/local flag, the attribution link and the price HINT. */
export function HitCard({ hit }: { hit: ReferenceHit }) {
  const { t, i18n } = useTranslation('reference-data');
  const locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  return (
    <li className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900" data-testid="hit">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="rounded-full bg-indigo-100 px-3 py-1 text-xs font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300"
          data-testid="hit-source"
        >
          {hit.attribution.label}
        </span>
        <span
          className={cn(
            'rounded-full px-3 py-1 text-xs font-semibold',
            hit.live ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
          )}
        >
          {hit.live ? t('test.live') : t('test.local')}
        </span>
      </div>
      <p className="mt-2 text-lg font-semibold text-slate-900 dark:text-slate-50">{hit.name}</p>
      <p className="ltr-isolate text-sm text-slate-500 dark:text-slate-400">{hit.gtin}</p>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        {hit.brand ? (
          <div>
            <dt className="text-slate-500 dark:text-slate-400">{t('test.brand')}</dt>
            <dd className="text-slate-900 dark:text-slate-100">{hit.brand}</dd>
          </div>
        ) : null}
        {hit.sizeText ? (
          <div>
            <dt className="text-slate-500 dark:text-slate-400">{t('test.size')}</dt>
            <dd className="text-slate-900 dark:text-slate-100">{hit.sizeText}</dd>
          </div>
        ) : null}
        {hit.retailPriceAgorot !== undefined ? (
          <div className="col-span-2">
            <dt className="text-slate-500 dark:text-slate-400">{t('test.priceHint')}</dt>
            <dd className="text-slate-900 dark:text-slate-100">
              <span className="ltr-isolate font-semibold">{formatILS(hit.retailPriceAgorot, locale)}</span>
              {hit.chainName ? ` · ${hit.chainName}` : ''}
            </dd>
          </div>
        ) : null}
      </dl>
      {hit.attribution.url ? (
        <a
          href={hit.attribution.url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-block text-sm text-indigo-700 underline dark:text-indigo-300"
        >
          {hit.attribution.label}
        </a>
      ) : null}
    </li>
  );
}

interface Outcome {
  query: string;
  hits: ReferenceHit[];
}

/** Test box: a barcode lookup (local, then live) and a name search. Both call the same `/api/reference` the scanner uses. */
export function LookupTester() {
  const { t } = useTranslation('reference-data');
  const errorMessage = useErrorMessage();
  const [barcode, setBarcode] = useState('');
  const [name, setName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const lookup = useMutation({
    mutationFn: (code: string) => referenceApi.lookup(code),
    onSuccess: (response, code) => setOutcome({ query: code, hits: response.hits }),
  });
  const search = useMutation({
    mutationFn: (text: string) => referenceApi.search(text, 10),
    onSuccess: (response, text) => setOutcome({ query: text, hits: response.hits }),
  });

  const submitBarcode = (event: FormEvent): void => {
    event.preventDefault();
    setOutcome(null);
    if (!isValidGtin(barcode)) {
      setFormError(t('test.invalidBarcode'));
      return;
    }
    setFormError(null);
    lookup.mutate(barcode.trim());
  };

  const submitName = (event: FormEvent): void => {
    event.preventDefault();
    setOutcome(null);
    if (name.trim().length < 2) {
      setFormError(t('test.tooShort'));
      return;
    }
    setFormError(null);
    search.mutate(name.trim());
  };

  const error = formError ?? (lookup.error ? errorMessage(lookup.error) : null) ?? (search.error ? errorMessage(search.error) : null);

  return (
    <section aria-labelledby="test-heading" className="mt-8">
      <h2 id="test-heading" className="text-xl font-bold text-slate-900 dark:text-slate-50">
        {t('test.heading')}
      </h2>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <form onSubmit={submitBarcode} className="flex items-end gap-2">
          <Field
            className="flex-1"
            label={t('test.barcodeLabel')}
            value={barcode}
            onChange={(event) => setBarcode(event.target.value)}
            placeholder={t('test.barcodePlaceholder')}
            inputMode="numeric"
            autoComplete="off"
            dir="ltr"
          />
          <Button type="submit" loading={lookup.isPending}>
            {t('test.lookup')}
          </Button>
        </form>
        <form onSubmit={submitName} className="flex items-end gap-2">
          <Field
            className="flex-1"
            label={t('test.nameLabel')}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('test.namePlaceholder')}
            autoComplete="off"
          />
          <Button type="submit" loading={search.isPending}>
            {t('test.search')}
          </Button>
        </form>
      </div>

      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}

      {outcome ? (
        <div className="mt-4" aria-live="polite">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {t('test.resultsFor', { query: outcome.query })}
          </p>
          {outcome.hits.length === 0 ? (
            <p className="mt-2 rounded-2xl border border-dashed border-slate-300 p-4 text-center text-slate-500 dark:border-slate-700 dark:text-slate-400">
              {t('test.noHits')}
            </p>
          ) : (
            <ul className="mt-2 grid gap-3 md:grid-cols-2">
              {outcome.hits.map((hit) => (
                <HitCard key={`${hit.gtin}-${hit.source}`} hit={hit} />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
