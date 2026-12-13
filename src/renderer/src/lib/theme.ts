import { useEffect, useState } from 'react'

export type Theme = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'mn.theme'

function initialTheme(): Theme {
  const saved = localStorage.getItem(STORAGE_KEY) as Theme | null
  if (saved === 'system' || saved === 'light' || saved === 'dark') return saved
  return 'system'
}

function systemPrefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void } {
  const [theme, setTheme] = useState<Theme>(initialTheme)

  useEffect(() => {
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const dark = theme === 'dark' || (theme === 'system' && systemPrefersDark())
      root.classList.toggle('dark', dark)
      // The panel paints its own surface from CSS variables, and the window is
      // frameless and transparent, so there are no native title-bar glyphs left
      // to recolour — the old setTitleBarTheme bridge was removed with the
      // overlay (docs/decisions/2026-12-11-floating-panel-window.md).
    }

    apply()
    localStorage.setItem(STORAGE_KEY, theme)
    if (theme === 'system') media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])

  return { theme, setTheme }
}
