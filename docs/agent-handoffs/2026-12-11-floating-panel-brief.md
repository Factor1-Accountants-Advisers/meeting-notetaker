# UI brief — make the main window read as a floating panel

## Goal

The product owner's reference is a **floating, frameless, rounded panel** over the
desktop: no Windows title bar, no visible strip of chrome, soft rounded corners,
one clear primary action, and minimal surrounding content. The current window is a
standard Windows window (native minimize/maximize/close in a 40px Window Controls
Overlay strip) with an opaque card inside it. Chrome tweaks have not closed the gap.

Make the main Electron window *be* that panel.

## Required outcome

1. `frame: false`, `transparent: true`, `backgroundColor: '#00000000'` on the main
   window (Windows, Electron 33). Rounded corners on the panel itself (~16px radius).
2. No title strip. The 40px Window Controls Overlay goes away entirely, including
   `titleBarOverlay` and `setTitleBarOverlay`. Remove the now-dead theme plumbing
   rather than leaving it behind.
3. Dragging: the panel is draggable from its surface, with interactive controls
   marked `-webkit-app-region: no-drag`. Provide a way to move the window that does
   not require the user to find a 3cm invisible strip.
4. Window controls: the panel needs minimally-styled minimize and close affordances
   (lucide-react icons, 28px hit targets), placed where they do not compete with the
   card's own top-right controls. Close must do what the current close button does
   (hide to tray — see the existing `close` handler in `src/main/window.ts`); do not
   change quit semantics.
5. Keep BOTH themes working. The panel surface must be a real colour per theme, not
   a hardcoded black — transparency + `backdrop-filter` is optional, but if you use
   it, verify it degrades to an opaque surface when the filter is unsupported.
6. Restore contrast: the light theme currently reads washed out (`--page-bg: #f4f4f4`
   with translucent white cards). Fix the surface/token values so light and dark both
   have clear hierarchy. Do not reintroduce gradients or drop shadows on controls;
   a single outer shadow on the panel itself is acceptable.

## Constraints

- **Do not touch** recording, capture, pipeline, delivery, auth, or backend code.
- **Files you may edit**: `src/main/window.ts`, `src/renderer/src/components/shell/*`
  (AppShell, TopBar), `src/renderer/src/screens/HomeScreen.tsx`,
  `src/renderer/src/assets/index.css`, `src/renderer/src/components/ui/Card.tsx`.
  Add files under `src/renderer/src/components/shell/` if it helps.
- **Do not edit**: `App.tsx` beyond prop plumbing that the above changes force,
  `PreviewApp.tsx` beyond the same, any `scripts/verify-*`, any backend file.
- **No new runtime dependencies.** lucide-react and Tailwind only.
- Keep the app's design language: sentence case, font weights 400/500 only, tokens
  via Tailwind names (`bg-*`, `content-*`, `edge-*`), light + dark via the `.dark`
  class.
- The window auto-sizes to content height and is clamped 320–680px
  (`window:set-content-height` IPC in `src/main/window.ts`). Frameless windows must
  still respect that clamp, and `minWidth` 400 / `minHeight` 320 must survive.
- Do not run `npm run build`, `npm run package:*`, or launch the app. Do not commit.

## Known traps (learned the hard way)

- `ELECTRON_RUN_AS_NODE=1` is inherited by shells hosted in Electron apps; launching
  Electron then dies in the ESM loader. `scripts/launch-dev.cjs` strips it.
- A running dev app holds source files open on Windows; edits fail with a sharing
  violation (EIO / Win32 32) until it is stopped.
- `bg-transparent` and `bg-bg-primary` have equal specificity — overriding a Card
  fill by class order silently does nothing. That is why `Card` has a `variant`.
- Windows will not let us move or restyle its own glyphs inside the overlay; that is
  exactly why this brief removes the overlay instead of repositioning it.

## Acceptance

- `npx tsc --noEmit -p tsconfig.web.json --composite false` and the node config both
  pass.
- `npm run verify:ui-feedback` passes (no bare `animate-spin` outside
  `components/ui/Spinner.tsx`, boot screen intact, reduced-motion preserved).
- `npm run verify:email-notice`, `verify:invitee-cards`, `verify:failure-chips`,
  `verify:ad-hoc-attendees` still pass (they assert on App.tsx and HomeScreen).
- Dragging works from the panel body; minimize and close work; the window still
  auto-sizes; both themes render.
