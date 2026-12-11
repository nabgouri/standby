/**
 * What Standby does with flight data: scan cheap fares from a home airport,
 * check a fare against its route's usual price, find today's deal, and
 * re-price a fare live. Each step is one paid Monid call; the per-user daily
 * caps below keep one texter from draining the wallet.
 */

import {
  addDays,
  daysBetween,
  formatAlert,
  googleFlightsUrl,
  isoDay,
  judge,
  parseDestinations,
  parsePriceInsights,
  pickCandidates,
  type Fare,
  type Verdict,
} from './deals.js'
import type { Monid } from './monid.js'

/** Per-user key/value store. On Keiki this is `ctx.userState`. */
export interface Store {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type Profile = {
  /** IATA airport or city codes, e.g. ["NYC"] or ["SFO", "OAK"]. */
  readonly homeAirports: ReadonlyArray<string>
  readonly maxPriceUsd: number | null
  readonly minStayDays: number
  readonly maxStayDays: number
  readonly nonstopOnly: boolean
}

export const DEFAULT_STAY = { min: 3, max: 10 }

/** Paid calls one user may trigger per day (UTC). */
export const DAILY_LIMITS = { scan: 15, check: 9, reprice: 5 } as const
/** Price checks per daily deal run: $0.002 scan + up to 3 x $0.015. */
export const CHECKS_PER_RUN = 3
/** Days before the same destination is price-checked or alerted again. */
export const RECHECK_AFTER_DAYS = 3
export const REALERT_AFTER_DAYS = 7

export class LimitError extends Error {
  constructor(kind: keyof typeof DAILY_LIMITS) {
    super(`Daily limit reached for ${kind} lookups. Try again tomorrow.`)
    this.name = 'LimitError'
  }
}

type Usage = { day: string; scan: number; check: number; reprice: number }
type DayMap = Record<string, string>

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

export async function loadProfile(store: Store): Promise<Profile | null> {
  const raw = asRecord(await store.get('profile'))
  const airports = Array.isArray(raw.homeAirports) ? raw.homeAirports.filter((a): a is string => typeof a === 'string') : []
  if (airports.length === 0) return null
  return {
    homeAirports: airports,
    maxPriceUsd: typeof raw.maxPriceUsd === 'number' ? raw.maxPriceUsd : null,
    minStayDays: typeof raw.minStayDays === 'number' ? raw.minStayDays : DEFAULT_STAY.min,
    maxStayDays: typeof raw.maxStayDays === 'number' ? raw.maxStayDays : DEFAULT_STAY.max,
    nonstopOnly: raw.nonstopOnly === true,
  }
}

/** Normalise and save a profile. Throws on codes that are not three letters. */
export async function saveProfile(
  store: Store,
  input: { homeAirports: ReadonlyArray<string>; maxPriceUsd?: number | null; minStayDays?: number; maxStayDays?: number; nonstopOnly?: boolean },
): Promise<Profile> {
  const homeAirports = [...new Set(input.homeAirports.map((code) => code.trim().toUpperCase()))]
  if (homeAirports.length === 0 || homeAirports.some((code) => !/^[A-Z]{3}$/.test(code))) {
    throw new Error('home_airports must be three-letter IATA codes, e.g. JFK or NYC')
  }
  const minStayDays = Math.max(1, Math.round(input.minStayDays ?? DEFAULT_STAY.min))
  const profile: Profile = {
    homeAirports,
    maxPriceUsd: input.maxPriceUsd && input.maxPriceUsd > 0 ? input.maxPriceUsd : null,
    minStayDays,
    maxStayDays: Math.max(minStayDays, Math.round(input.maxStayDays ?? DEFAULT_STAY.max)),
    nonstopOnly: input.nonstopOnly === true,
  }
  await store.set('profile', profile)
  return profile
}

/**
 * Forget the user: their profile and which destinations were checked or
 * alerted. Today's usage count stays, so starting over cannot be used to get
 * around the daily caps.
 */
export async function clearProfile(store: Store): Promise<void> {
  await store.set('profile', null)
  await store.set('checked', null)
  await store.set('alerted', null)
}

/** Count one paid call against today's cap, or throw `LimitError`. */
async function spend(store: Store, kind: keyof typeof DAILY_LIMITS, today: string): Promise<void> {
  const raw = asRecord(await store.get('usage'))
  const usage: Usage =
    raw.day === today
      ? { day: today, scan: Number(raw.scan) || 0, check: Number(raw.check) || 0, reprice: Number(raw.reprice) || 0 }
      : { day: today, scan: 0, check: 0, reprice: 0 }
  if (usage[kind] >= DAILY_LIMITS[kind]) throw new LimitError(kind)
  usage[kind] += 1
  await store.set('usage', usage)
}

export type ScanOptions = {
  readonly today: string
  /** Departure window, YYYY-MM-DD. Defaults to 2 weeks to 4 months out. */
  readonly departFrom?: string
  readonly departTo?: string
  readonly maxPriceUsd?: number | null
  /** Limit the scan to these IATA codes. Omit to scan everywhere. */
  readonly destinations?: ReadonlyArray<string>
  readonly limit?: number
}

/** Cheapest cached round-trip fares from the home airports (Jinko, $0.002). */
export async function scanFares(monid: Monid, store: Store, profile: Profile, options: ScanOptions): Promise<Fare[]> {
  await spend(store, 'scan', options.today)
  const maxTotal = options.maxPriceUsd ?? profile.maxPriceUsd
  const output = await monid.run(
    'jinko',
    '/flights/destinations',
    {
      body: {
        origins: profile.homeAirports,
        trip_type: 'roundtrip',
        departure_date_ranges: [
          { start: options.departFrom ?? addDays(options.today, 14), end: options.departTo ?? addDays(options.today, 120) },
        ],
        stay_days_range: { min: profile.minStayDays, max: profile.maxStayDays },
        currency: 'USD',
        limit: options.limit ?? 20,
        ...(options.destinations?.length ? { destinations: options.destinations } : {}),
        ...(maxTotal ? { max_total: maxTotal } : {}),
        ...(profile.nonstopOnly ? { direct_only: true } : {}),
      },
    },
    0.01,
  )
  return parseDestinations(output)
}

export type Trip = Pick<Fare, 'origin' | 'destination' | 'departDate' | 'returnDate'>

/**
 * Check one trip against its route's usual price (Google Flights via SerpApi,
 * $0.015). Judges Google's live lowest price when there is one, because the
 * scanned fare is cached and can be gone; `fallbackPrice` is used otherwise.
 */
export async function checkTrip(
  monid: Monid,
  store: Store,
  trip: Trip,
  options: { today: string; fallbackPrice?: number; nonstopOnly?: boolean },
): Promise<Verdict | null> {
  if (!trip.returnDate) throw new Error('return_date is required: Standby checks round trips')
  await spend(store, 'check', options.today)
  const output = await monid.run(
    'serpapi',
    '/google/flights',
    {
      queryParams: {
        departure_id: trip.origin,
        arrival_id: trip.destination,
        outbound_date: trip.departDate,
        return_date: trip.returnDate,
        type: '1',
        currency: 'USD',
        hl: 'en',
        gl: 'us',
        ...(options.nonstopOnly ? { stops: '1' } : {}),
        json_restrictor: 'price_insights',
      },
    },
    0.03,
  )
  const insights = parsePriceInsights(output)
  const price = insights?.lowestPrice ?? options.fallbackPrice
  if (!insights || price === undefined) return null
  return judge(price, insights)
}

export type DealResult =
  | { readonly deal: null; readonly reason: string; readonly checked: ReadonlyArray<string> }
  | {
      readonly deal: { readonly fare: Fare; readonly verdict: Verdict; readonly alertText: string }
      readonly checked: ReadonlyArray<string>
    }

/**
 * The daily run: scan, price-check up to three fresh destinations, and return
 * the best deal or none. `scheduled` runs alert at most once a day and never
 * repeat a destination within a week.
 */
export async function findDeal(
  monid: Monid,
  store: Store,
  profile: Profile,
  options: { now: Date; scheduled: boolean },
): Promise<DealResult> {
  const today = isoDay(options.now)
  const alerted = asRecord(await store.get('alerted')) as DayMap
  if (options.scheduled && Object.values(alerted).includes(today)) {
    return { deal: null, reason: 'Already sent an alert today.', checked: [] }
  }

  const fares = await scanFares(monid, store, profile, { today })
  if (fares.length === 0) return { deal: null, reason: 'No fares found from the home airport.', checked: [] }

  const checked = asRecord(await store.get('checked')) as DayMap
  // An alerted destination stays out for a week, a checked one for three days.
  const fresh = fares.filter((fare) => {
    const day = alerted[fare.destination]
    return !day || daysBetween(day, today) >= REALERT_AFTER_DAYS
  })
  const candidates = pickCandidates(fresh, { checked, today, max: CHECKS_PER_RUN, recheckAfterDays: RECHECK_AFTER_DAYS })

  const deals: Array<{ fare: Fare; verdict: Verdict }> = []
  const names: string[] = []
  for (const fare of candidates) {
    let verdict: Verdict | null
    try {
      verdict = await checkTrip(monid, store, fare, { today, fallbackPrice: fare.price, nonstopOnly: profile.nonstopOnly })
    } catch (error) {
      if (error instanceof LimitError) break
      throw error
    }
    checked[fare.destination] = today
    names.push(fare.city)
    if (verdict?.isDeal && (!profile.maxPriceUsd || verdict.price <= profile.maxPriceUsd)) deals.push({ fare, verdict })
  }
  await store.set('checked', prune(checked, today))

  if (deals.length === 0) {
    return { deal: null, reason: 'Nothing is below its usual price today.', checked: names }
  }
  const best = deals.sort((a, b) => rank(b.verdict) - rank(a.verdict) || a.verdict.price - b.verdict.price)[0]!
  alerted[best.fare.destination] = today
  await store.set('alerted', prune(alerted, today))
  return { deal: { ...best, alertText: formatAlert(best.fare, best.verdict) }, checked: names }
}

const rank = (verdict: Verdict): number => (verdict.grade === 'great' ? 2 : verdict.grade === 'good' ? 1 : 0)

/** Drop entries older than two weeks so the maps stay small. */
function prune(map: DayMap, today: string): DayMap {
  const cutoff = addDays(today, -14)
  return Object.fromEntries(Object.entries(map).filter(([, day]) => day >= cutoff))
}

export type LivePrice = {
  /** True when the same flights are still sold; false means the cached fare is gone. */
  readonly sameFlights: boolean
  readonly price: number
  readonly currency: string
  readonly airline: string
  readonly stops: number
  readonly departs: string
  readonly returns: string | null
  readonly fareName: string
  readonly checkedBagIncluded: boolean
  /** The price is held by the seller until this time (ISO). */
  readonly expiresAt: string | null
  readonly bookingSearchUrl: string
}

/** Re-price a scanned fare live (Jinko `/flights/search`, $0.01). Returns the cheapest live offer. */
export async function reprice(monid: Monid, store: Store, offerToken: string, today: string): Promise<LivePrice | null> {
  await spend(store, 'reprice', today)
  const output = asRecord(await monid.run('jinko', '/flights/search', { body: { offer_token: offerToken } }, 0.02))
  const offers = Array.isArray(output.offers) ? output.offers.map(asRecord) : []
  const sameFlights = output.exact_match_found === true

  let best: { offer: Record<string, unknown>; fare: Record<string, unknown>; price: number } | null = null
  // With an exact match, offers[0] is that itinerary; otherwise take the cheapest of all.
  for (const offer of sameFlights ? offers.slice(0, 1) : offers) {
    for (const fare of Array.isArray(offer.fares) ? offer.fares.map(asRecord) : []) {
      const total = asRecord(fare.total_price)
      if (typeof total.value !== 'number') continue
      const price = total.value / 10 ** (typeof total.decimal_places === 'number' ? total.decimal_places : 2)
      if (!best || price < best.price) best = { offer, fare, price }
    }
  }
  if (!best) return null

  const outbound = asRecord(best.offer.outbound)
  const inbound = asRecord(best.offer.inbound)
  const departs = String(outbound.departure_datetime ?? '')
  const returns = inbound.departure_datetime ? String(inbound.departure_datetime) : null
  return {
    sameFlights,
    price: best.price,
    currency: String(asRecord(best.fare.total_price).currency ?? 'USD'),
    airline: String(outbound.airline_name ?? outbound.airline ?? ''),
    stops: Math.max(Number(outbound.stops) || 0, Number(inbound.stops) || 0),
    departs,
    returns,
    fareName: String(best.fare.brand_name ?? ''),
    checkedBagIncluded: best.fare.checked_bag_included === true,
    expiresAt: typeof best.fare.expires_at === 'string' ? best.fare.expires_at : null,
    bookingSearchUrl: googleFlightsUrl({
      origin: String(outbound.origin ?? ''),
      destination: String(outbound.destination ?? ''),
      departDate: departs.slice(0, 10),
      returnDate: returns ? returns.slice(0, 10) : null,
    }),
  }
}
