/**
 * Pure deal logic: parse provider responses, decide whether a fare is a deal,
 * choose which fares are worth a paid price check, and word the alert.
 * No network and no clock in here, so all of it is unit-tested.
 */

import { CONTINENTS, placeOf, type Continent } from './airports.js'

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

/**
 * Where the user wants to fly. `kind` is relative to their home country;
 * the lists narrow it further. An empty scope means anywhere in the world.
 */
export type Scope = {
  readonly kind: 'anywhere' | 'domestic' | 'international'
  /** ISO two-letter codes. With `continents`, a fare may match either list. */
  readonly countries: ReadonlyArray<string>
  readonly continents: ReadonlyArray<Continent>
  readonly excludeCountries: ReadonlyArray<string>
}

export const ANYWHERE: Scope = { kind: 'anywhere', countries: [], continents: [], excludeCountries: [] }

/** True when the scope filters nothing out. */
export const isOpen = (scope: Scope): boolean =>
  scope.kind === 'anywhere' && scope.countries.length + scope.continents.length + scope.excludeCountries.length === 0

/** Validate and tidy a scope from a tool call or saved state. Throws on values it cannot read. */
/**
 * The three scopes, and the other words the model sends for them: it wrote
 * "abroad" for international in an eval run (2026-12-12), which used to be
 * refused.
 */
const SCOPE_WORDS: Readonly<Record<string, Scope['kind']>> = {
  anywhere: 'anywhere', any: 'anywhere', all: 'anywhere', everywhere: 'anywhere', global: 'anywhere', worldwide: 'anywhere', world: 'anywhere',
  domestic: 'domestic', home: 'domestic', 'home country': 'domestic', national: 'domestic', 'in country': 'domestic',
  international: 'international', abroad: 'international', overseas: 'international', foreign: 'international', intl: 'international',
}

export function toScope(input: { kind?: unknown; countries?: unknown; continents?: unknown; excludeCountries?: unknown }): Scope {
  const said = input.kind === undefined || input.kind === null ? 'anywhere' : String(input.kind).toLowerCase().replace(/[^a-z]+/g, ' ').trim()
  const kind = Object.hasOwn(SCOPE_WORDS, said) ? SCOPE_WORDS[said] : undefined
  if (!kind) throw new Error('scope must be anywhere, domestic or international')
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [])
  const countryCodes = (value: unknown): string[] => {
    const codes = [...new Set(list(value).map((code) => (code.toUpperCase() === 'UK' ? 'GB' : code.toUpperCase())))]
    if (codes.some((code) => !/^[A-Z]{2}$/.test(code))) throw new Error('countries must be two-letter ISO codes, e.g. JP or MX')
    return codes
  }
  const continents = [...new Set(list(input.continents).map((name) => name.toLowerCase().replace(/[\s-]+/g, '_')))]
  if (continents.some((name) => !CONTINENTS.includes(name as Continent))) {
    throw new Error(`continents must be from: ${CONTINENTS.join(', ')}`)
  }
  return {
    kind,
    countries: countryCodes(input.countries),
    continents: continents as Continent[],
    excludeCountries: countryCodes(input.excludeCountries),
  }
}

/**
 * US territories have their own ISO codes, but a flight there from the US is
 * a domestic trip: no passport, no customs.
 */
const TERRITORY_OF: Readonly<Record<string, string>> = { PR: 'US', VI: 'US', GU: 'US', MP: 'US', AS: 'US' }
const nation = (country: string): string => TERRITORY_OF[country] ?? country

/** The country the fares start from, or null when none of the origins is in the airport table. */
export function homeCountry(fares: ReadonlyArray<Fare>): string | null {
  for (const fare of fares) {
    const place = placeOf(fare.origin)
    if (place) return nation(place.country)
  }
  return null
}

/** The fare's destination country, or null for an airport the table does not have. */
export const countryOf = (fare: Fare): string | null => placeOf(fare.destination)?.country ?? null

/** True when the fare lands in a known country other than `home`. */
export function isAbroad(fare: Fare, home: string | null): boolean {
  const country = countryOf(fare)
  return country !== null && home !== null && nation(country) !== home
}

/**
 * The cheapest fare abroad from each of the `max` cheapest countries. One per
 * country, because the cheapest fares abroad are otherwise all the nearest
 * neighbour: from San Francisco, five Canadian towns before anywhere else.
 */
export function cheapestAbroad(fares: ReadonlyArray<Fare>, home: string | null, max: number): Fare[] {
  const picked = new Map<string, Fare>()
  for (const fare of [...fares].sort((a, b) => a.price - b.price)) {
    if (picked.size >= max) break
    const country = countryOf(fare)
    if (country && isAbroad(fare, home) && !picked.has(country)) picked.set(country, fare)
  }
  return [...picked.values()]
}

/** Whether a fare's destination is inside the scope. A destination that cannot be placed never matches a filter. */
export function inScope(fare: Fare, scope: Scope, home: string | null): boolean {
  if (isOpen(scope)) return true
  const place = placeOf(fare.destination)
  if (!place) return false
  if (scope.excludeCountries.includes(place.country)) return false
  if (scope.kind === 'domestic' && nation(place.country) !== home) return false
  if (scope.kind === 'international' && (home === null || nation(place.country) === home)) return false
  if (scope.countries.length + scope.continents.length === 0) return true
  return scope.countries.includes(place.country) || (place.continent !== null && scope.continents.includes(place.continent))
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

export const CABINS = ['economy', 'premium_economy', 'business', 'first'] as const
export type Cabin = (typeof CABINS)[number]

/** One round trip with fixed dates that the user asked to have watched. */
export type TrackedTrip = {
  readonly id: string
  /** Destination as the user would say it, e.g. "Lisbon". */
  readonly city: string
  readonly origin: string
  readonly destination: string
  readonly departDate: string
  readonly returnDate: string
  /** What the user paid, when the trip is booked. A price drop is measured against this. */
  readonly paidUsd: number | null
  /** For a trip not booked yet: alert at or under this price. */
  readonly targetUsd: number | null
  readonly nonstop: boolean
  /** Two-character airline code. Null compares with every airline. */
  readonly airline: string | null
  readonly cabin: Cabin
  readonly addedOn: string
  /** The lowest fare on the first check: the reference when nothing was paid and no target was set. */
  readonly startUsd: number | null
  readonly lastUsd: number | null
  readonly lastChecked: string | null
  /** The price in the last alert. The next alert needs a further fall. */
  readonly alertedUsd: number | null
}

/** A fall this large from the reference price is worth a text. */
export const PRICE_DROP = 0.1
/** After an alert, the price has to fall this much further before the next one. */
export const FURTHER_DROP = 0.05

export type PriceDrop = {
  /** The price the fall is measured from. */
  readonly from: number
  readonly kind: 'paid' | 'target' | 'start'
}

/**
 * Whether `price` is worth a text for this trip, and against what.
 *
 * - Booked: 10% or more under what was paid.
 * - Planned with a target: at or under the target.
 * - Planned without one: 10% or more under the price when tracking started.
 *
 * Once alerted, nothing more until the price is 5% under the alerted price.
 */
export function priceDrop(trip: TrackedTrip, price: number): PriceDrop | null {
  if (trip.alertedUsd !== null && price > trip.alertedUsd * (1 - FURTHER_DROP)) return null
  if (trip.paidUsd !== null) return price <= trip.paidUsd * (1 - PRICE_DROP) ? { from: trip.paidUsd, kind: 'paid' } : null
  if (trip.targetUsd !== null) return price <= trip.targetUsd ? { from: trip.targetUsd, kind: 'target' } : null
  if (trip.startUsd !== null && price <= trip.startUsd * (1 - PRICE_DROP)) return { from: trip.startUsd, kind: 'start' }
  return null
}

/** "nonstop UA fare", "business fare": what the tracked price is the lowest of. */
export function fareWords(trip: Pick<TrackedTrip, 'cabin' | 'nonstop' | 'airline'>): string {
  return [trip.cabin === 'economy' ? '' : trip.cabin.replace('_', ' '), trip.nonstop ? 'nonstop' : '', trip.airline ?? '', 'fare'].filter(Boolean).join(' ')
}

/** The text for a tracked trip whose price fell: three bubbles, like a deal alert. */
export function formatTripAlert(trip: TrackedTrip, price: number, drop: PriceDrop, verdict: Verdict | null): string {
  const where = `${trip.city} (${trip.origin}–${trip.destination}), ${formatDates(trip.departDate, trip.returnDate)}`
  // Said as the lowest fare for the dates, because it is not known to be the user's own flight.
  const now = `The lowest ${fareWords(trip)} for those dates is now $${round(price)}`
  const off = `$${round(drop.from - price)} (${Math.round((1 - price / drop.from) * 100)}%)`
  const usual = verdict ? ` ${verdict.reason}` : ''
  const lines =
    drop.kind === 'paid'
      ? [
          `Price drop on your booked trip: ${where}.`,
          `${now}, ${off} under the $${round(drop.from)} you paid. If that is your flight, ask the airline about a credit for the difference.`,
        ]
      : drop.kind === 'target'
        ? [`Your tracked trip hit your price: ${where}.`, `${now}, against your $${round(drop.from)} target.${usual}`]
        : [`Your tracked trip dropped: ${where}.`, `${now}, down ${off} from $${round(drop.from)} when you started tracking.${usual}`]
  return [...lines, `Check it: ${googleFlightsUrl(trip)}`].join('\n\n')
}

/** The alert text: plain text, at most three iMessage bubbles (blank line = new bubble). */
export function formatAlert(fare: Fare, verdict: Verdict, watched = false): string {
  // The verdict price is the live one. Name the scanned airline only when the
  // scanned fare is close to it, since a far-off price means other flights.
  const sameFare = Math.abs(fare.price - verdict.price) <= verdict.price * 0.15
  const trip = [formatDates(fare.departDate, fare.returnDate), ...(sameFare ? [fare.airline, stopsLabel(fare.stops)] : [])]
    .filter(Boolean)
    .join(', ')
  return [
    `${watched ? 'Watchlist deal' : 'Deal'} from ${fare.originCity}: ${fare.city} for $${round(verdict.price)} round trip.`,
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
