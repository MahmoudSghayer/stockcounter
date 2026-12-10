import { useEffect, useState } from 'react';
import type { NameSuggestion } from '@stockcounter/shared';
import { catalogApi } from './api';

/** Typing starts a search from this many characters (the sounds-like key needs at least two letters). */
export const SUGGEST_MIN_CHARS = 2;
/** The search waits this long after the last key press, so a fast typist sends one request, not one per letter. */
export const SUGGEST_DEBOUNCE_MS = 200;

/**
 * Name suggestions while the person types (catalog, earlier counts, reference data; Hebrew, Arabic and Latin spellings find
 * each other). Debounced, and an answer that arrives after the text changed again is dropped. Never throws: offline or a server
 * error simply shows no suggestions, the person can type the name as usual. The previous list stays until the next answer
 * arrives, so the list does not flicker between key presses.
 */
export function useNameSuggestions(text: string, enabled: boolean): NameSuggestion[] {
  return useNameSuggestionState(text, enabled).suggestions;
}

/** The same, and `pending`: the answer for the current text has not arrived yet (so "nothing found" is not shown too early). */
export function useNameSuggestionState(text: string, enabled: boolean): { suggestions: NameSuggestion[]; pending: boolean } {
  const [answer, setAnswer] = useState<{ query: string; suggestions: NameSuggestion[] }>({ query: '', suggestions: [] });
  const query = text.trim();
  const active = enabled && query.length >= SUGGEST_MIN_CHARS;

  useEffect(() => {
    if (!active) return undefined;
    let current = true;
    const timer = window.setTimeout(() => {
      catalogApi.suggest(query).then(
        (response) => {
          if (current) setAnswer({ query, suggestions: response.suggestions });
        },
        () => {
          if (current) setAnswer({ query, suggestions: [] });
        },
      );
    }, SUGGEST_DEBOUNCE_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [active, query]);

  return { suggestions: active ? answer.suggestions : [], pending: active && answer.query !== query };
}
