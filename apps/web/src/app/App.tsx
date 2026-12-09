import { useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { AuthProvider } from '../features/auth/AuthContext';
import { OfflineProvider } from '../offline/OfflineProvider';
import { RealtimeProvider } from '../realtime/RealtimeProvider';
import { createQueryClient } from './queryClient';
import { AppRoutes } from './router';
import { ThemeProvider } from './theme';

export function App() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <BrowserRouter>
          <AuthProvider>
            <RealtimeProvider>
              <OfflineProvider>
                <AppRoutes />
              </OfflineProvider>
            </RealtimeProvider>
          </AuthProvider>
        </BrowserRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
