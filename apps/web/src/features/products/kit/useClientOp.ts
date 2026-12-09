import { useRef } from 'react';
import { newClientOpId } from '../../../api/deviceId';

/**
 * Idempotency keys for one mutation button. The server binds a `clientOpId` to the exact request body, so:
 * - a retry of the SAME request after a network failure must reuse the id (it can never apply twice), and
 * - a different request (the user edited the form) or a finished one must get a fresh id.
 *
 *   const op = useClientOp();
 *   const clientOpId = op.idFor(JSON.stringify(payload));   // before sending
 *   op.settle();                                            // after success or a definitive (non-network) error
 */
export function useClientOp() {
  const ref = useRef<{ key: string; id: string } | null>(null);
  return {
    idFor(key: string): string {
      if (ref.current?.key === key) return ref.current.id;
      const id = newClientOpId();
      ref.current = { key, id };
      return id;
    },
    settle(): void {
      ref.current = null;
    },
  };
}
