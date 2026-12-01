import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import AuthGate from './AuthGate.jsx';
import OSBoundary from '@opentin-os-ui/OSBoundary.jsx';
import { OS_MODE, getApiActivitySnapshot, subscribeToApiActivity } from './api.js';
import { brand } from './brand.js';
import './App.css';
import './Opentin.css';
import '@opentin-os-ui/OSChrome.css';
import '@opentin-os-ui/PathworksTheme.css';

if (OS_MODE) {
  document.title = 'Inventory · OpenTin OS';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#050a13');
  const icon = document.querySelector('link[rel="icon"]');
  if (icon) { icon.href = '/opentin-logo.png'; icon.type = 'image/png'; }
}

function GlobalActivityIndicator() {
  const isActive = useSyncExternalStore(subscribeToApiActivity, getApiActivitySnapshot, () => false);
  if (!isActive) return null;

  return (
    <div className="global-activity-indicator" role="status" aria-live="polite">
      <span className="global-activity-spinner" aria-hidden="true" />
      <span className="sr-only">{OS_MODE ? 'OpenTin OS' : brand.productName} is working</span>
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <OSBoundary current="inventory">
      <GlobalActivityIndicator />
      <AuthGate><App /></AuthGate>
    </OSBoundary>
  </React.StrictMode>,
);
