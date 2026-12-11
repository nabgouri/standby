/**
 * Pure deal logic: parse provider responses, decide whether a fare is a deal,
 * choose which fares are worth a paid price check, and word the alert.
 * No network and no clock in here, so all of it is unit-tested.
 */

export type Fare = {
  /** Destination city, e.g. "Detroit". */
  readonly city: string
  /** Where the trip starts, e.g. "New York". */
  readonly originCity: string
  /** Airports actually flown on the outbound leg. */
  readonly origin: string
  readonly destination: string
  /** Round-trip total for one adult, in `currency`. */
  readonly price: number
  readonly currency: string
  /** Local dates, YYYY-MM-DD. `returnDate` is null on a one-way fare. */
  readonly departDate: string
  readonly returnDate: string | null
  readonly airline: string
  /** The most stops on either leg. */
  readonly stops: number
  /** Jinko token for a live re-price. */
  readonly offerToken: string
}

export type PriceInsights = {
  readonly lowestPrice: number | null
  /** Google's own label: "low", "typical" or "high". */
  readonly priceLevel: string | null
  readonly typicalLow: number | null
  readonly typicalHigh: number | null
  /** Median of Google's price history for the route (about 60 days). */
  readonly median: number | null
}

export type Verdict = {
  readonly isDeal: boolean
  readonly grade: 'great' | 'good' | 'none'
  /** The price the verdict is about. */
  readonly price: number
  readonly typicalLow: number | null
  readonly typicalHigh: number | null
  readonly median: number | null
  /** One plain sentence with the numbers behind the verdict. */
  readonly reason: string
}

/** A fare this far under its 60-day median counts as a deal even inside the usual range. */
export const MEDIAN_DISCOUNT = 0.2

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** Read Jinko `/flights/destinations` output into flat fares, cheapest first. */
export function parseDestinations(output: unknown): Fare[] {
  if (!isRecord(output) || !Array.isArray(output.destinations)) return []
  const fares: Fare[] = []
  for (const entry of output.destinations) {
    if (!isRecord(entry) || !isRecord(entry.lowest_fare)) continue
    const fare = entry.lowest_fare
    const total = isRecord(fare.total) ? fare.total : {}
    const outbound = isRecord(fare.outbound) ? fare.outbound : {}
    const inbound = isRecord(fare.inbound) ? fare.inbound : null
    const cents = num(total.value)
    const departDate = text(outbound.departure_datetime).slice(0, 10)
    const origin = text(outbound.origin)
    const destination = text(outbound.destination)
    if (cents === null || !departDate || !origin || !destination) continue
    fares.push({
      city: text(entry.city_name) || destination,
      originCity: (isRecord(fare.origin) && text(fare.origin.name)) || origin,
      origin,
      destination,
      price: cents / 10 ** (num(total.decimal_places) ?? 2),
      currency: text(total.currency) || 'USD',
      departDate,
      returnDate: inbound ? text(inbound.departure_datetime).slice(0, 10) || null : null,
      airline: text(outbound.airline_name) || text(outbound.airline),
      stops: Math.max(num(outbound.stops) ?? 0, inbound ? (num(inbound.stops) ?? 0) : 0),
      offerToken: text(fare.offer_token),
    })
  }
  return fares.sort((a, b) => a.price - b.price)
}

/** Read the `price_insights` block of SerpApi `/google/flights` output. */
export function parsePriceInsights(output: unknown): PriceInsights | null {
  const block = isRecord(output) && isRecord(output.price_insights) ? output.price_insights : null
  if (!block) return null
  const range = Array.isArray(block.typical_price_range) ? block.typical_price_range : []
  const history = (Array.isArray(block.price_history) ? block.price_history : [])
    .map((point) => (Array.isArray(point) ? num(point[1]) : null))
    .filter((price): price is number => price !== null)
    .sort((a, b) => a - b)
  const mid = Math.floor(history.length / 2)
  const median =
    history.length === 0 ? null : history.length % 2 ? history[mid]! : (history[mid - 1]! + history[mid]!) / 2
  return {
    lowestPrice: num(block.lowest_price),
    priceLevel: text(block.price_level) || null,
    typicalLow: num(range[0]),
    typicalHigh: num(range[1]),
    median,
  }
}

/**
 * Decide whether `price` is a deal against the route's own price record.
 *
 * - great: under the bottom of the usual range.
 * - good:  Google rates it "low", or it is 20% or more under the 60-day median.
 * - none:  everything else. A cheap route at its normal price is not a deal.
 */
export function judge(price: number, insights: PriceInsights): Verdict {
  const { typicalLow, typicalHigh, median, priceLevel } = insights
  const base = { price, typicalLow, typicalHigh, median }
  const usual = typicalLow !== null && typicalHigh !== null ? `$${round(typicalLow)}–$${round(typicalHigh)}` : null

  if (typicalLow !== null && price < typicalLow) {
    return { ...base, isDeal: true, grade: 'great', reason: `Under the usual ${usual ?? `$${round(typicalLow)}+`} for these dates.` }
  }
  if (median !== null && price <= median * (1 - MEDIAN_DISCOUNT)) {
    const off = Math.round((1 - price / median) * 100)
    return { ...base, isDeal: true, grade: 'good', reason: `${off}% under its 60-day median of $${round(median)}.` }
  }
  if (priceLevel === 'low') {
    return { ...base, isDeal: true, grade: 'good', reason: usual ? `Rated low by Google Flights; usual range ${usual}.` : 'Rated low by Google Flights.' }
  }
  return {
    ...base,
    isDeal: false,
    grade: 'none',
    reason: usual ? `Inside the usual ${usual} for these dates.` : 'No sign it is below its normal price.',
  }
}

/**
 * Choose which scanned fares get a paid price check: cheapest first, one per
 * destination, skipping destinations checked in the last `recheckAfterDays`
 * so successive days cover more of the map.
 */
export function pickCandidates(
  fares: ReadonlyArray<Fare>,
  options: { checked: Readonly<Record<string, string>>; today: string; max: number; recheckAfterDays: number },
): Fare[] {
  const seen = new Set<string>()
  const picked: Fare[] = []
  for (const fare of [...fares].sort((a, b) => a.price - b.price)) {
    if (picked.length >= options.max) break
    if (!fare.returnDate || seen.has(fare.destination)) continue
    seen.add(fare.destination)
    const last = options.checked[fare.destination]
    if (last && daysBetween(last, options.today) < options.recheckAfterDays) continue
    picked.push(fare)
  }
  return picked
}

/** The alert text: plain text, at most three iMessage bubbles (blank line = new bubble). */
export function formatAlert(fare: Fare, verdict: Verdict): string {
  // The verdict price is the live one. Name the scanned airline only when the
  // scanned fare is close to it, since a far-off price means other flights.
  const sameFare = Math.abs(fare.price - verdict.price) <= verdict.price * 0.15
  const trip = [formatDates(fare.departDate, fare.returnDate), ...(sameFare ? [fare.airline, stopsLabel(fare.stops)] : [])]
    .filter(Boolean)
    .join(', ')
  return [
    `Deal from ${fare.originCity}: ${fare.city} for $${round(verdict.price)} round trip.`,
    `${verdict.reason} ${trip}.`,
    `Check it: ${googleFlightsUrl(fare)}`,
  ].join('\n\n')
}

export function googleFlightsUrl(fare: Pick<Fare, 'origin' | 'destination' | 'departDate' | 'returnDate'>): string {
  const query = `Flights from ${fare.origin} to ${fare.destination} on ${fare.departDate}${fare.returnDate ? ` through ${fare.returnDate}` : ''}`
  return `https://www.google.com/travel/flights?q=${encodeURIComponent(query)}`
}

export function stopsLabel(stops: number): string {
  return stops === 0 ? 'nonstop' : stops === 1 ? '1 stop' : `${stops} stops`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "Jan 19–24" or "Jan 28–Feb 2". */
export function formatDates(depart: string, back: string | null): string {
  const [, dm, dd] = depart.split('-').map(Number)
  const start = `${MONTHS[(dm ?? 1) - 1]} ${dd}`
  if (!back) return start
  const [, bm, bd] = back.split('-').map(Number)
  return bm === dm ? `${start}–${bd}` : `${start}–${MONTHS[(bm ?? 1) - 1]} ${bd}`
}

/** YYYY-MM-DD for a date, in UTC. */
export function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function addDays(day: string, days: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000))
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

const round = (value: number): number => Math.round(value)
