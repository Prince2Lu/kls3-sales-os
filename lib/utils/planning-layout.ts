// Planning time grid (30-minute slots): vertical position and side-by-side columns
// for overlapping items of one day. Pure functions, times in Europe/Paris.

export const SLOT_MINUTES = 30
export const DEFAULT_DAY_START = 8 * 60
export const DEFAULT_DAY_END = 20 * 60

export interface TimedItem {
  id: string
  start: string // ISO instant
  end?: string | null // ISO instant
  defaultMinutes: number
}

export interface PlacedItem {
  id: string
  startMin: number // minutes since midnight, Paris
  endMin: number
  column: number
  columns: number
}

const parisClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** Minutes since midnight of an instant, in Paris time. */
export function parisMinutes(iso: string): number {
  const parts = parisClock.formatToParts(new Date(iso))
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  return get('hour') * 60 + get('minute')
}

/** Place items of one day: minutes range, then columns so overlapping items sit side by side. */
export function layoutDay(items: TimedItem[]): PlacedItem[] {
  const placed = items
    .map((item) => {
      const startMin = parisMinutes(item.start)
      let endMin = item.end ? parisMinutes(item.end) : startMin + item.defaultMinutes
      // Ends after midnight or same instant: keep a visible block until end of day
      if (endMin <= startMin) endMin = item.end && new Date(item.end) > new Date(item.start) ? 24 * 60 : startMin + item.defaultMinutes
      endMin = Math.max(endMin, startMin + 15)
      return { id: item.id, startMin, endMin, column: 0, columns: 1 }
    })
    .sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin)

  let cluster: typeof placed = []
  let clusterEnd = -1
  const closeCluster = () => {
    const columnEnds: number[] = []
    for (const item of cluster) {
      let column = columnEnds.findIndex((end) => end <= item.startMin)
      if (column === -1) { column = columnEnds.length; columnEnds.push(0) }
      columnEnds[column] = item.endMin
      item.column = column
    }
    for (const item of cluster) item.columns = Math.max(1, columnEnds.length)
    cluster = []
  }
  for (const item of placed) {
    if (cluster.length > 0 && item.startMin >= clusterEnd) closeCluster()
    cluster.push(item)
    clusterEnd = Math.max(clusterEnd, item.endMin)
  }
  closeCluster()
  return placed
}

/** Visible hours: 08:00–20:00 by default, widened to the earliest / latest item (whole hours). */
export function visibleRange(placed: PlacedItem[]): { start: number; end: number } {
  let start = DEFAULT_DAY_START
  let end = DEFAULT_DAY_END
  for (const item of placed) {
    start = Math.min(start, Math.floor(item.startMin / 60) * 60)
    end = Math.max(end, Math.min(24 * 60, Math.ceil(item.endMin / 60) * 60))
  }
  return { start, end }
}
