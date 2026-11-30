'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import type { Owner, Priority, TaskType } from '@/types/domain'
import { getFrenchTaskType } from '@/lib/utils/french-labels'
import { matchesPlanningFilters, NO_BUSINESS_LINE, parisDateTimeParts } from '@/lib/utils/planning-filters'
import { createISOFromParisDateTime } from '@/lib/utils/timezone'
import { rescheduleTaskAction } from '@/lib/actions/task-actions'
import { Card } from '@/components/ui/card'

type ViewMode = 'week' | 'month'
type OwnerFilter = 'ALL' | Owner
type TypeFilter = 'ALL' | 'MEETING' | 'TASK'

export interface PlanningItem {
  id: string
  /** TASK = Sales OS task; EXTERNAL = read-only event from the external calendar (Trello #45) */
  source: 'TASK' | 'EXTERNAL'
  external?: boolean
  endAt?: string | null
  allDay?: boolean
  location?: string | null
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

function formatHeader(date: Date, mode: ViewMode) {
  if (mode === 'month') {
    return date.toLocaleDateString('fr-FR', {
      month: 'long',
      year: 'numeric',
    })
  }

  const start = startOfWeek(date)
  const end = addDays(start, 6)
  return `${start.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
  })} – ${end.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })}`
}

function itemTime(item: PlanningItem) {
  if (item.allDay) return 'Journée'
  return item.endAt ? `${formatTime(item.dueAt)}–${formatTime(item.endAt)}` : formatTime(item.dueAt)
}

function itemLabel(item: PlanningItem) {
  if (item.source === 'EXTERNAL') return item.notes || 'Rendez-vous'
  if (item.type === 'MEETING') {
    return item.companyName ? `RDV — ${item.companyName}` : 'Rendez-vous'
  }

  const type = getFrenchTaskType(item.type)
  return item.companyName ? `${type} — ${item.companyName}` : type
}

function ItemCard({
  item,
  compact = false,
  onReschedule,
}: {
  item: PlanningItem
  compact?: boolean
  onReschedule?: (item: PlanningItem) => void
}) {
  if (item.source === 'EXTERNAL') {
    return (
      <div
        className="block rounded-lg border border-dashed border-accent/40 bg-card p-2"
        title={[itemLabel(item), item.location].filter(Boolean).join(' · ')}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[11px] font-medium shrink-0">{compact ? (item.allDay ? 'Journée' : formatTime(item.dueAt)) : itemTime(item)}</span>
          <span className="text-xs font-medium truncate">{itemLabel(item)}</span>
        </div>
        {!compact && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge variant="accent">Agenda</Badge>
            {item.owner && <span className="text-[11px] text-text-muted">{item.owner}</span>}
            {item.location && (
              <span className="text-[11px] text-text-muted truncate">· {item.location}</span>
            )}
          </div>
        )}
      </div>
    )
  }

  const link = (
    <Link
      href={item.href}
      className="block rounded-lg border border-border bg-card p-2 hover:border-accent/50 transition-colors"
      title={item.notes || itemLabel(item)}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[11px] font-medium shrink-0">{formatTime(item.dueAt)}</span>
        <span className="text-xs font-medium truncate">{itemLabel(item)}</span>
      </div>

      {!compact && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <Badge variant={item.type === 'MEETING' ? 'accent' : 'muted'}>
            {item.type === 'MEETING' ? 'RDV' : 'Tâche'}
          </Badge>
          <span className="text-[11px] text-text-muted">{item.owner}</span>
          {item.contactName && (
            <span className="text-[11px] text-text-muted">· {item.contactName}</span>
          )}
          {item.businessLineName && (
            <span className="text-[11px] text-text-muted">· {item.businessLineName}</span>
          )}
        </div>
      )}
    </Link>
  )
  if (compact || !onReschedule) return link
  return (
    <div className="space-y-1">
      {link}
      <button
        type="button"
        onClick={() => onReschedule(item)}
        className="text-[11px] text-accent hover:underline px-1"
      >
        Replanifier
      </button>
    </div>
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
    <div className="fixed inset-0 modal-backdrop z-50 flex items-center justify-center p-4">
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
              <input id="reschedule-time" type="time" value={time} onChange={(e) => setTime(e.target.value)}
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
      existing.sort(
        (a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime()
      )
      map.set(key, existing)
    }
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

  const goPrevious = () =>
    setCursor((current) =>
      viewMode === 'week' ? addDays(current, -7) : addMonths(current, -1)
    )

  const goNext = () =>
    setCursor((current) =>
      viewMode === 'week' ? addDays(current, 7) : addMonths(current, 1)
    )

  const today = new Date()

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" onClick={goPrevious} title="Précédent">
            <ChevronLeft className="w-4 h-4" />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setCursor(new Date())}>
            Aujourd’hui
          </Button>
          <Button variant="ghost" size="sm" onClick={goNext} title="Suivant">
            <ChevronRight className="w-4 h-4" />
          </Button>
          <div className="ml-1 text-lg font-semibold capitalize">
            {formatHeader(cursor, viewMode)}
          </div>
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
            className="w-full sm:w-auto px-3 py-2 bg-card border border-border rounded-lg text-sm"
          >
            <option value="ALL">RDV + tâches</option>
            <option value="MEETING">RDV uniquement</option>
            <option value="TASK">Tâches uniquement</option>
          </select>

          <div className="flex w-full sm:w-auto rounded-lg border border-border overflow-hidden">
            <button
              type="button"
              onClick={() => setViewMode('week')}
              className={
                'flex-1 sm:flex-none px-3 py-2 text-sm ' +
                (viewMode === 'week'
                  ? 'bg-accent text-white'
                  : 'bg-card text-text-primary')
              }
            >
              Semaine
            </button>
            <button
              type="button"
              onClick={() => setViewMode('month')}
              className={
                'flex-1 sm:flex-none px-3 py-2 text-sm ' +
                (viewMode === 'month'
                  ? 'bg-accent text-white'
                  : 'bg-card text-text-primary')
              }
            >
              Mois
            </button>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card overflow-hidden">
        {viewMode === 'week' ? (
          <div className="grid grid-cols-1 md:grid-cols-7">
            {weekDays.map((day) => {
              const dayItems = itemsByDay.get(dateKey(day)) || []
              const isToday = sameDay(day, today)

              return (
                <div
                  key={day.toISOString()}
                  className="min-h-48 border-b border-border md:border-b-0 md:border-r last:border-r-0 p-3"
                >
                  <div className="flex items-center justify-between mb-3">
                    <div>
                      <div className="text-xs text-text-muted">
                        {WEEKDAYS[(day.getDay() + 6) % 7]}
                      </div>
                      <div
                        className={
                          'text-lg font-semibold ' +
                          (isToday ? 'text-accent' : '')
                        }
                      >
                        {day.getDate()}
                      </div>
                    </div>
                    {dayItems.length > 0 && (
                      <Badge variant="muted">{dayItems.length}</Badge>
                    )}
                  </div>

                  <div className="space-y-2">
                    {dayItems.length === 0 ? (
                      <div className="text-xs text-text-muted">—</div>
                    ) : (
                      dayItems.map((item) => <ItemCard key={item.id} item={item} onReschedule={setRescheduleItem} />)
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <>
            <div className="md:hidden divide-y divide-border">
              {monthDays
                .filter(
                  (day) =>
                    day.getMonth() === cursor.getMonth() &&
                    (itemsByDay.get(dateKey(day)) || []).length > 0
                )
                .map((day) => {
                  const dayItems = itemsByDay.get(dateKey(day)) || []
                  const isToday = sameDay(day, today)

                  return (
                    <div key={day.toISOString()} className="p-3">
                      <div className="flex items-center justify-between mb-2">
                        <div
                          className={
                            'text-sm font-semibold capitalize ' +
                            (isToday ? 'text-accent' : '')
                          }
                        >
                          {day.toLocaleDateString('fr-FR', {
                            weekday: 'long',
                            day: 'numeric',
                            month: 'long',
                          })}
                        </div>
                        <Badge variant="muted">{dayItems.length}</Badge>
                      </div>
                      <div className="space-y-2">
                        {dayItems.map((item) => (
                          <ItemCard key={item.id} item={item} onReschedule={setRescheduleItem} />
                        ))}
                      </div>
                    </div>
                  )
                })}

              {monthDays.filter(
                (day) =>
                  day.getMonth() === cursor.getMonth() &&
                  (itemsByDay.get(dateKey(day)) || []).length > 0
              ).length === 0 && (
                <div className="p-8 text-center text-sm text-text-muted">
                  Aucun élément planifié ce mois-ci.
                </div>
              )}
            </div>

            <div className="hidden md:grid grid-cols-7">
              {WEEKDAYS.map((label) => (
                <div
                  key={label}
                  className="px-2 py-2 text-center text-xs font-medium text-text-muted border-b border-border"
                >
                  {label}
                </div>
              ))}

              {monthDays.map((day) => {
                const dayItems = itemsByDay.get(dateKey(day)) || []
                const inCurrentMonth = day.getMonth() === cursor.getMonth()
                const isToday = sameDay(day, today)

                return (
                  <div
                    key={day.toISOString()}
                    className={
                      'min-h-28 border-b border-r border-border p-2 ' +
                      (!inCurrentMonth ? 'opacity-45' : '')
                    }
                  >
                    <div
                      className={
                        'mb-1 text-xs font-medium ' + (isToday ? 'text-accent' : '')
                      }
                    >
                      {day.getDate()}
                    </div>

                    <div className="space-y-1">
                      {dayItems.slice(0, 3).map((item) => (
                        <ItemCard key={item.id} item={item} compact />
                      ))}
                      {dayItems.length > 3 && (
                        <div className="text-[11px] text-text-muted px-1">
                          + {dayItems.length - 3} autre(s)
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>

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
                'Les rendez-vous marqués « Agenda » viennent des agendas Google de l’équipe, en lecture seule (mise à jour toutes les 5 minutes). Créez ou déplacez-les dans Google Agenda ou Thunderbird.'}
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
