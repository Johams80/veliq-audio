import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initializeLibrary } from './state/library.store';
import { useUiStore } from './state/ui.store';
import { applyTheme } from './config/theme';
import './styles/tokens.css';
import './styles/global.css';

// Paint the saved theme before anything renders (no flash of the default palette on launch).
applyTheme(useUiStore.getState().theme);

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');
void initializeLibrary().then(() => {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
