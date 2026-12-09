import { HttpStatusError, httpGet, readTextLimited } from '../net/http.js';
import type { FetchLike } from '../net/http.js';

/**
 * robots.txt support: every importer asks the guard before it requests a page or file from a site that
 * serves a robots.txt. A missing robots.txt (4xx) allows everything; an unavailable one (5xx) stops the run.
 * The matching follows the usual rules: the most specific group for our product token, else `*`; the
 * longest matching pattern wins, `Allow` wins a tie; `*` and a trailing `$` work in patterns.
 */

export interface RobotsRules {
  isAllowed(pathWithQuery: string): boolean;
}

interface Rule {
  allow: boolean;
  pattern: RegExp;
  length: number;
}

function patternToRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

export const ALLOW_ALL: RobotsRules = { isAllowed: () => true };

export function parseRobots(text: string, agentToken = 'stockcounter'): RobotsRules {
  interface Group {
    agents: string[];
    rules: Rule[];
  }
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (current === null || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === 'allow' || field === 'disallow') && current !== null) {
      lastWasAgent = false;
      if (value !== '') current.rules.push({ allow: field === 'allow', pattern: patternToRegex(value), length: value.length });
    } else {
      lastWasAgent = false;
    }
  }
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && agentToken.includes(a)));
  const chosen = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'));
  const rules = chosen.flatMap((g) => g.rules);
  return {
    isAllowed(pathWithQuery) {
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!rule.pattern.test(pathWithQuery)) continue;
        if (best === null || rule.length > best.length || (rule.length === best.length && rule.allow)) best = rule;
      }
      return best === null || best.allow;
    },
  };
}

export interface RobotsGuard {
  /** Throws when robots.txt of the URL's site disallows it (or cannot be read). */
  assertAllowed(url: string): Promise<void>;
}

export function createRobotsGuard(fetchImpl: FetchLike, signal?: AbortSignal): RobotsGuard {
  const cache = new Map<string, Promise<RobotsRules>>();

  async function load(origin: string): Promise<RobotsRules> {
    const response = await httpGet(fetchImpl, `${origin}/robots.txt`, { timeoutMs: 15_000, signal });
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpStatusError(response.status, `${origin}/robots.txt`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return ALLOW_ALL; // no robots.txt: the site states no restrictions
    }
    return parseRobots(await readTextLimited(response, 512 * 1024));
  }

  return {
    async assertAllowed(url) {
      const parsed = new URL(url);
      let rules = cache.get(parsed.origin);
      if (rules === undefined) {
        rules = load(parsed.origin);
        cache.set(parsed.origin, rules);
        rules.catch(() => cache.delete(parsed.origin)); // do not cache a failure
      }
      if (!(await rules).isAllowed(`${parsed.pathname}${parsed.search}`)) {
        throw new Error(`robots.txt of ${parsed.host} does not allow ${parsed.pathname}`);
      }
    },
  };
}
