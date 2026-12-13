import type { JSX } from 'react'

/**
 * Placeholder for content that has not arrived yet.
 *
 * Shimmer-free by design: the design handoff forbids gradients, so this is a
 * flat `bg-primary` block with a gentle opacity pulse, and it stops entirely
 * under `prefers-reduced-motion`. Prefer these over a spinner when the shape of
 * the incoming content is already known (rows, cards), and prefer `Spinner`
 * only for a short, unshaped wait.
 */
export function Skeleton({ className = '' }: { className?: string }): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={`block animate-pulse rounded-md bg-bg-primary motion-reduce:animate-none ${className}`}
    />
  )
}

/** A run of skeleton rows sized like a `LoadingRow`: label bar plus two meta bars. */
export function SkeletonRows({ rows = 3 }: { rows?: number }): JSX.Element {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex items-center gap-2.5 py-1">
          <Skeleton className="h-7 w-7 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3 w-2/5" />
            <Skeleton className="h-2.5 w-3/5" />
          </div>
        </div>
      ))}
    </div>
  )
}
