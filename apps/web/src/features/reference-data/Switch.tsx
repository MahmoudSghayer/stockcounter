import { cn } from '../../components/ui/cn';

/** An accessible on/off switch (role="switch"), 48px tall touch target, RTL-safe (the knob moves with `dir`). */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** Accessible name (also shown by screen readers). */
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="group inline-flex min-h-12 min-w-12 items-center justify-center rounded-xl disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span
        className={cn(
          'relative inline-block h-7 w-12 rounded-full transition-colors',
          checked ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-600',
        )}
      >
        <span
          className={cn(
            'absolute top-0.5 size-6 rounded-full bg-white shadow transition-all',
            checked ? 'end-0.5' : 'start-0.5',
          )}
        />
      </span>
    </button>
  );
}
