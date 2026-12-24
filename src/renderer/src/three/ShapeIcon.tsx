import type { ReactNode } from 'react'
import type { ShapeId } from './types'

// Line icons drawn to match lucide's 24px grid and stroke weight.
const PATHS: Record<ShapeId, ReactNode> = {
  cube: (
    <>
      <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9Z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </>
  ),
  sphere: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <ellipse cx="12" cy="12" rx="8.5" ry="3.2" />
      <path d="M12 3.5c-2.4 2.3-3.4 5.3-3.4 8.5s1 6.2 3.4 8.5" />
    </>
  ),
  cylinder: (
    <>
      <ellipse cx="12" cy="6" rx="7" ry="2.6" />
      <path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6" />
    </>
  ),
  cone: (
    <>
      <path d="M5 18 12 3l7 15" />
      <path d="M5 18c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6" />
      <path d="M5 18c0-1.4 3.1-2.6 7-2.6s7 1.2 7 2.6" strokeDasharray="2 2.2" />
    </>
  ),
  torus: (
    <>
      <ellipse cx="12" cy="12" rx="9" ry="6" />
      <path d="M7.4 11.2c2.6 2.4 6.6 2.4 9.2 0" />
      <path d="M8.8 12.3c1.8-1.3 4.6-1.3 6.4 0" />
    </>
  ),
  capsule: (
    <>
      <rect x="7" y="3" width="10" height="18" rx="5" />
      <path d="M7 12c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
    </>
  ),
  pyramid: (
    <>
      <path d="M12 3 20.5 17 12 21l-8.5-4Z" />
      <path d="M12 3v18" />
    </>
  ),
  hemisphere: (
    <>
      <path d="M3.5 15a8.5 8.5 0 0 1 17 0" />
      <ellipse cx="12" cy="15" rx="8.5" ry="3" />
    </>
  ),
  tube: (
    <>
      <ellipse cx="12" cy="6" rx="7" ry="2.6" />
      <ellipse cx="12" cy="6" rx="3.6" ry="1.2" />
      <path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6" />
    </>
  ),
  gem: (
    <>
      <path d="M7 4h10l4 5-9 11L3 9Z" />
      <path d="M3 9h18M9.5 4 8 9l4 11 4-11-1.5-5" />
    </>
  ),
  plane: (
    <>
      <path d="M3 15.5 9.5 8h11.5L14.5 15.5Z" />
    </>
  ),
  star: (
    <path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z" />
  ),
  gear: (
    <>
      <path d="M10.3 3h3.4l.6 2.6 1.9.8 2.3-1.4 2.4 2.4-1.4 2.3.8 1.9 2.6.6v3.4l-2.6.6-.8 1.9 1.4 2.3-2.4 2.4-2.3-1.4-1.9.8-.6 2.6h-3.4l-.6-2.6-1.9-.8-2.3 1.4-2.4-2.4 1.4-2.3-.8-1.9L2.5 13.7v-3.4l2.6-.6.8-1.9-1.4-2.3 2.4-2.4 2.3 1.4 1.9-.8Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  spring: (
    <path d="M7 4h10M7 8.5h10M7 13h10M7 17.5h10M17 4 7 8.5M17 8.5 7 13M17 13 7 17.5M17 17.5 7 21" />
  ),
  doodle: (
    <path d="M7.5 5.5c3.5-3 11-1.6 11.5 4.2.5 5.3-3.6 9.6-8.6 8.9-4.6-.6-7.6-4.6-6.2-8.5.5-1.6 1.6-3.3 3.3-4.6Z" />
  ),
  lathe: (
    <>
      <ellipse cx="12" cy="4.6" rx="4.4" ry="1.6" />
      <path d="M7.6 4.6c0 3.2-2.6 4.4-2.6 8 0 4.4 3.1 7.9 7 7.9s7-3.5 7-7.9c0-3.6-2.6-4.8-2.6-8" />
    </>
  ),
  sweep: (
    <>
      <path d="M4 17.5c3.5 2.2 6 .6 8-3.5s4.5-5.7 8-3.5" />
      <path d="M4 12.5c3.5 2.2 6 .6 8-3.5s4.5-5.7 8-3.5" />
      <path d="M4 12.5v5M20 5.5v5" />
    </>
  ),
  mesh: (
    <>
      <path d="M12 3 4 7.5v9L12 21l8-4.5v-9z" />
      <path d="M4 7.5 12 12l8-4.5M12 12v9" />
      <path d="M8 5.3 16 9.7M16 5.3 8 9.7" />
    </>
  )
}

export function ShapeIcon({ shape, size = 18 }: { shape: ShapeId; size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[shape]}
    </svg>
  )
}
