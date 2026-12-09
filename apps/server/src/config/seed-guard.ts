import type { AppConfig } from './env.js';

/**
 * The dev seed creates a well-known admin account with a password that lives in the repository, so it
 * must never run by accident against a real installation. It runs only when ALL hold:
 * - the caller passed `--dev` explicitly (`npm run db:seed -- --dev`),
 * - NODE_ENV is not `production`,
 * - TLS is not configured (an installation serving HTTPS to phones is a real deployment).
 * Returns the reason it must refuse, or `null` when it may proceed.
 */
export function seedGuardProblem(argv: readonly string[], config: Pick<AppConfig, 'nodeEnv' | 'tls'>): string | null {
  if (!argv.includes('--dev')) {
    return 'Pass --dev explicitly: `npm run db:seed -- --dev`. This script creates a well-known admin account and is for DEVELOPMENT only.';
  }
  if (config.nodeEnv === 'production') return 'Refusing to seed development data with NODE_ENV=production.';
  if (config.tls) return 'Refusing to seed development data: TLS is configured, so this looks like a real installation.';
  return null;
}
