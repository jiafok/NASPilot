/// <reference types="vite/client" />

/**
 * Build id injected by `vite.config.ts` (`define: { __APP_BUILD__ }`).
 *
 * Used as the service worker's registration version, so each deploy activates a
 * fresh shell cache instead of reusing a cache name that can never be evicted.
 */
declare const __APP_BUILD__: string;
