import React from 'react';
import ReactDOM from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import './styles/theme.css';
import { App } from './App';

const rootEl = document.getElementById('root');
if (!rootEl) {
  const report = (window as unknown as { __DUDU_REPORT_BOOT_ERROR__?: (msg: string) => void })
    .__DUDU_REPORT_BOOT_ERROR__;
  report?.('Missing #root mount container');
} else {
  try {
    ReactDOM.createRoot(rootEl).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  } catch (err) {
    const report = (window as unknown as { __DUDU_REPORT_BOOT_ERROR__?: (msg: string) => void })
      .__DUDU_REPORT_BOOT_ERROR__;
    report?.(err instanceof Error ? err.stack || err.message : String(err));
  }
}
