import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// Keeps the renderer's loading vocabulary singular.
//
// This is the /retro lesson from "the UI looks half-baked": the drift was never
// one bad component, it was nine people-shaped copies of the same spinner arc
// and three icon substitutions. A rule an agent can run beats a rule in a doc.
//
// Run with: npm run verify:ui-feedback

const ROOT = join(process.cwd(), 'src', 'renderer', 'src')
const SPINNER = 'components/ui/Spinner.tsx'
const SKELETON = 'components/ui/Skeleton.tsx'
const BOOT = 'components/shell/BootScreen.tsx'
const DELAYED = 'lib/useDelayedVisible.ts'

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, found)
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) found.push(full)
  }
  return found
}

const files = walk(ROOT).map((full) => ({
  // Normalise to forward slashes so these comparisons behave on Windows and CI.
  path: relative(ROOT, full).split(sep).join('/'),
  text: readFileSync(full, 'utf8')
}))

const find = (path: string): string => {
  const file = files.find((candidate) => candidate.path === path)
  assert.ok(file, `${path} is missing`)
  return file!.text
}

// ---- one spinner ------------------------------------------------------------
{
  const offenders = files
    .filter((file) => file.path !== SPINNER)
    .filter((file) => /animate-spin/.test(file.text))
    .map((file) => file.path)

  assert.deepEqual(
    offenders,
    [],
    `animate-spin belongs to ${SPINNER} only. Use <Spinner /> instead in: ${offenders.join(', ')}`
  )
}

// No hand-rolled arc, even if someone renames the animation class.
{
  const offenders = files
    .filter((file) => file.path !== SPINNER)
    .filter((file) => /border-t-brand-blue/.test(file.text))
    .map((file) => file.path)

  assert.deepEqual(offenders, [], `the spinner arc is defined once, in ${SPINNER}: ${offenders.join(', ')}`)
}

// ---- every loading surface respects reduced motion --------------------------
assert.match(find(SPINNER), /motion-reduce:animate-none/, 'Spinner must stop under prefers-reduced-motion')
assert.match(find(SKELETON), /motion-reduce:animate-none/, 'Skeleton must stop under prefers-reduced-motion')

// The two tones exist because a brand arc is invisible on a filled button, and
// a fixed light arc vanishes on the primary button in dark mode.
assert.match(find(SPINNER), /'inherit'/, 'Spinner needs a tone that follows the surrounding text colour')
assert.match(find(SPINNER), /border-current/, 'the inherited tone must use currentColor, not a hardcoded white')
assert.match(find(SPINNER), /aria-hidden=/, 'a decorative Spinner must be hidden from screen readers')

// ---- the first frame is branded ---------------------------------------------
{
  const app = find('App.tsx')
  assert.match(app, /<BootScreen \/>/, 'App.tsx must render BootScreen while auth is unresolved')
  assert.match(app, /import \{ BootScreen \}/, 'BootScreen must be imported, not inlined')
  assert.match(find(BOOT), /role="status"/, 'the boot screen must announce itself')
  assert.match(find(BOOT), /Meeting Notetaker/, 'the boot screen must show the product name')
}

// ---- patience threshold -----------------------------------------------------
{
  const delayed = find(DELAYED)
  const match = delayed.match(/LOADING_PATIENCE_MS = (\d+)/)
  assert.ok(match, 'LOADING_PATIENCE_MS must stay a literal so it can be reviewed')
  const ms = Number(match![1])
  assert.ok(ms >= 100 && ms <= 300, `LOADING_PATIENCE_MS should sit between 100 and 300ms, got ${ms}`)
  assert.match(delayed, /export function useDelayedVisible/, 'the hook must be exported for content-area loading')
}

// ---- report -----------------------------------------------------------------
console.log(`verify-ui-feedback: ok (${files.length} renderer files, one spinner, one skeleton)`)
