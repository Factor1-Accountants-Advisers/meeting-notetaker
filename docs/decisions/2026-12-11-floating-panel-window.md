# Floating panel window — supersedes the merged title bar

Date: 2026-12-11
Status: Accepted. Supersedes `2026-12-11-merged-window-chrome.md`.

## Context

The merged-strip approach removed the painted band, but the window still read as
a Windows window: a 40px strip reserved for native glyphs, an opaque rectangular
surface, and content inset inside it. The product owner's reference is a
different window archetype — a floating, rounded, translucent-looking panel over
the desktop with one primary action and no visible chrome. No amount of card
styling inside a native frame closes that gap, and the owner rejected it
explicitly.

## Decision

1. `frame: false`, `transparent: true`, `backgroundColor: '#00000000'`,
   `maximizable: false`, `fullscreenable: false`.
2. Delete the Window Controls Overlay entirely — `titleBarOverlay`,
   `setTitleBarOverlay`, the title-bar theme handler and the preload
   `setTitleBarTheme` bridge. Theme colour is now purely a renderer concern.
3. The renderer paints the panel: `#root` gets a 16px radius, a 1px edge, one
   outer shadow and an opaque per-theme fill, inset 8px inside the transparent
   window so the shadow is not clipped.
4. Native glyphs are replaced by `components/shell/WindowControls.tsx`:
   minimise and close, 28px targets, **top-left** so they do not stack with the
   capture card's Settings/avatar in the top-right.
5. Close sends `window:close`, which calls `BrowserWindow.close()` and therefore
   runs the existing handler — hide to tray, never quit. Quit semantics are
   unchanged.
6. Dragging: the panel body is a drag region, with buttons, inputs, menus and
   dialogs opted out; dragging is disabled while a menu or modal is open so an
   outside click still closes it.

## Consequences

- **Lost:** Windows 11 snap layouts, Aero snap, double-click-to-maximise, and
  maximise itself. `maximizable: false` is deliberate — there is no maximise
  affordance to reach it.
- **Gained:** the reference look, and full ownership of every pixel, including
  the panel's colour in both themes.
- `--page-bg` must stay opaque: with a transparent window, a translucent panel
  fill would show the desktop through the app.
- `PANEL_INSET` (AppShell) must equal `--panel-inset` (index.css). A mismatch
  clips the shadow or leaves a transparent gap at one edge.
- The panel is painted on `#root` rather than inside `AppShell`, because the boot,
  sign-in and enrolment screens render outside the shell and still need the same
  rounded surface.
- **Known gap:** sign-in and enrolment screens have no visible minimise/close
  buttons. They are draggable and Alt+F4 hides to tray, but a mouse-only user
  cannot minimise from those screens. Closing that means putting
  `WindowControls` into `LoginScreen` and the enrolment branch of `App.tsx`.
- The compact-window height IPC now adds the inset, the border and the top row;
  the 320/680px clamp and 400px minimum width are unchanged.
- `docs/design-handoff.md` describes the merged strip as current guidance and is
  now **stale**; it must be updated to this decision before the next UI task.
