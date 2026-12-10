import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatILS } from '@stockcounter/shared';
import type {
  Locale,
  ProductBarcodeDto,
  ProductDto,
  QuantityOperationResponse,
  VersionConflictDetails,
  WorkerCountSplit,
} from '@stockcounter/shared';
import { isApiError } from '../api/client';
import { newClientOpId } from '../api/deviceId';
import { productsApi } from '../api/products';
import type { QuantityRequest } from '../api/products';
import { useErrorMessage } from '../api/useErrorMessage';
import { Spinner } from './Spinner';
import { UnitPicker } from './UnitPicker';
import { Button } from './ui/Button';
import { Icon } from './ui/Icon';
import { Sheet } from './ui/Sheet';
import { inputClass } from './ui/Field';
import { cn } from './ui/cn';

/** `quick` is the scanner's panel (huge +1, a custom number, "More options"); `menu` is the classic list of actions. */
type Mode = 'quick' | 'menu' | 'add' | 'set' | 'correct';
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PartialBody = DistributiveOmit<QuantityRequest, 'clientOpId' | 'method'>;
type ConflictState = { details: VersionConflictDetails; pending: PartialBody };

/** What a count that was kept on the phone (no connection, or older counts still waiting) answers instead of a server reply. */
export interface QueuedQuantityResult {
  queued: true;
  /** The product with the optimistic total (last known quantity + this phone's unconfirmed units). */
  product: ProductDto;
  qtyDelta: number;
}

/** The scanner's offline mode for the sheet. Absent (product pages): the sheet behaves exactly as before. */
export interface QuantityQueue {
  /** No connection: Set / Correct are disabled (they need the current version) and the count is kept on the phone. */
  offline: boolean;
  /** Units counted on this phone that the server has not confirmed yet: added to the shown total, marked as pending. */
  pendingDelta: number;
}

export interface QuantityActionSheetProps {
  open: boolean;
  /** The product snapshot (with `version` and `barcodes`). Newer snapshots pushed in later (real-time) replace it. */
  product: ProductDto | null;
  /** The barcode that was scanned/typed: a linked PACK barcode makes "Add 1" add one pack (+N units). */
  scannedBarcode?: string | undefined;
  /** How the count was entered (recorded in the audit log). Defaults to MANUAL. */
  method?: 'CAMERA' | 'MANUAL';
  onClose: () => void;
  /** Called with the server's answer after a successful change (the sheet then closes itself). */
  onApplied?: (result: QuantityOperationResponse) => void;
  /** Called when the count was kept on the phone instead (see `QueuedQuantityResult`); the sheet then closes itself. */
  onQueued?: (result: QueuedQuantityResult) => void;
  /** Offline-aware counting (the scanner). ADD/REMOVE bodies then carry `countedAt`, the moment of the tap. */
  queue?: QuantityQueue;
  /** Override the transport (tests, the offline queue). Default: POST /api/products/:id/quantity. */
  submit?: (productId: string, body: QuantityRequest) => Promise<QuantityOperationResponse | QueuedQuantityResult>;
  /**
   * The scanner's panel: opens straight on a huge "+1" (a pack barcode: "+1 pack (N units)"), a custom number with big
   * -/+ steppers and an "Add" button, and "Set counted" / "Correct" under "More options". Nothing is added without a tap.
   * Default false: the classic menu (product pages).
   */
  quick?: boolean;
  /**
   * Double-count warning (the scanner's panel): what the other workers and this worker counted of the product so far.
   * Only shown when somebody else counted it; it never blocks the count. Absent = not known (offline without data): no note.
   */
  workerNote?: WorkerCountSplit | undefined;
}

function parseCount(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,7}$/.test(trimmed)) return null;
  return Number(trimmed);
}

function Stepper({
  id,
  label,
  value,
  onChange,
  disabled,
  large = false,
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  /** Bigger targets for the scanner panel (a thumb, one hand, a warehouse). */
  large?: boolean;
  placeholder?: string;
}) {
  const { t } = useTranslation('components');
  const bump = (delta: number) => onChange(String(Math.max(0, (parseCount(value) ?? 0) + delta)));
  const stepClass = cn(
    'inline-flex shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-800 active:bg-slate-200 dark:bg-slate-800 dark:text-slate-100',
    large ? 'size-16' : 'size-14',
  );
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
        {label}
      </label>
      <div className="flex items-stretch gap-2">
        <button type="button" onClick={() => bump(-1)} disabled={disabled} aria-label={t('quantity.decrease')} className={stepClass}>
          <Icon name="minus" className={large ? 'size-8' : undefined} />
        </button>
        <input
          id={id}
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value.replace(/[^\d]/g, ''))}
          className={cn(inputClass, 'text-center font-bold tabular', large ? 'min-h-16 text-3xl' : 'min-h-14 text-2xl')}
          dir="ltr"
        />
        <button type="button" onClick={() => bump(1)} disabled={disabled} aria-label={t('quantity.increase')} className={stepClass}>
          <Icon name="plus" className={large ? 'size-8' : undefined} />
        </button>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-sm text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className="ltr-isolate text-end font-semibold tabular">{children}</dd>
    </div>
  );
}

/**
 * The action sheet shown after a barcode scan or from a product page: Add 1 / Add N / Set counted /
 * Correct (with a reason). Linked packs get "packs + singles" inputs; the SERVER computes the units.
 * Every attempt carries a `clientOpId` (kept across network retries, so a retry can never double-apply),
 * and a 409 conflict on Set/Correct asks "still set it to Z?".
 *
 * The body is mounted only while open (keyed by product), so its state starts fresh on every open.
 */
export function QuantityActionSheet(props: QuantityActionSheetProps) {
  const { open, product } = props;
  if (!open || !product) return null;
  return <QuantityActionSheetBody key={product.id} {...props} product={product} />;
}

function QuantityActionSheetBody({
  product,
  scannedBarcode,
  method = 'MANUAL',
  onClose,
  onApplied,
  onQueued,
  queue,
  submit = productsApi.applyQuantity,
  quick = false,
  workerNote,
}: Omit<QuantityActionSheetProps, 'open' | 'product'> & { product: ProductDto }) {
  const { t, i18n } = useTranslation('components');
  const errorMessage = useErrorMessage();
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';

  const initialPack = product.barcodes.find((b) => b.barcode === scannedBarcode && b.unitsPerScan > 1)?.barcode ?? null;
  // A fresher copy learned from the server (409/422 answers) wins over an older prop; a newer prop wins over it.
  const [override, setOverride] = useState<ProductDto | null>(null);
  const current = override && override.version > product.version ? override : product;

  const home: Mode = quick ? 'quick' : 'menu'; // where "Back" and "Keep the current quantity" return to
  const [mode, setMode] = useState<Mode>(home);
  const [quickText, setQuickText] = useState(''); // the custom number of the quick panel (packs for a pack barcode, else units)
  const [moreOpen, setMoreOpen] = useState(false);
  const [amountText, setAmountText] = useState('1');
  const [packsText, setPacksText] = useState('0');
  const [singlesText, setSinglesText] = useState('0');
  const [packBarcode, setPackBarcode] = useState<string | null>(initialPack);
  const [quantityText, setQuantityText] = useState(String(product.quantity));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const opIdRef = useRef(newClientOpId());
  // The moment of the tap, fixed with the operation id: a resend of the same operation carries the same body.
  const countedAtRef = useRef<string | null>(null);
  const renewOp = (): void => {
    opIdRef.current = newClientOpId();
    countedAtRef.current = null;
  };
  const offline = queue?.offline ?? false;
  const pendingDelta = queue?.pendingDelta ?? 0;
  const unitOpIdRef = useRef(newClientOpId());
  const [unitChoice, setUnitChoice] = useState<string | null>(null);

  const packLinks = useMemo<ProductBarcodeDto[]>(() => current.barcodes.filter((b) => b.unitsPerScan > 1), [current]);
  const scannedPack = useMemo(
    () => packLinks.find((b) => b.barcode === scannedBarcode) ?? null,
    [packLinks, scannedBarcode],
  );
  const usesPacks = packLinks.length > 0;
  const selectedPack = packLinks.find((b) => b.barcode === packBarcode) ?? scannedPack ?? packLinks[0] ?? null;

  const money = (agorot: number) => formatILS(agorot, locale);
  /** The total the worker sees: the last known quantity + this phone's counts that are still waiting to be sent. */
  const shownQuantity = current.quantity + pendingDelta;

  /** Units the user typed (packs × N + singles, or a plain amount). `null` = not a valid number yet. */
  const parseUnits = (): { units: number; fields: Record<string, unknown> } | null => {
    if (usesPacks && selectedPack) {
      const packs = parseCount(packsText || '0');
      const singles = parseCount(singlesText || '0');
      if (packs === null || singles === null) return null;
      return { units: packs * selectedPack.unitsPerScan + singles, fields: { packs, singles, barcodeUsed: selectedPack.barcode } };
    }
    const value = parseCount(mode === 'add' ? amountText : quantityText);
    if (value === null) return null;
    return { units: value, fields: mode === 'add' ? { amount: value } : { quantity: value } };
  };

  const send = async (partial: PartialBody): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      let countedAt: { countedAt?: string } = {};
      if (queue && (partial.op === 'ADD' || partial.op === 'REMOVE')) {
        countedAtRef.current ??= new Date().toISOString();
        countedAt = { countedAt: countedAtRef.current };
      }
      const body = { ...partial, ...countedAt, clientOpId: opIdRef.current, method } as QuantityRequest;
      const result = await submit(current.id, body);
      renewOp();
      if ('queued' in result) {
        onQueued?.(result);
        onClose();
        return;
      }
      setOverride(result.product);
      onApplied?.(result);
      onClose();
    } catch (err) {
      if (isApiError(err, 'VERSION_CONFLICT')) {
        renewOp();
        setConflict({ details: err.details as VersionConflictDetails, pending: partial });
      } else if (isApiError(err, 'NEGATIVE_QUANTITY')) {
        renewOp();
        const details = err.details as { current?: ProductDto } | undefined;
        if (details?.current) setOverride(details.current);
        setError(t('quantity.errors.negative', { quantity: details?.current?.quantity ?? current.quantity }));
      } else {
        // A network failure keeps the same clientOpId, so retrying the same tap is safe.
        if (!isApiError(err, 'NETWORK')) renewOp();
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  // The scanner's panel asks ONCE for the unit of measure of a product that has none, before its first count.
  const needsUnit = quick && mode === 'quick' && current.unitLabel === null && !offline; // naming the unit needs the server
  const saveUnit = async (): Promise<void> => {
    const unit = unitChoice?.trim() ?? '';
    if (unit === '') return setError(t('quantity.unit.required'));
    setBusy(true);
    setError(null);
    try {
      const result = await productsApi.update(current.id, { clientOpId: unitOpIdRef.current, expectedVersion: current.version, unitLabel: unit });
      unitOpIdRef.current = newClientOpId();
      setOverride(result.product);
    } catch (err) {
      if (isApiError(err, 'VERSION_CONFLICT')) {
        unitOpIdRef.current = newClientOpId();
        setOverride((err.details as VersionConflictDetails).current);
        setError(t('quantity.unit.changed'));
      } else {
        if (!isApiError(err, 'NETWORK')) unitOpIdRef.current = newClientOpId();
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const addOne = () => {
    if (scannedPack) void send({ op: 'ADD', packs: 1, barcodeUsed: scannedPack.barcode });
    else void send({ op: 'ADD', amount: 1 });
  };

  // The quick panel's custom number: packs when a PACK barcode was scanned (the pack contract: send `packs`, never `amount`),
  // else plain units. `null` = not a number yet.
  const quickValue = parseCount(quickText || '0');
  const quickUnits = quickValue === null ? null : scannedPack ? quickValue * scannedPack.unitsPerScan : quickValue;
  const addCustom = () => {
    if (quickValue === null) return setError(t('quantity.errors.invalidNumber'));
    if (quickValue < 1) return setError(t('quantity.errors.amountRequired'));
    if (scannedPack) void send({ op: 'ADD', packs: quickValue, barcodeUsed: scannedPack.barcode });
    else void send({ op: 'ADD', amount: quickValue });
  };

  // Enter on the scanner's panel = "+1" (or "Add" when a custom number is typed): scan, Enter, scan, Enter, without touching the
  // screen. An Enter that comes right after other keys is a barcode scanner's suffix, not a person: it is ignored, so a scan can
  // never count by accident.
  const enterReady = quick && mode === 'quick' && !conflict && !needsUnit && !busy;
  useEffect(() => {
    if (!enterReady) return undefined;
    let lastOtherKeyAt = -Infinity;
    const onKey = (event: KeyboardEvent): void => {
      const at = performance.now();
      if (event.key !== 'Enter') {
        lastOtherKeyAt = at;
        return;
      }
      const target = event.target;
      if (event.repeat || at - lastOtherKeyAt < 100) return;
      if (target instanceof HTMLElement && ['TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      event.preventDefault();
      if (quickText.trim() !== '') addCustom();
      else addOne();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const applyAddRemove = (op: 'ADD' | 'REMOVE') => {
    const parsed = parseUnits();
    if (!parsed) return setError(t('quantity.errors.invalidNumber'));
    if (parsed.units < 1) return setError(t('quantity.errors.amountRequired'));
    void send({ op, ...parsed.fields });
  };

  const applySetOrCorrect = (op: 'SET' | 'CORRECT') => {
    const parsed = parseUnits();
    if (!parsed) return setError(t('quantity.errors.invalidNumber'));
    if (op === 'CORRECT' && !reason.trim()) return setError(t('quantity.errors.reasonRequired'));
    void send({
      op,
      ...parsed.fields,
      expectedVersion: current.version,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    } as PartialBody);
  };

  const pendingTarget = conflict ? String((conflict.pending as { quantity?: number }).quantity ?? '') : '';

  const confirmConflict = () => {
    if (!conflict) return;
    const { details, pending } = conflict;
    setOverride(details.current);
    setConflict(null);
    void send({ ...pending, expectedVersion: details.current.version } as PartialBody);
  };

  const preview = (() => {
    const parsed = parseUnits();
    if (!parsed) return null;
    if (mode === 'add') return shownQuantity + parsed.units;
    if (mode === 'set' || mode === 'correct') return parsed.units;
    return null;
  })();

  const title =
    needsUnit ? t('quantity.unit.title') : mode === 'add' ? t('quantity.addTitle') : mode === 'set' ? t('quantity.setTitle') : mode === 'correct' ? t('quantity.correctTitle') : current.name; // menu and quick: the product's name

  const unitsFields = (idPrefix: string, label: string) =>
    usesPacks && selectedPack ? (
      <div className="space-y-3">
        {packLinks.length > 1 ? (
          <div>
            <label htmlFor={`${idPrefix}-pack`} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
              {t('quantity.packBarcode')}
            </label>
            <select
              id={`${idPrefix}-pack`}
              value={selectedPack.barcode}
              onChange={(e) => setPackBarcode(e.target.value)}
              className={inputClass}
            >
              {packLinks.map((b) => (
                <option key={b.id} value={b.barcode}>
                  {t('quantity.packOption', { label: b.label ?? t('quantity.packLabelDefault'), count: b.unitsPerScan })}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('quantity.unitsInPack', { count: selectedPack.unitsPerScan })}</p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Stepper id={`${idPrefix}-packs`} label={t('quantity.packs')} value={packsText} onChange={setPacksText} disabled={busy} />
          <Stepper id={`${idPrefix}-singles`} label={t('quantity.singles')} value={singlesText} onChange={setSinglesText} disabled={busy} />
        </div>
      </div>
    ) : (
      <Stepper
        id={`${idPrefix}-units`}
        label={label}
        value={mode === 'add' ? amountText : quantityText}
        onChange={mode === 'add' ? setAmountText : setQuantityText}
        disabled={busy}
      />
    );

  return (
    <Sheet open onClose={onClose} title={title}>
      <div className="space-y-5">
        <dl className="space-y-1.5 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
          <Row label={t('quantity.barcode')}>{current.primaryBarcode}</Row>
          <Row label={t('quantity.current')}>
            <span className="text-2xl">{shownQuantity}</span>
            {pendingDelta !== 0 ? (
              <span className="ms-2 text-sm font-semibold text-amber-600 dark:text-amber-400" data-testid="pending-marker">
                {t('quantity.pending', { delta: pendingDelta > 0 ? `+${pendingDelta}` : String(pendingDelta) })}
              </span>
            ) : null}
          </Row>
          <Row label={t('quantity.unitPrice')}>{money(current.unitPriceAgorot)}</Row>
          <Row label={t('quantity.totalValue')}>{money(shownQuantity * current.unitPriceAgorot)}</Row>
        </dl>

        {scannedPack ? (
          <p className="flex items-center gap-2 rounded-xl bg-indigo-50 px-3 py-2 text-sm font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
            <Icon name="scanner" className="size-5" />
            {t('quantity.scannedPack', { label: scannedPack.label ?? t('quantity.packLabelDefault'), count: scannedPack.unitsPerScan })}
          </p>
        ) : null}

        {conflict ? (
          <div role="alertdialog" aria-labelledby="qty-conflict-title" className="space-y-3 rounded-2xl border-2 border-amber-400 bg-amber-50 p-4 dark:border-amber-500 dark:bg-amber-950/50">
            <h3 id="qty-conflict-title" className="font-bold text-amber-900 dark:text-amber-200">
              {t('quantity.conflict.title')}
            </h3>
            <p className="text-amber-900 dark:text-amber-100">
              {conflict.details.lastChange
                ? t('quantity.conflict.message', {
                    name: conflict.details.lastChange.displayName,
                    quantity: conflict.details.current.quantity,
                    time: new Date(conflict.details.lastChange.at).toLocaleTimeString(locale === 'he' ? 'he-IL' : 'en-GB', {
                      hour: '2-digit',
                      minute: '2-digit',
                    }),
                  })
                : t('quantity.conflict.messageUnknown', { quantity: conflict.details.current.quantity })}
            </p>
            <p className="font-semibold text-amber-900 dark:text-amber-100">{t('quantity.conflict.question', { target: pendingTarget })}</p>
            <div className="grid gap-2">
              <Button size="lg" onClick={confirmConflict} loading={busy}>
                {t('quantity.conflict.confirm', { target: pendingTarget })}
              </Button>
              <Button
                size="lg"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setOverride(conflict.details.current);
                  setQuantityText(String(conflict.details.current.quantity));
                  setConflict(null);
                  setMode(home);
                }}
              >
                {t('quantity.conflict.useCurrent', { quantity: conflict.details.current.quantity })}
              </Button>
            </div>
          </div>
        ) : needsUnit ? (
          <div className="space-y-4" data-testid="unit-gate">
            <p className="font-semibold text-slate-800 dark:text-slate-100">{current.name}</p>
            <p className="text-sm text-slate-600 dark:text-slate-300">{t('quantity.unit.body')}</p>
            <UnitPicker value={unitChoice} onChange={setUnitChoice} disabled={busy} />
            <Button size="lg" fullWidth onClick={() => void saveUnit()} loading={busy} disabled={!unitChoice?.trim()} data-testid="unit-confirm">
              {t('quantity.unit.confirm')}
            </Button>
          </div>
        ) : mode === 'quick' ? (
          <div className="space-y-5" data-testid="quick-panel">
            {offline ? (
              <p role="status" data-testid="offline-banner" className="rounded-2xl bg-amber-50 p-3 text-sm font-semibold text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
                {t('quantity.offline.banner')}
              </p>
            ) : null}
            {/* Somebody else already counted this product: a note, never a block. Their count and the worker's own stay separate. */}
            {workerNote && workerNote.others.length > 0 ? (
              <div role="status" data-testid="double-count-note" className="space-y-1 rounded-2xl border-2 border-amber-400 bg-amber-50 p-3 text-amber-900 dark:border-amber-500 dark:bg-amber-950/50 dark:text-amber-100">
                <p className="flex items-start gap-2 text-base font-extrabold">
                  <Icon name="alert" className="mt-0.5 size-5 shrink-0" />
                  <span dir="auto">
                    {workerNote.others.length === 1
                      ? t('quantity.double.one', { name: workerNote.others[0]!.name, count: workerNote.others[0]!.quantity })
                      : t('quantity.double.many', { list: workerNote.others.map((o) => `${o.name} ${o.quantity}`).join(' · ') })}
                  </span>
                </p>
                <p className="text-sm font-semibold" data-testid="double-count-mine">
                  {t('quantity.double.mine', { count: workerNote.mine + pendingDelta })}
                </p>
              </div>
            ) : null}
            {/* One tap = +1 (a pack barcode: +1 pack). Nothing is added until this is tapped. */}
            <button
              type="button"
              onClick={addOne}
              disabled={busy}
              data-testid="quick-plus-one"
              className="flex min-h-32 w-full select-none items-center justify-center gap-3 rounded-3xl bg-emerald-600 px-4 text-center font-extrabold leading-tight text-white shadow-lg transition-colors hover:bg-emerald-700 active:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-70"
            >
              {busy ? <Spinner className="size-10 text-white" /> : null}
              <span className={scannedPack ? 'text-3xl' : 'text-6xl'}>
                {scannedPack ? t('quantity.quick.plusPack', { count: scannedPack.unitsPerScan }) : t('quantity.quick.plusOne')}
              </span>
            </button>

            <div className="space-y-3 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
              <Stepper
                id="quick-custom"
                label={scannedPack ? t('quantity.quick.packsToAdd') : t('quantity.quick.otherAmount')}
                value={quickText}
                onChange={setQuickText}
                disabled={busy}
                large
                placeholder="0"
              />
              {quickUnits !== null && quickUnits > 0 ? (
                <p className="text-center text-sm font-semibold text-slate-700 dark:text-slate-200" data-testid="quick-preview">
                  {scannedPack
                    ? t('quantity.quick.previewPack', { packs: quickValue, units: quickUnits, total: shownQuantity + quickUnits })
                    : t('quantity.quick.previewUnits', { total: shownQuantity + quickUnits })}
                </p>
              ) : null}
              <Button size="lg" fullWidth onClick={addCustom} loading={busy} disabled={quickUnits === null || quickUnits < 1} data-testid="quick-add">
                <Icon name="plus" />
                {t('quantity.add')}
              </Button>
            </div>

            <Button variant="ghost" fullWidth onClick={() => setMoreOpen((open) => !open)} aria-expanded={moreOpen} disabled={busy}>
              {t('quantity.quick.more')}
            </Button>
            {moreOpen ? (
              <div className="grid gap-3">
                <Button
                  size="lg"
                  variant="secondary"
                  onClick={() => { setError(null); setQuantityText(String(current.quantity)); setMode('set'); }}
                  disabled={busy || offline}
                >
                  {t('quantity.set')}
                </Button>
                <Button
                  size="lg"
                  variant="secondary"
                  onClick={() => { setError(null); setQuantityText(String(current.quantity)); setMode('correct'); }}
                  disabled={busy || offline}
                >
                  {t('quantity.correct')}
                </Button>
                {offline ? (
                  <p data-testid="offline-online-only" className="text-center text-sm text-slate-600 dark:text-slate-300">
                    {t('quantity.offline.onlineOnly')}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : mode === 'menu' ? (
          <div className="grid gap-3">
            <Button size="lg" onClick={addOne} loading={busy}>
              <Icon name="plus" />
              {scannedPack ? t('quantity.add1Pack', { count: scannedPack.unitsPerScan }) : t('quantity.add1')}
            </Button>
            <Button size="lg" variant="secondary" onClick={() => { setError(null); setMode('add'); }} disabled={busy}>
              {t('quantity.addN')}
            </Button>
            <Button
              size="lg"
              variant="secondary"
              onClick={() => { setError(null); setQuantityText(String(current.quantity)); setMode('set'); }}
              disabled={busy || offline}
            >
              {t('quantity.set')}
            </Button>
            <Button
              size="lg"
              variant="secondary"
              onClick={() => { setError(null); setQuantityText(String(current.quantity)); setMode('correct'); }}
              disabled={busy || offline}
            >
              {t('quantity.correct')}
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            {mode === 'add' ? unitsFields('add', t('quantity.amount')) : unitsFields(mode, t('quantity.newQuantity'))}

            {mode === 'correct' || mode === 'set' ? (
              <div>
                <label htmlFor="qty-reason" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
                  {t('quantity.reason')}
                </label>
                <textarea
                  id="qty-reason"
                  rows={2}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder={t('quantity.reasonPlaceholder')}
                  disabled={busy}
                  className={cn(inputClass, 'py-3')}
                />
              </div>
            ) : null}

            {preview !== null ? (
              <p className="text-center text-sm font-medium text-slate-600 dark:text-slate-300">{t('quantity.preview', { count: preview })}</p>
            ) : null}

            {mode === 'add' ? (
              <div className="grid grid-cols-2 gap-3">
                <Button size="lg" onClick={() => applyAddRemove('ADD')} loading={busy}>
                  <Icon name="plus" />
                  {t('quantity.add')}
                </Button>
                <Button size="lg" variant="secondary" onClick={() => applyAddRemove('REMOVE')} disabled={busy}>
                  <Icon name="minus" />
                  {t('quantity.remove')}
                </Button>
              </div>
            ) : (
              <Button size="lg" fullWidth loading={busy} disabled={offline} onClick={() => applySetOrCorrect(mode === 'set' ? 'SET' : 'CORRECT')}>
                {mode === 'set'
                  ? t('quantity.applySet', { count: parseUnits()?.units ?? 0 })
                  : t('quantity.applyCorrect', { count: parseUnits()?.units ?? 0 })}
              </Button>
            )}
            {offline && mode !== 'add' ? (
              <p data-testid="offline-online-only" className="text-center text-sm text-slate-600 dark:text-slate-300">
                {t('quantity.offline.onlineOnly')}
              </p>
            ) : null}
            <Button variant="ghost" fullWidth disabled={busy} onClick={() => { setError(null); setMode(home); }}>
              {t('quantity.back')}
            </Button>
          </div>
        )}

        {error ? (
          <p role="alert" className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
            <Icon name="alert" className="mt-0.5 size-5 shrink-0" />
            <span>{error}</span>
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}
