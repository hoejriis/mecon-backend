import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { AuthProvider } from './auth/AuthContext';
import { OfflineProvider } from './offline/OfflineContext';
import { DiscoveryProvider } from './discovery/DiscoveryContext';
import './styles/tokens.css';
import './styles/app.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <OfflineProvider>
          <DiscoveryProvider>
            <App />
          </DiscoveryProvider>
        </OfflineProvider>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
