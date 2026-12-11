import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

/**
 * Dev-only: serves the renderer in a plain browser with HMR.
 *
 * Why this exists: `npm run dev` / `dev:ui` / `dev:test` all build fine here but
 * the Electron main process then dies in its ESM loader
 * (`cjsPreparseModuleExports` → "Cannot read properties of undefined (reading
 * 'exports')") before any renderer code runs, so the app window never appears.
 * That failure predates the UI work — the main bundle is untouched by it.
 *
 * This mirrors the renderer half of electron.vite.config.ts so the real
 * components can be reviewed with hot reload. With `window.api` absent every
 * screen falls back to sample data, per docs/design-handoff.md — layout, motion
 * and loading states are faithfully rendered; IPC, capture and delivery are not.
 *
 *   npx vite --config scripts/vite-renderer-preview.config.mts
 */
export default defineConfig({
  // Must match `npm run dev:ui`: main.tsx only mounts PreviewApp when
  // import.meta.env.MODE === 'ui-preview', otherwise the real App mounts and
  // shows the sign-in screen with no IPC bridge.
  mode: 'ui-preview',
  root: resolve('src/renderer'),
  resolve: {
    alias: { '@renderer': resolve('src/renderer/src') }
  },
  plugins: [react()],
  // Vite's dependency cache would otherwise land in node_modules, which is not
  // always writable from a sandboxed shell.
  cacheDir: resolve('.vite-preview'),
  server: { port: 4173, strictPort: true }
})
