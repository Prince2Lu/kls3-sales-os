'use client'

// Renders its children at the end of <body>, outside any drag-and-drop card.
// Use it for menus and modals opened from a draggable Kanban card: placed inside
// the card, a modal would inherit the card's keyboard/pointer drag listeners
// (Space = start drag) and its CSS transform (breaks `position: fixed`).
// Render the portal as a SIBLING of the draggable element, not inside it:
// React events bubble through portals along the component tree.

import { useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const subscribeNever = () => () => {}

export function BodyPortal({ children }: { children: ReactNode }) {
  // false during server render, true in the browser (no hydration mismatch).
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false)
  if (!mounted) return null
  return createPortal(children, document.body)
}
