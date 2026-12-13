import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

export function Card({
  children,
  className = '',
  variant = 'lift'
}: {
  children: ReactNode
  className?: string
  /**
   * `lift` is the default tinted surface. `flat` drops the fill and widens the
   * padding, for a card that *is* the panel surface — the Home capture card,
   * which fills the floating panel edge to edge. Kept as a variant rather than a
   * className override because `bg-transparent` and `bg-bg-primary` have equal
   * specificity, so which one wins would depend on stylesheet order.
   */
  variant?: 'lift' | 'flat'
}): JSX.Element {
  // `flat` has no padding of its own: the shell owns the gutter so every screen
  // — Home, Settings, Recording — is inset by the same amount.
  const surface = variant === 'flat' ? 'bg-transparent p-0' : 'bg-bg-primary p-3'
  return <section className={`rounded-card ${surface} ${className}`}>{children}</section>
}

/** 14px/500 card section header with a leading icon and an optional right slot. */
export function SectionHeader({
  icon: Icon,
  title,
  meta,
  right
}: {
  icon: LucideIcon
  title: string
  meta?: string
  right?: ReactNode
}): JSX.Element {
  return (
    <div className="mb-2.5 flex items-center justify-between text-[14px] font-medium text-content-primary">
      <span className="flex items-center gap-1.5">
        <Icon size={15} strokeWidth={1.75} />
        {title}
        {meta && <span className="font-normal text-content-tertiary">· {meta}</span>}
      </span>
      {right}
    </div>
  )
}
