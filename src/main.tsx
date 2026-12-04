import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { AuthProvider } from '@/services/AuthContext';
import ServerWakeNotice from '@/components/ServerWakeNotice';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <App />
      <ServerWakeNotice />
    </AuthProvider>
  </StrictMode>
);
