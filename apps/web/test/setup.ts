import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// `findBy*` / `waitFor` wait up to 1 s by default: too little for a lazily loaded page (the charts) while 20 test files run in parallel.
configure({ asyncUtilTimeout: 6000 });

// Vitest runs with globals off, so Testing Library cannot register its own cleanup.
afterEach(() => {
  cleanup();
});
