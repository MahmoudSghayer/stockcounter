import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NameSuggestion, ProductDto } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { SUGGEST_MIN_CHARS, useNameSuggestionState } from '../catalog/useNameSuggestions';

export interface NameSearchSheetProps {
  open: boolean;
  onClose: () => void;
  /** Products of the ACTIVE count whose name matches (the phone's own copy: works offline). */
  searchActive: (text: string) => ProductDto[];
  /** The product of the ACTIVE count that a barcode belongs to, or null. */
  findInCount: (barcode: string) => ProductDto | null;
  /** Units counted on this phone that the server has not confirmed yet (shown in the total). */
  pendingOf?: (productId: string) => number;
  /** No connection: only the active count is searched. */
  offline: boolean;
  /** A product that is already in the count: the quantity panel opens, as after a scan. */
  onPickProduct: (product: ProductDto) => void;
  /** A product that is only in the shop's catalog or an earlier count: the new-product form opens prefilled. */
  onPickOther: (suggestion: NameSuggestion, group: 'catalog' | 'past') => void;
  /** A barcode typed or scanned (a gun types into the box) instead of a name: handled like any other scan. */
  onBarcode: (barcode: string) => void;
}

/** Digits only, this long: a barcode read by a scanner gun that landed in the search box, not a name. */
const BARCODE_MIN_DIGITS = 6;

interface RowProps {
  name: string;
  unitLabel: string | null;
  barcode: string | null;
  /** Present for a product in the count: how many were counted. */
  count?: number;
  onPick: () => void;
  testId: string;
}

function Row({ name, unitLabel, barcode, count, onPick, testId }: RowProps) {
  const { t } = useTranslation('scanner');
  return (
    <li>
      <button
        type="button"
        onClick={onPick}
        data-testid={testId}
        className="flex min-h-16 w-full items-center justify-between gap-3 rounded-2xl bg-slate-50 px-4 py-3 text-start transition-colors hover:bg-slate-100 active:bg-slate-200 dark:bg-slate-800/60 dark:hover:bg-slate-800 dark:active:bg-slate-700"
      >
        <span className="min-w-0">
          <span dir="auto" className="block break-words text-lg font-bold leading-snug text-slate-900 dark:text-slate-50">
            {name}
          </span>
          <span className="mt-0.5 block text-sm text-slate-600 dark:text-slate-300">
            <bdi className="ltr-isolate">{unitLabel ? t('search.unit', { unit: unitLabel }) : t('search.noUnit')}</bdi>
            {' · '}
            {barcode ? <bdi className="ltr-isolate font-mono">{barcode}</bdi> : t('search.noBarcode')}
          </span>
        </span>
        <span className="shrink-0 text-end text-sm font-semibold text-slate-700 dark:text-slate-200">
          {count === undefined ? t('search.notInCount') : t('search.counted', { count })}
        </span>
      </button>
    </li>
  );
}

function Group({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  return (
    <section className="space-y-2" data-testid={testId}>
      <h3 className="text-sm font-bold uppercase tracking-wide text-indigo-700 dark:text-indigo-300">{title}</h3>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

/**
 * The scanner's search by name: type any part of a name in Hebrew, Arabic or Latin letters (rambo = ראמבו = رامبو). Results come
 * in this order: products already in the ACTIVE count, then the shop's own catalog, then products of earlier counts. Tapping a
 * product of the count opens the quantity panel; the others open the new-product form, prefilled, to be confirmed first.
 * Offline only the active count (the phone's copy) is searched. The box is a normal text field: a scanner gun that types into it
 * ends with Enter, and a long digits-only text is then taken as a barcode.
 */
export function NameSearchSheet(props: NameSearchSheetProps) {
  const { t } = useTranslation('scanner');
  return (
    <Sheet open={props.open} onClose={props.onClose} title={t('search.title')}>
      {props.open ? <Body {...props} /> : null}
    </Sheet>
  );
}

function Body({ searchActive, findInCount, pendingOf, offline, onPickProduct, onPickOther, onBarcode, onClose }: NameSearchSheetProps) {
  const { t } = useTranslation('scanner');
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // The Sheet moves focus to its own panel when it opens (effects of the parent run after the child's), so autoFocus would lose:
  // focus the box on the next tick instead, so the keyboard opens at once.
  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, []);
  const query = text.trim();
  const longEnough = query.length >= SUGGEST_MIN_CHARS;

  const inCount = useMemo(() => (longEnough ? searchActive(query) : []), [longEnough, query, searchActive]);
  const { suggestions, pending } = useNameSuggestionState(text, !offline);

  // Group the server's answers: a barcode that is already counted belongs to the first group; REFERENCE data is not the shop's own.
  const { count, catalog, past } = useMemo(() => {
    const countList = [...inCount];
    const seen = new Set(countList.map((product) => product.id));
    const catalogList: NameSuggestion[] = [];
    const pastList: NameSuggestion[] = [];
    for (const suggestion of suggestions) {
      if (suggestion.source === 'REFERENCE') continue;
      const known = suggestion.barcode ? findInCount(suggestion.barcode) : null;
      if (known) {
        if (!seen.has(known.id)) {
          seen.add(known.id);
          countList.push(known);
        }
        continue;
      }
      (suggestion.source === 'CATALOG' ? catalogList : pastList).push(suggestion);
    }
    return { count: countList, catalog: catalogList, past: pastList };
  }, [inCount, suggestions, findInCount]);

  const empty = count.length === 0 && catalog.length === 0 && past.length === 0;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const digits = query.replace(/\s+/g, '');
    if (/^\d+$/.test(digits) && digits.length >= BARCODE_MIN_DIGITS) {
      onClose();
      onBarcode(digits);
    }
  };

  return (
    <div className="space-y-4" data-testid="name-search">
      <form onSubmit={submit} noValidate className="space-y-2">
        <label htmlFor="name-search-input" className="block text-sm font-medium text-slate-700 dark:text-slate-200">
          {t('search.label')}
        </label>
        <div className="relative">
          <Icon name="search" className="pointer-events-none absolute start-3 top-1/2 size-6 -translate-y-1/2 text-slate-400" />
          <input
            id="name-search-input"
            value={text}
            onChange={(event) => setText(event.target.value)}
            // the soft keyboard is wanted here (a name is typed); the page's barcode field lets go of the focus while this sheet is open
            inputMode="search"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            ref={inputRef}
            dir="auto"
            placeholder={t('search.placeholder')}
            data-testid="name-search-input"
            className={`${inputClass} min-h-16 ps-12 text-xl`}
          />
        </div>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t('search.hint')}</p>
      </form>

      {offline ? (
        <p role="status" data-testid="name-search-offline" className="rounded-2xl bg-amber-50 p-3 text-sm font-semibold text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
          {t('search.offlineNote')}
        </p>
      ) : null}

      {!longEnough ? (
        query === '' ? null : <p className="text-sm text-slate-500 dark:text-slate-400">{t('search.tooShort')}</p>
      ) : (
        <div className="space-y-5" aria-live="polite">
          {count.length > 0 ? (
            <Group title={t('search.groups.count')} testId="name-search-count">
              {count.map((product) => (
                <Row
                  key={product.id}
                  testId="name-search-result-count"
                  name={product.name}
                  unitLabel={product.unitLabel}
                  barcode={product.primaryBarcode}
                  count={product.quantity + (pendingOf?.(product.id) ?? 0)}
                  onPick={() => onPickProduct(product)}
                />
              ))}
            </Group>
          ) : null}
          {catalog.length > 0 ? (
            <Group title={t('search.groups.catalog')} testId="name-search-catalog">
              {catalog.map((suggestion) => (
                <Row
                  key={`${suggestion.name}|${suggestion.barcode ?? ''}`}
                  testId="name-search-result-catalog"
                  name={suggestion.name}
                  unitLabel={suggestion.unitLabel}
                  barcode={suggestion.barcode}
                  onPick={() => onPickOther(suggestion, 'catalog')}
                />
              ))}
            </Group>
          ) : null}
          {past.length > 0 ? (
            <Group title={t('search.groups.past')} testId="name-search-past">
              {past.map((suggestion) => (
                <Row
                  key={`${suggestion.name}|${suggestion.barcode ?? ''}`}
                  testId="name-search-result-past"
                  name={suggestion.name}
                  unitLabel={suggestion.unitLabel}
                  barcode={suggestion.barcode}
                  onPick={() => onPickOther(suggestion, 'past')}
                />
              ))}
            </Group>
          ) : null}
          {empty ? (
            <p
              role="status"
              data-testid={pending ? 'name-search-searching' : 'name-search-none'}
              className="rounded-2xl bg-slate-100 p-4 text-center text-base font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              {pending ? t('search.searching') : t('search.none')}
            </p>
          ) : null}
        </div>
      )}

      <Button variant="ghost" fullWidth onClick={onClose}>
        {t('search.close')}
      </Button>
    </div>
  );
}
