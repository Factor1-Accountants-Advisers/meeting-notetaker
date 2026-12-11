import { toneClasses, type Tone } from './tones'

export interface Person {
  initials: string
  tone: Tone
}

/**
 * Initials for a signed-in user's avatar. Tolerates a missing or sparse name so
 * the shell never renders an empty circle.
 */
export function initialsOf(userName: string | undefined): string {
  const parts = (userName ?? '').split(' ').filter(Boolean)
  const letters = parts.slice(0, 2).map((part) => part[0])
  return letters.length > 0 ? letters.join('').toUpperCase() : '?'
}

export function Avatar({
  initials,
  tone,
  stacked = false
}: Person & { stacked?: boolean }): JSX.Element {
  return (
    <span
      className={`flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-full text-[10px] font-medium ${toneClasses[tone]} ${
        stacked ? 'border-[1.5px] border-bg-primary' : ''
      }`}
    >
      {initials}
    </span>
  )
}

/** Overlapping avatar row; collapses overflow into a +N chip. */
export function AvatarStack({ people, max = 2 }: { people: Person[]; max?: number }): JSX.Element {
  const shown = people.slice(0, max)
  const extra = people.length - shown.length

  return (
    <div className="flex shrink-0">
      {shown.map((p, i) => (
        <span key={p.initials + i} className={i > 0 ? '-ml-2' : ''}>
          <Avatar {...p} stacked />
        </span>
      ))}
      {extra > 0 && (
        <span className="-ml-2">
          <Avatar initials={`+${extra}`} tone="secondary" stacked />
        </span>
      )}
    </div>
  )
}
