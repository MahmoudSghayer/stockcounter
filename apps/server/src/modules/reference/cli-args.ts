import { STORED_REFERENCE_SOURCES, storedReferenceSourceSchema } from '@stockcounter/shared';
import type { StoredReferenceSource } from '@stockcounter/shared';

/** The order a first fill runs in: the quick, useful ones first, the 1.5 GB dump last. GS1 is only a slot. */
export const FIRST_SYNC_ORDER: readonly StoredReferenceSource[] = STORED_REFERENCE_SOURCES.filter((source) => source !== 'GS1');

export type CliCommand = 'sync' | 'lookup' | 'search' | 'status';

export interface CliOptions {
  command: CliCommand;
  /** Sources named with `--source` (or after `sync`); empty = the first-sync order. */
  sources: StoredReferenceSource[];
  /** Positional words after the command that are not sources (barcodes for `lookup`, text for `search`). */
  rest: string[];
  /** Switch a named source on first (it is switched on automatically when a sync is asked for it by name). */
  enable: boolean;
  /** Start a source whose status says RUNNING (a leftover of a dead run). */
  force: boolean;
  /** Read only the first N MB of the Open Food Facts export (a quick test, marks the run partial). */
  offSampleMb: number | null;
}

export const USAGE = [
  'Usage: npm run reference:sync -- [--source <id>]... [--force] [--off-sample-mb=N]',
  '       npm run reference:lookup -- <barcode>...        (local table, then the live sources)',
  '       npm run reference:cli -- search <text> [limit] | status',
  `Sources (default: ${FIRST_SYNC_ORDER.join(', ')}): ${STORED_REFERENCE_SOURCES.join(' ')}`,
].join('\n');

/** Parse `process.argv.slice(2)` of the reference CLI. Throws an `Error` with a readable message. */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  const [first, ...args] = argv;
  const command: string = first ?? 'status';
  if (command !== 'sync' && command !== 'lookup' && command !== 'search' && command !== 'status') {
    throw new Error(`Unknown command "${command}"\n${USAGE}`);
  }
  const options: CliOptions = { command, sources: [], rest: [], enable: false, force: false, offSampleMb: null };

  const addSource = (raw: string | undefined): void => {
    const parsed = storedReferenceSourceSchema.safeParse((raw ?? '').toUpperCase());
    if (!parsed.success) throw new Error(`Unknown source "${raw ?? ''}"\n${USAGE}`);
    if (!options.sources.includes(parsed.data)) options.sources.push(parsed.data);
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--source' || arg === '-s') {
      addSource(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--source=')) {
      addSource(arg.slice('--source='.length));
    } else if (arg === '--enable') {
      options.enable = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg.startsWith('--off-sample-mb=')) {
      const mb = Number(arg.slice('--off-sample-mb='.length));
      if (!Number.isFinite(mb) || mb <= 0) throw new Error(`--off-sample-mb needs a positive number\n${USAGE}`);
      options.offSampleMb = mb;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}"\n${USAGE}`);
    } else if (command === 'sync' && (STORED_REFERENCE_SOURCES as readonly string[]).includes(arg.toUpperCase())) {
      addSource(arg); // `sync PRICE_FILE` (older form) still works
    } else {
      options.rest.push(arg);
    }
  }
  if (command === 'sync' && options.rest.length > 0) throw new Error(`Unexpected argument "${options.rest[0] ?? ''}"\n${USAGE}`);
  return options;
}
