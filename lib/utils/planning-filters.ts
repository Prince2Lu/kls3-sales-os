// Trello #46: Planning filters (owner, type, business line) and Paris date helpers for rescheduling.

export const NO_BUSINESS_LINE = 'NONE'

export interface PlanningFilterItem {
  owner: string
  type: string
  businessLineId: string | null
  /** Trello #45: read-only event from the external calendar (no Business Line) */
  external?: boolean
}

export interface PlanningFilters {
  owner: string // 'ALL' or owner name
  type: 'ALL' | 'MEETING' | 'TASK'
  businessLine: string // 'ALL', NO_BUSINESS_LINE or a business line id
}

export function matchesPlanningFilters(item: PlanningFilterItem, filters: PlanningFilters): boolean {
  if (filters.owner !== 'ALL' && item.owner !== filters.owner) return false
  if (filters.type === 'MEETING' && item.type !== 'MEETING') return false
  if (filters.type === 'TASK' && item.type === 'MEETING') return false
  // External calendar events carry no Business Line: only shown when no BL filter is set
  if (item.external && filters.businessLine !== 'ALL') return false
  if (filters.businessLine === NO_BUSINESS_LINE) return !item.businessLineId
  if (filters.businessLine !== 'ALL' && item.businessLineId !== filters.businessLine) return false
  return true
}

/** 'YYYY-MM-DD' and 'HH:mm' of an instant, in Europe/Paris, for date/time inputs. */
export function parisDateTimeParts(iso: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso))
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` }
}
