import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../features/auth/AuthContext';
import { createRealtimeClient } from './socket';
import type { ConnectionState } from './types';

const ConnectionContext = createContext<ConnectionState>('disconnected');

/** Opens the Socket.IO connection while the user is logged in and keeps the query cache in sync. */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const queryClient = useQueryClient();
  const [state, setState] = useState<ConnectionState>('disconnected');

  useEffect(() => {
    if (status !== 'authenticated') return undefined;
    const client = createRealtimeClient(queryClient, setState);
    client.connect();
    return () => client.disconnect();
  }, [status, queryClient]);

  return <ConnectionContext.Provider value={state}>{children}</ConnectionContext.Provider>;
}

export function useConnectionState(): ConnectionState {
  return useContext(ConnectionContext);
}
