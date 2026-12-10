'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import type { Owner, Priority, TaskType } from '@/types/domain'
import { getFrenchTaskType } from '@/lib/utils/french-labels'
import { matchesPlanningFilters, NO_BUSINESS_LINE, parisDateTimeParts } from '@/lib/utils/planning-filters'
import { layoutDay, SLOT_MINUTES, visibleRange } from '@/lib/utils/planning-layout'
import { createISOFromParisDateTime } from '@/lib/utils/timezone'
import { rescheduleTaskAction } from '@/lib/actions/task-actions'
import { Card } from '@/components/ui/card'
import { Sheet, SheetContent, SheetHeader } from '@/components/ui/sheet'

type ViewMode = 'day' | 'week' | 'month'
type OwnerFilter = 'ALL' | Owner
type TypeFilter = 'ALL' | 'MEETING' | 'TASK'

export interface PlanningPerson {
  name: string | null
  email: string | null
}

export interface PlanningAttendee extends PlanningPerson {
  status: string | null
  optional: boolean
}

export interface PlanningItem {
  id: string
  /** TASK = Sales OS task; EXTERNAL = read-only event from the external calendar (Trello #45) */
  source: 'TASK' | 'EXTERNAL'
  external?: boolean
  /** Event title (external events) */
  title?: string | null
  endAt?: string | null
  allDay?: boolean
  location?: string | null
  organizer?: PlanningPerson | null
  attendees?: PlanningAttendee[]
  url?: string | null
  dueAt: string
  type: TaskType
  owner: Owner
  priority: Priority | null
  notes: string | null
  companyId: string | null
  companyName: string | null
  contactId: string | null
  contactName: string | null
  opportunityId: string | null
  opportunityName: string | null
  businessLineId: string | null
  businessLineName: string | null
  href: string
}

export type ExternalCalendarStatus = 'disabled' | 'ok' | 'error' | 'hidden'

interface PlanningClientProps {
  items: PlanningItem[]
  externalStatus: ExternalCalendarStatus
  /** Non-secret diagnostics (agenda owner + code), shown to managers only */
  externalFailures?: { owner: string; code: string }[]
}

const WEEKDAYS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim']
/** Height of one 30-minute slot in the time grid */
const SLOT_PX = 32
const PRIORITY_LABELS: Record<string, string> = { LOW: 'Basse', MEDIUM: 'Moyenne', HIGH: 'Haute', URGENT: 'Urgente' }
const ATTENDEE_STATUS: Record<string, string> = {
  ACCEPTED: 'a accepté',
  DECLINED: 'a refusé',
  TENTATIVE: 'peut-être',
  'NEEDS-ACTION': 'sans réponse',
  DELEGATED: 'a délégué',
}

function startOfWeek(date: Date) {
  const result = new Date(date)
  const day = result.getDay() || 7
  result.setDate(result.getDate() - day + 1)
  result.setHours(0, 0, 0, 0)
  return result
}

function addDays(date: Date, days: number) {
  const result = new Date(date)
  result.setDate(result.getDate() + days)
  return result
}

function addMonths(date: Date, months: number) {
  const result = new Date(date)
  result.setMonth(result.getMonth() + months)
  return result
}

function sameDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function dateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`
}

function formatTime(value: string) {
  return new Date(value).toLocaleTimeString('fr-FR', {
    timeZone: 'Europe/Paris',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatLongDate(value: string) {
  return new Date(value).toLocaleDateString('fr-FR', {
    timeZone: 'Europe/Paris',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

function formatHeader(date: Date, mode: ViewMode) {
  if (mode === 'month') {
    return date.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })
  }
  if (mode === 'day') {
    return date.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  }
  const start = startOfWeek(date)
  const end = addDays(start, 6)
  return `${start.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' })} – ${end.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })}`
}

function minutesLabel(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

function itemTime(item: PlanningItem) {
  if (item.allDay) return 'Journée'
  return item.endAt ? `${formatTime(item.dueAt)}–${formatTime(item.endAt)}` : formatTime(item.dueAt)
}

function itemLabel(item: PlanningItem) {
  if (item.source === 'EXTERNAL') return item.title || 'Rendez-vous'
  if (item.type === 'MEETING') {
    const who = item.contactName || item.companyName
    return who ? `RDV — ${who}` : 'Rendez-vous'
  }
  const type = getFrenchTaskType(item.type)
  return item.companyName ? `${type} — ${item.companyName}` : type
}

/** Default length shown in the grid when the item has no end (Sales OS tasks). */
function defaultMinutes(item: PlanningItem) {
  return item.type === 'MEETING' ? 60 : SLOT_MINUTES
}

/** Opaque tones for the time grid, so slot lines don't show through the blocks (same colors as itemTone over the card). */
function gridTone(item: PlanningItem) {
  if (item.source === 'EXTERNAL') return 'border-dashed border-accent/50 bg-[#171c28]'
  if (item.type === 'MEETING') return 'border-accent/60 bg-[#1d263f]'
  return 'border-border bg-card'
}

function itemTone(item: PlanningItem) {
  if (item.source === 'EXTERNAL') return 'border-dashed border-accent/50 bg-accent/10'
  if (item.type === 'MEETING') return 'border-accent/60 bg-accent/20'
  return 'border-border bg-card'
}

/** Compact card used in the month view and the mobile week list. Clicking opens the detail. */
function ItemCard({
  item,
  compact = false,
  onOpen,
}: {
  item: PlanningItem
  compact?: boolean
  onOpen: (item: PlanningItem) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className={
        'w-full text-left block rounded-lg border p-2 hover:border-accent/70 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ' +
        itemTone(item)
      }
      title={itemLabel(item)}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[11px] font-medium shrink-0">
          {compact ? (item.allDay ? 'Journée' : formatTime(item.dueAt)) : itemTime(item)}
        </span>
        <span className="text-xs font-medium truncate">{itemLabel(item)}</span>
      </div>
      {!compact && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <Badge variant={item.type === 'MEETING' ? 'accent' : 'muted'}>
            {item.source === 'EXTERNAL' ? 'Agenda' : item.type === 'MEETING' ? 'RDV' : 'Tâche'}
          </Badge>
          {item.owner && <span className="text-[11px] text-text-muted">{item.owner}</span>}
          {item.location && <span className="text-[11px] text-text-muted truncate">· {item.location}</span>}
          {item.businessLineName && <span className="text-[11px] text-text-muted">· {item.businessLineName}</span>}
        </div>
      )}
    </button>
  )
}

/** Day columns with 30-minute slots; items are positioned by their time and duration. */
function TimeGrid({
  days,
  itemsByDay,
  today,
  onOpen,
}: {
  days: Date[]
  itemsByDay: Map<string, PlanningItem[]>
  today: Date
  onOpen: (item: PlanningItem) => void
}) {
  const perDay = days.map((day) => {
    const dayItems = itemsByDay.get(dateKey(day)) || []
    const allDay = dayItems.filter((item) => item.allDay)
    const timed = dayItems.filter((item) => !item.allDay)
    const placed = layoutDay(
      timed.map((item) => ({ id: item.id, start: item.dueAt, end: item.endAt, defaultMinutes: defaultMinutes(item) }))
    )
    return { day, allDay, timed, placed }
  })
  const range = visibleRange(perDay.flatMap((entry) => entry.placed))
  const slots = Array.from({ length: (range.end - range.start) / SLOT_MINUTES }, (_, index) => range.start + index * SLOT_MINUTES)
  const height = slots.length * SLOT_PX
  const hasAllDay = perDay.some((entry) => entry.allDay.length > 0)
  const columns = `3.5rem repeat(${days.length}, minmax(0, 1fr))`

  return (
    <div>
      <div className="grid border-b border-border" style={{ gridTemplateColumns: columns }}>
        <div />
        {perDay.map(({ day }) => (
          <div key={day.toISOString()} className="px-2 py-2 text-center border-l border-border">
            <div className="text-xs text-text-muted">{WEEKDAYS[(day.getDay() + 6) % 7]}</div>
            <div className={'text-base font-semibold ' + (sameDay(day, today) ? 'text-accent' : '')}>{day.getDate()}</div>
          </div>
        ))}
      </div>

      {hasAllDay && (
        <div className="grid border-b border-border" style={{ gridTemplateColumns: columns }}>
          <div className="text-[10px] text-text-muted px-1 py-1.5 text-right">Journée</div>
          {perDay.map(({ day, allDay }) => (
            <div key={day.toISOString()} className="border-l border-border p-1 space-y-1">
              {allDay.map((item) => <ItemCard key={item.id} item={item} compact onOpen={onOpen} />)}
            </div>
          ))}
        </div>
      )}

      <div className="max-h-[70vh] overflow-y-auto">
        <div className="grid relative" style={{ gridTemplateColumns: columns, height }}>
          <div className="relative">
            {slots.map((minutes, index) =>
              index === 0 ? null : (
                <div
                  key={minutes}
                  className={'absolute right-1.5 -translate-y-1/2 text-[10px] ' + (minutes % 60 === 0 ? 'text-text-muted' : 'text-text-muted/50')}
                  style={{ top: index * SLOT_PX }}
                >
                  {minutesLabel(minutes)}
                </div>
              )
            )}
          </div>
          {perDay.map(({ day, timed, placed }) => {
            const byId = new Map(timed.map((item) => [item.id, item]))
            return (
              <div key={day.toISOString()} className="relative border-l border-border">
                {slots.map((minutes, index) => (
                  <div
                    key={minutes}
                    className={'absolute inset-x-0 border-t ' + (minutes % 60 === 0 ? 'border-white/10' : 'border-white/5 border-dashed')}
                    style={{ top: index * SLOT_PX }}
                  />
                ))}
                {placed.map((position) => {
                  const item = byId.get(position.id)
                  if (!item) return null
                  const top = ((position.startMin - range.start) / SLOT_MINUTES) * SLOT_PX
                  const blockHeight = Math.max(SLOT_PX - 2, ((position.endMin - position.startMin) / SLOT_MINUTES) * SLOT_PX - 2)
                  const width = 100 / position.columns
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onOpen(item)}
                      title={`${itemTime(item)} · ${itemLabel(item)}`}
                      className={
                        'absolute z-10 flex flex-col justify-start rounded-md border px-1.5 py-0.5 text-left overflow-hidden hover:border-accent transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ' +
                        gridTone(item)
                      }
                      style={{ top: top + 1, height: blockHeight, left: `calc(${position.column * width}% + 2px)`, width: `calc(${width}% - 4px)` }}
                    >
                      <div className="text-[10px] text-text-muted leading-tight">{itemTime(item)}</div>
                      <div className="text-[11px] font-medium leading-tight truncate">{itemLabel(item)}</div>
                      {blockHeight > 2 * SLOT_PX && item.location && (
                        <div className="text-[10px] text-text-muted leading-tight truncate">{item.location}</div>
                      )}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_1fr] gap-3 text-sm">
      <dt className="text-text-muted">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

function personLabel(person: PlanningPerson) {
  if (person.name && person.email) return `${person.name} <${person.email}>`
  return person.name || person.email || '—'
}

/** Everything known about one item: invitees, place and notes for agenda events; CRM context for tasks. */
function ItemDetail({
  item,
  onClose,
  onReschedule,
}: {
  item: PlanningItem
  onClose: () => void
  onReschedule: (item: PlanningItem) => void
}) {
  const external = item.source === 'EXTERNAL'
  const attendees = item.attendees ?? []
  const notes = item.notes?.trim()

  return (
    <Sheet open onClose={onClose} side="right">
      <SheetHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <Badge variant={item.type === 'MEETING' ? 'accent' : 'muted'}>
              {external ? `Agenda${item.owner ? ` ${item.owner}` : ''}` : item.type === 'MEETING' ? 'RDV Sales OS' : getFrenchTaskType(item.type)}
            </Badge>
            <h2 id="planning-detail-title" className="mt-2 text-lg font-bold font-syne break-words">{itemLabel(item)}</h2>
            <p className="text-sm text-text-muted mt-1 first-letter:uppercase">
              {formatLongDate(item.dueAt)} · {itemTime(item)}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fermer" className="p-1 rounded-md text-text-muted hover:text-text-primary">
            <X className="w-5 h-5" />
          </button>
        </div>
      </SheetHeader>

      <SheetContent>
        <dl className="space-y-2">
          {item.location && <DetailRow label="Lieu">{linkify(item.location)}</DetailRow>}
          {external && item.url && (
            <DetailRow label="Visio / lien">{linkify(item.url)}</DetailRow>
          )}
          {external && item.organizer && <DetailRow label="Organisateur">{personLabel(item.organizer)}</DetailRow>}
          {!external && item.owner && <DetailRow label="Responsable">{item.owner}</DetailRow>}
          {!external && item.contactName && <DetailRow label="Contact">{item.contactName}</DetailRow>}
          {!external && item.companyName && <DetailRow label="Entreprise">{item.companyName}</DetailRow>}
          {!external && item.opportunityName && <DetailRow label="Opportunité">{item.opportunityName}</DetailRow>}
          {!external && item.businessLineName && <DetailRow label="Business Line">{item.businessLineName}</DetailRow>}
          {!external && item.priority && <DetailRow label="Priorité">{PRIORITY_LABELS[item.priority] || item.priority}</DetailRow>}
        </dl>

        {external && (
          <div>
            <div className="text-xs uppercase tracking-[0.16em] text-accent font-medium mb-1.5">
              Invités{attendees.length > 0 ? ` (${attendees.length})` : ''}
            </div>
            {attendees.length > 0 ? (
              <ul className="space-y-1.5 text-sm">
                {attendees.map((attendee, index) => (
                  <li key={`${attendee.email}-${index}`} className="break-words">
                    {personLabel(attendee)}
                    {(attendee.status || attendee.optional) && (
                      <span className="text-text-muted">
                        {' '}· {[attendee.status ? ATTENDEE_STATUS[attendee.status] || attendee.status.toLowerCase() : null, attendee.optional ? 'facultatif' : null].filter(Boolean).join(', ')}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-text-muted">Aucun invité dans l’agenda Google.</p>
            )}
          </div>
        )}

        {notes && (
          <div>
            <div className="text-xs uppercase tracking-[0.16em] text-accent font-medium mb-1.5">Notes</div>
            <p className="text-sm whitespace-pre-wrap break-words text-text-primary/90">{linkify(notes)}</p>
          </div>
        )}

        {external ? (
          <p className="text-xs text-text-muted">
            RDV de l’agenda Google, en lecture seule. Modifiez-le dans Google Agenda ou Thunderbird.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Link href={item.href} className="inline-flex items-center rounded-full bg-accent text-white text-sm px-4 py-1.5 hover:opacity-90">
              Ouvrir la fiche
            </Link>
            <Button type="button" size="sm" variant="ghost" onClick={() => onReschedule(item)}>Replanifier</Button>
          </div>
        )}
        {/* Room for the mobile bottom navigation */}
        <div className="h-20 lg:hidden" aria-hidden="true" />
      </SheetContent>
    </Sheet>
  )
}

/** Turn http(s) addresses of a text into links (notes, place, visio). */
function linkify(text: string): React.ReactNode {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g)
  if (parts.length === 1) return text
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <a key={index} href={part} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline break-all">{part}</a>
    ) : (
      part
    )
  )
}

function RescheduleModal({
  item,
  onClose,
  onDone,
}: {
  item: PlanningItem
  onClose: () => void
  onDone: () => void
}) {
  const initial = parisDateTimeParts(item.dueAt)
  const [date, setDate] = useState(initial.date)
  const [time, setTime] = useState(initial.time)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  function shift(days: number) {
    const base = new Date(createISOFromParisDateTime(date, time))
    base.setDate(base.getDate() + days)
    setDate(parisDateTimeParts(base.toISOString()).date)
  }

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (pending) return
    if (!date) { setError('Date obligatoire.'); return }
    setPending(true); setError('')
    try {
      const result = await rescheduleTaskAction(item.id, createISOFromParisDateTime(date, time || undefined))
      if (!result.success) { setError(result.error || 'Impossible de replanifier.'); return }
      if (result.warning) { setError(result.warning); setPending(false); setTimeout(onDone, 2500); return }
      onDone()
    } catch {
      setError('Impossible de replanifier. Réessayez.')
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="fixed inset-0 modal-backdrop z-[80] flex items-center justify-center p-4">
      <Card className="max-w-md w-full p-4 sm:p-6 space-y-4">
        <form onSubmit={save} className="space-y-4">
          <div>
            <h3 className="text-lg font-bold font-syne">Replanifier</h3>
            <p className="text-xs text-text-muted mt-1">{itemLabel(item)}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => shift(1)}>+1 jour</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => shift(7)}>+1 semaine</Button>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="reschedule-date" className="block text-sm font-medium mb-1">Date</label>
              <input id="reschedule-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} required
                className="w-full px-3 py-2 bg-card border border-border rounded-md text-sm" />
            </div>
            <div>
              <label htmlFor="reschedule-time" className="block text-sm font-medium mb-1">Heure</label>
              <input id="reschedule-time" type="time" step={1800} value={time} onChange={(e) => setTime(e.target.value)}
                className="w-full px-3 py-2 bg-card border border-border rounded-md text-sm" />
            </div>
          </div>
          {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={pending}>Annuler</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Enregistrement…' : 'Enregistrer'}</Button>
          </div>
        </form>
      </Card>
    </div>
  )
}

export function PlanningClient({ items, externalStatus, externalFailures = [] }: PlanningClientProps) {
  const [viewMode, setViewMode] = useState<ViewMode>('week')
  const [cursor, setCursor] = useState(() => new Date())
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>('ALL')
  // Owners present in the planning (no hardcoded names: Trello #53)
  const planningOwners = useMemo(
    () => [...new Set(items.map((item) => item.owner).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr')),
    [items]
  )
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('ALL')
  // Trello #46: Business Line filter, built from the lines present in the planning
  const [businessLineFilter, setBusinessLineFilter] = useState<string>('ALL')
  const planningBusinessLines = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items) {
      if (item.source === 'TASK' && item.businessLineId) map.set(item.businessLineId, item.businessLineName || item.businessLineId)
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1], 'fr'))
  }, [items])
  const hasItemsWithoutBusinessLine = useMemo(() => items.some((item) => item.source === 'TASK' && !item.businessLineId), [items])
  const router = useRouter()
  const [rescheduleItem, setRescheduleItem] = useState<PlanningItem | null>(null)
  const [detailItem, setDetailItem] = useState<PlanningItem | null>(null)

  const filteredItems = useMemo(
    () =>
      items.filter((item) =>
        matchesPlanningFilters(item, { owner: ownerFilter, type: typeFilter, businessLine: businessLineFilter })
      ),
    [items, ownerFilter, typeFilter, businessLineFilter]
  )

  const itemsByDay = useMemo(() => {
    const map = new Map<string, PlanningItem[]>()
    for (const item of filteredItems) {
      const key = dateKey(new Date(item.dueAt))
      const existing = map.get(key) || []
      existing.push(item)
      map.set(key, existing)
    }
    for (const list of map.values()) list.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime())
    return map
  }, [filteredItems])

  const weekDays = useMemo(() => {
    const start = startOfWeek(cursor)
    return Array.from({ length: 7 }, (_, index) => addDays(start, index))
  }, [cursor])

  const monthDays = useMemo(() => {
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1)
    const gridStart = startOfWeek(first)
    return Array.from({ length: 42 }, (_, index) => addDays(gridStart, index))
  }, [cursor])

  const step = (direction: 1 | -1) =>
    setCursor((current) =>
      viewMode === 'day' ? addDays(current, direction) : viewMode === 'week' ? addDays(current, 7 * direction) : addMonths(current, direction)
    )

  const openDay = (day: Date) => { setCursor(day); setViewMode('day') }

  const today = new Date()
  const views: [ViewMode, string][] = [['day', 'Jour'], ['week', 'Semaine'], ['month', 'Mois']]

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => step(-1)} title="Précédent" aria-label="Précédent">
            <ChevronLeft className="w-4 h-4" />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setCursor(new Date())}>
            Aujourd’hui
          </Button>
          <Button variant="ghost" size="sm" onClick={() => step(1)} title="Suivant" aria-label="Suivant">
            <ChevronRight className="w-4 h-4" />
          </Button>
          <div className="ml-1 text-lg font-semibold capitalize">{formatHeader(cursor, viewMode)}</div>
        </div>

        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2">
          <select
            value={ownerFilter}
            onChange={(event) => setOwnerFilter(event.target.value as OwnerFilter)}
            aria-label="Responsable"
            className="w-full sm:w-auto px-3 py-2 bg-card border border-border rounded-lg text-sm"
          >
            <option value="ALL">Tous</option>
            {planningOwners.map((owner) => (
              <option key={owner} value={owner}>{owner}</option>
            ))}
          </select>

          <select
            value={businessLineFilter}
            onChange={(event) => setBusinessLineFilter(event.target.value)}
            aria-label="Business Line"
            className="w-full sm:w-auto px-3 py-2 bg-card border border-border rounded-lg text-sm"
          >
            <option value="ALL">Toutes les BL</option>
            {planningBusinessLines.map(([id, name]) => (
              <option key={id} value={id}>{name}</option>
            ))}
            {hasItemsWithoutBusinessLine && <option value={NO_BUSINESS_LINE}>Sans BL</option>}
          </select>

          <select
            value={typeFilter}
            onChange={(event) => setTypeFilter(event.target.value as TypeFilter)}
            aria-label="Type"
            className="w-full sm:w-auto px-3 py-2 bg-card border border-border rounded-lg text-sm"
          >
            <option value="ALL">RDV + tâches</option>
            <option value="MEETING">RDV uniquement</option>
            <option value="TASK">Tâches uniquement</option>
          </select>

          <div className="flex w-full sm:w-auto rounded-lg border border-border overflow-hidden" role="group" aria-label="Vue">
            {views.map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setViewMode(mode)}
                aria-pressed={viewMode === mode}
                className={'flex-1 sm:flex-none px-3 py-2 text-sm ' + (viewMode === mode ? 'bg-accent text-white' : 'bg-card text-text-primary')}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card overflow-hidden">
        {viewMode === 'day' && (
          <TimeGrid days={[cursor]} itemsByDay={itemsByDay} today={today} onOpen={setDetailItem} />
        )}

        {viewMode === 'week' && (
          <>
            <div className="hidden md:block">
              <TimeGrid days={weekDays} itemsByDay={itemsByDay} today={today} onOpen={setDetailItem} />
            </div>
            <div className="md:hidden divide-y divide-border">
              {weekDays.map((day) => {
                const dayItems = itemsByDay.get(dateKey(day)) || []
                return (
                  <div key={day.toISOString()} className="p-3">
                    <button
                      type="button"
                      onClick={() => openDay(day)}
                      className={'mb-2 text-sm font-semibold capitalize hover:underline ' + (sameDay(day, today) ? 'text-accent' : '')}
                    >
                      {day.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}
                    </button>
                    <div className="space-y-2">
                      {dayItems.length === 0 ? (
                        <div className="text-xs text-text-muted">—</div>
                      ) : (
                        dayItems.map((item) => <ItemCard key={item.id} item={item} onOpen={setDetailItem} />)
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}

        {viewMode === 'month' && (
          <>
            <div className="md:hidden divide-y divide-border">
              {monthDays
                .filter((day) => day.getMonth() === cursor.getMonth() && (itemsByDay.get(dateKey(day)) || []).length > 0)
                .map((day) => {
                  const dayItems = itemsByDay.get(dateKey(day)) || []
                  return (
                    <div key={day.toISOString()} className="p-3">
                      <div className="flex items-center justify-between mb-2">
                        <button
                          type="button"
                          onClick={() => openDay(day)}
                          className={'text-sm font-semibold capitalize hover:underline ' + (sameDay(day, today) ? 'text-accent' : '')}
                        >
                          {day.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}
                        </button>
                        <Badge variant="muted">{dayItems.length}</Badge>
                      </div>
                      <div className="space-y-2">
                        {dayItems.map((item) => <ItemCard key={item.id} item={item} onOpen={setDetailItem} />)}
                      </div>
                    </div>
                  )
                })}
              {monthDays.filter((day) => day.getMonth() === cursor.getMonth() && (itemsByDay.get(dateKey(day)) || []).length > 0).length === 0 && (
                <div className="p-8 text-center text-sm text-text-muted">Aucun élément planifié ce mois-ci.</div>
              )}
            </div>

            <div className="hidden md:grid grid-cols-7">
              {WEEKDAYS.map((label) => (
                <div key={label} className="px-2 py-2 text-center text-xs font-medium text-text-muted border-b border-border">
                  {label}
                </div>
              ))}
              {monthDays.map((day) => {
                const dayItems = itemsByDay.get(dateKey(day)) || []
                const inCurrentMonth = day.getMonth() === cursor.getMonth()
                return (
                  <div key={day.toISOString()} className={'min-h-28 border-b border-r border-border p-2 ' + (!inCurrentMonth ? 'opacity-45' : '')}>
                    <button
                      type="button"
                      onClick={() => openDay(day)}
                      className={'mb-1 text-xs font-medium hover:underline ' + (sameDay(day, today) ? 'text-accent' : '')}
                      aria-label={`Voir le ${day.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })} heure par heure`}
                    >
                      {day.getDate()}
                    </button>
                    <div className="space-y-1">
                      {dayItems.slice(0, 3).map((item) => <ItemCard key={item.id} item={item} compact onOpen={setDetailItem} />)}
                      {dayItems.length > 3 && (
                        <button type="button" onClick={() => openDay(day)} className="text-[11px] text-text-muted px-1 hover:underline">
                          + {dayItems.length - 3} autre(s)
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>

      {detailItem && (
        <ItemDetail
          key={detailItem.id}
          item={detailItem}
          onClose={() => setDetailItem(null)}
          onReschedule={(item) => { setDetailItem(null); setRescheduleItem(item) }}
        />
      )}

      {rescheduleItem && (
        <RescheduleModal
          key={rescheduleItem.id}
          item={rescheduleItem}
          onClose={() => setRescheduleItem(null)}
          onDone={() => { setRescheduleItem(null); router.refresh() }}
        />
      )}

      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-start gap-3">
          <CalendarDays className="w-5 h-5 text-accent mt-0.5" />
          <div>
            <div className="text-sm font-medium">Agenda externe</div>
            <p className="text-xs text-text-muted mt-1">
              {externalStatus === 'ok' &&
                'Les rendez-vous marqués « Agenda » viennent des agendas Google de l’équipe, en lecture seule, relus à chaque ouverture du Planning. Créez ou déplacez-les dans Google Agenda ou Thunderbird.'}
              {externalStatus === 'error' &&
                'Un agenda externe est momentanément indisponible. Les tâches Sales OS et les autres agendas restent affichés ; réessayez dans quelques minutes.'}
              {externalStatus === 'error' && externalFailures.length > 0 && (
                <span className="block mt-1">
                  {externalFailures
                    .map((failure) => `${failure.owner ? `Agenda ${failure.owner}` : 'Agenda'} : ${failure.code}`)
                    .join(' · ')}
                </span>
              )}
              {externalStatus === 'disabled' &&
                'Aucun agenda externe n’est encore connecté. Le planning affiche les tâches et RDV saisis dans Sales OS.'}
              {externalStatus === 'hidden' &&
                'Le planning affiche les tâches et RDV saisis dans Sales OS.'}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
