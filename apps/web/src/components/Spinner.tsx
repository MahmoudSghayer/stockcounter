export function Spinner({ className = 'size-6' }: { className?: string }) {
  return (
    <svg
      className={`animate-spin text-indigo-600 dark:text-indigo-400 ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle className="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v4a4 4 0 0 0-4 4H4z" />
    </svg>
  );
}

/** Full-area centered spinner for route-level loading states. */
export function FullPageSpinner({ label }: { label?: string }) {
  return (
    <div className="flex min-h-dvh items-center justify-center" role="status" aria-live="polite">
      <Spinner className="size-10" />
      {label ? <span className="sr-only">{label}</span> : null}
    </div>
  );
}
