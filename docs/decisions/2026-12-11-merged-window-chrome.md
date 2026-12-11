# Merged window chrome — the title bar stops being a toolbar

Date: 2026-12-11
Status: Accepted

## Context

The compact window shipped with an integrated 40px title bar: brand on the
left, live recording status in the centre, Settings and the user avatar on the
right, with Windows' own minimise/maximise/close glyphs drawn into the same
strip by the Window Controls Overlay (WCO).

It read as a toolbar band rather than a window edge. Two reasons:

1. The overlay painted its own fill — `#2f2f2f` over a `#181818` canvas
   (`#e8e8e9` over `#ffffff` in light) — so the top of the window was a visible
   second surface.
2. Three clusters competed in 40px: brand, status, and two controls, with the
   native glyphs pushed into a reserved area on the right.

Windows draws the WCO glyphs itself. Electron exposes only `color`,
`symbolColor` and `height` (`Electron.TitleBarOverlay`): there is no position,
no size, and no custom glyph. "Move those three buttons" is therefore not
available at any cost short of abandoning the overlay entirely.

## Decision

1. Set the overlay fill to the resolved canvas colour, so the strip stops
   painting a band. Native glyphs and their symbol colour are unchanged.
2. Move the app's own controls out of the strip: Settings and the avatar now
   live in a quiet right-aligned shell footer, present on every screen.
3. Keep the strip for exactly two things: the drag region, and live recording
   or processing status.
4. Keep `titleBarStyle: 'hidden'` with `titleBarOverlay`; do **not** move to
   `frame: false`.

## Consequences

- The window reads as borderless without losing Win11 snap layouts, Aero snap,
  double-click-to-maximise, Alt+F4 or Alt+Space, all of which depend on the
  native frame and its buttons.
- A 40px strip remains at the top of the window and remains non-content area.
  Hiding it completely would require `frame: false` and hand-drawn controls.
- The footer adds ~36px of chrome at the bottom. `AppShell` measures it and adds
  its height to the compact-window IPC call, so auto-sizing stays exact; adding
  a footer-height guess to `setCompactWindowHeight` would silently clip content.
- Settings is now reachable from every screen via the footer, so the title bar
  no longer needs a home affordance. `onOpenHome` was removed from `TopBar`.
- Window colour and symbol colour must still follow the resolved theme; the
  overlay fill is now derived from the same `windowBackground()` helper as the
  window itself, so the two cannot drift.
- `docs/design-handoff.md` §Layout system and the component inventory were
  updated in the same change; they are the source of truth for the next agent.

## Rejected alternatives

- **Merge only, leave controls in place (option 1).** Cheapest, but keeps three
  clusters in 40px and leaves a dead band at the top.
- **Fully frameless with hand-drawn controls (option 3).** Gets the floating
  look, but loses native snap/maximise behaviour and requires reimplementing
  drag, double-click-to-maximise and keyboard affordances — a larger
  accessibility surface than the visual gain justified.
- **Floating recording HUD** (a separate small always-on-top window, as in the
  reference). Not rejected on merit — it is a different feature and is not
  blocked by this decision.
