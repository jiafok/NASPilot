import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Capacitor } from '@capacitor/core'
import './i18n'
import './index.css'
import App from './App.tsx'

if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    // `?v=<build>` gives every build its own shell cache name; without it the
    // worker reused one `ef-shell-v3` forever and stale `index-<hash>.js`
    // bundles accumulated in Cache Storage.
    const version = typeof __APP_BUILD__ === 'string' ? __APP_BUILD__ : 'dev';
    navigator.serviceWorker.register(`/sw.js?v=${encodeURIComponent(version)}`, { updateViaCache: 'none' })
      .then((registration) => registration.update())
      .catch(() => undefined)
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
