// React entry point of the dashboard.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

import './styles/style.css';
import './styles/notices.css';
import './styles/mobile.css';
import './styles/rtl.css';
import './styles/language-picker.css';
import './styles/alerts.css';

const root = document.querySelector('#app');
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>);
