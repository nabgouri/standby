/**
 * What Standby does with flight data: scan cheap fares from a home airport,
 * check a fare against its route's usual price, find today's deal, and
 * re-price a fare live. Each step is one paid Monid call; the per-user daily
 * caps below keep one texter from draining the wallet.
 */

import { airportsIn, GATEWAYS, gatewaysIn } from './airports.js'
import { cityCode } from './cities.js'
import {
  addDays,
  ANYWHERE,
  CABINS,
  daysBetween,
  formatAlert,
  formatTripAlert,
  googleFlightsUrl,
  homeCountry,
  inScope,
  isAbroad,
  isOpen,
  isoDay,
  judge,
  parseDestinations,
  parsePriceInsights,
  pickCandidates,
  priceDrop,
  toScope,
  type Cabin,
  type Fare,
  type PriceDrop,
  type Scope,
  type TrackedTrip,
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
  /** Where the daily check looks. Defaults to anywhere. */
  readonly scope: Scope
}

export const DEFAULT_STAY = { min: 3, max: 10 }

/**
 * Paid calls one user may trigger per day (UTC). Tracked trips have their own
 * count, so watching them never uses up the checks the user's questions need.
 */
export const DAILY_LIMITS = { scan: 15, check: 9, reprice: 5, track: 8 } as const
/** Price checks per daily deal run: up to three $0.002 scan calls + up to 3 x $0.015. */
export const CHECKS_PER_RUN = 3
/** The most destinations on a watchlist, and how many of the daily checks they may take. */
export const MAX_WATCHLIST = 10
export const WATCH_CHECKS_PER_RUN = 2
/** The most trips tracked at once, and the days between two price checks of the same trip. */
export const MAX_TRACKED_TRIPS = 5
export const TRACK_EVERY_DAYS = 2
/** Destinations per scan call (the most Jinko returns) and the most calls one scan may make. */
export const SCAN_PAGE = 100
export const MAX_SCAN_PAGES = 3
/** The most airport codes sent in one call when a scan is limited to named places. */
export const MAX_DESTINATION_CODES = 50
/** Days before the same destination is price-checked or alerted again. */
export const RECHECK_AFTER_DAYS = 3
export const REALERT_AFTER_DAYS = 7

export class LimitError extends Error {
  constructor(kind: keyof typeof DAILY_LIMITS) {
    super(`Daily limit reached for ${kind} lookups. Try again tomorrow.`)
    this.name = 'LimitError'
  }
}

type Kind = keyof typeof DAILY_LIMITS
const KINDS = Object.keys(DAILY_LIMITS) as Kind[]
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
    scope: savedScope(raw.scope),
  }
}

/** A profile saved before scopes existed, or with one that no longer reads, watches anywhere. */
function savedScope(raw: unknown): Scope {
  try {
    return toScope(asRecord(raw))
  } catch {
    return ANYWHERE
  }
}

/** Normalise and save a profile. Throws on codes that are not three letters and on a scope it cannot read. */
export async function saveProfile(
  store: Store,
  input: {
    homeAirports: ReadonlyArray<string>
    maxPriceUsd?: number | null
    minStayDays?: number
    maxStayDays?: number
    nonstopOnly?: boolean
    scope?: Parameters<typeof toScope>[0]
  },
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
    scope: input.scope ? toScope(input.scope) : ANYWHERE,
  }
  await store.set('profile', profile)
  return profile
}

/**
 * Forget the user: their profile, watchlist, tracked trips and which
 * destinations were checked or alerted. Today's usage count stays, so starting
 * over cannot be used to get around the daily caps.
 */
export async function clearProfile(store: Store): Promise<void> {
  for (const key of ['profile', 'checked', 'alerted', 'watchlist', 'trips']) await store.set(key, null)
}

/** Count one paid call against today's cap, or throw `LimitError`. */
async function spend(store: Store, kind: Kind, today: string): Promise<void> {
  const raw = asRecord(await store.get('usage'))
  const count = (name: Kind): number => (raw.day === today ? Number(raw[name]) || 0 : 0)
  const usage = Object.fromEntries(KINDS.map((name) => [name, count(name)])) as Record<Kind, number>
  if (usage[kind] >= DAILY_LIMITS[kind]) throw new LimitError(kind)
  usage[kind] += 1
  await store.set('usage', { day: today, ...usage })
}

const iataCode = (raw: string, what: string): string => {
  const code = raw.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) throw new Error(`${what} must be a three-letter IATA code, e.g. LIS or TYO`)
  return code
}

/**
 * A watchlist entry as a code. The tool asks for IATA codes, but the model
 * sometimes sends "Tokyo", so a city name the table knows is accepted too.
 * Three capitals are always a code; "goa" in lower case is the city (GOI), not
 * Genoa's airport (GOA).
 */
const watchCode = (raw: string): string => {
  const text = raw.trim()
  if (/^[A-Z]{3}$/.test(text)) return text
  const city = cityCode(text)
  if (city) return city
  if (/^[a-z]{3}$/i.test(text)) return text.toUpperCase()
  throw new Error(
    `A watchlist entry must be a three-letter IATA code, e.g. LIS or TYO. "${text}" is not one, and is not a city this tool knows by name. For a country, send the codes of its main cities.`,
  )
}

/** The places the user wants checked first every day, as IATA city or airport codes. */
export async function loadWatchlist(store: Store): Promise<string[]> {
  const raw = await store.get('watchlist')
  const codes = Array.isArray(raw) ? raw.filter((code): code is string => typeof code === 'string' && /^[A-Z]{3}$/.test(code)) : []
  return [...new Set(codes)].slice(0, MAX_WATCHLIST)
}

/** Add to and remove from the watchlist, and return what it now holds. Throws on a bad code or a full list. */
export async function updateWatchlist(
  store: Store,
  change: { add?: ReadonlyArray<string> | undefined; remove?: ReadonlyArray<string> | undefined },
): Promise<string[]> {
  const remove = new Set((change.remove ?? []).map(watchCode))
  const add = (change.add ?? []).map(watchCode)
  const list = [...new Set([...(await loadWatchlist(store)), ...add])].filter((code) => !remove.has(code))
  if (list.length > MAX_WATCHLIST) throw new Error(`The watchlist holds at most ${MAX_WATCHLIST} places. Remove one first.`)
  await store.set('watchlist', list)
  return list
}

export type ScanOptions = {
  readonly today: string
  /** Departure window, YYYY-MM-DD. Defaults to 2 weeks to 4 months out. */
  readonly departFrom?: string
  readonly departTo?: string
  readonly maxPriceUsd?: number | null
  /** Limit the scan to these IATA codes. Omit to scan everywhere. */
  readonly destinations?: ReadonlyArray<string>
  /** Keep only fares inside this scope. Defaults to anywhere. */
  readonly scope?: Scope
  /** When paging through the price list, stop once this many fares match. Default 20. */
  readonly want?: number
  /**
   * With no scope, also ask for one half of the world's main airports
   * (0 or 1), so the result holds long-haul fares next to the nearby ones.
   */
  readonly gatewayHalf?: number
}

/** Split a list into runs of at most `size`. */
function batches(codes: ReadonlyArray<string>, size: number): string[][] {
  const out: string[][] = []
  for (let i = 0; i < codes.length; i += size) out.push(codes.slice(i, i + size))
  return out
}

/**
 * Which destination lists a scan asks for, one call each. An empty answer
 * means a plain scan with no list, which returns the cheapest places near the
 * origin and nothing far away.
 */
function destinationLists(scope: Scope, options: ScanOptions): string[][] {
  if (options.destinations?.length) return batches(options.destinations, MAX_DESTINATION_CODES)
  if (isOpen(scope)) return []
  const named = [
    ...new Set([...gatewaysIn(scope.continents), ...airportsIn(scope.countries, MAX_DESTINATION_CODES, MAX_SCAN_PAGES)]),
  ]
  if (named.length > 0) return batches(named, MAX_DESTINATION_CODES)
  // Abroad, nowhere in particular: the world's main airports. Home-country ones are filtered out afterwards.
  if (scope.kind === 'international') return batches(GATEWAYS, MAX_DESTINATION_CODES)
  return []
}

/**
 * Cheapest cached round-trip fares from the home airports, cheapest first
 * (Jinko, $0.002 a call, at most `MAX_SCAN_PAGES` calls).
 *
 * Jinko has no country or region filter, and a scan with no destination list
 * only returns the cheapest places near the origin. So a scope is applied
 * here, in one of two ways:
 *
 * - Named cities or countries, a continent, or "abroad": airports are sent as
 *   destination lists, `MAX_DESTINATION_CODES` to a call, and the results are
 *   filtered. A far-away place is found however expensive it is.
 * - Domestic, or anywhere with only exclusions: the plain scan is read a page
 *   at a time until enough fares match.
 */
export async function scanFares(monid: Monid, store: Store, profile: Profile, options: ScanOptions): Promise<Fare[]> {
  const scope = options.scope ?? ANYWHERE
  const want = options.want ?? 20
  const maxTotal = options.maxPriceUsd ?? profile.maxPriceUsd
  const scan = (extra: Record<string, unknown>): Promise<unknown> =>
    monid.run(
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
          limit: SCAN_PAGE,
          ...extra,
          ...(maxTotal ? { max_total: maxTotal } : {}),
          ...(profile.nonstopOnly ? { direct_only: true } : {}),
        },
      },
      0.01,
    )
  /** Count one call against the cap. False when the cap is hit after an earlier call, so that call's fares still count. */
  const pay = async (first: boolean): Promise<boolean> => {
    try {
      await spend(store, 'scan', options.today)
      return true
    } catch (error) {
      if (!first && error instanceof LimitError) return false
      throw error
    }
  }
  const cheapestFirst = (fares: Fare[]): Fare[] => fares.sort((a, b) => a.price - b.price)

  // The plain scan first when it is wanted alongside a list, then the lists.
  const half = isOpen(scope) && !options.destinations?.length ? options.gatewayHalf : undefined
  const calls: Array<Record<string, unknown>> = [
    ...(half === undefined ? [] : [{}, { destinations: batches(GATEWAYS, MAX_DESTINATION_CODES)[Math.abs(half) % 2]! }]),
    ...destinationLists(scope, options).map((destinations) => ({ destinations })),
  ].slice(0, MAX_SCAN_PAGES)
  if (calls.length > 0) {
    const paid: Array<Record<string, unknown>> = []
    for (const call of calls) {
      if (!(await pay(paid.length === 0))) break
      paid.push(call)
    }
    const fares = (await Promise.all(paid.map(scan))).flatMap(parseDestinations)
    const home = homeCountry(fares)
    // The same airport can come back from two calls; keep its cheapest fare.
    const cheapest = new Map<string, Fare>()
    for (const fare of fares) {
      if (!inScope(fare, scope, home)) continue
      const seen = cheapest.get(fare.destination)
      if (!seen || fare.price < seen.price) cheapest.set(fare.destination, fare)
    }
    return cheapestFirst([...cheapest.values()])
  }

  const matches: Fare[] = []
  let home: string | null = null
  for (let page = 0; page < MAX_SCAN_PAGES; page++) {
    if (!(await pay(page === 0))) break
    const output = await scan(page > 0 ? { offset: page * SCAN_PAGE } : {})
    const fares = parseDestinations(output)
    home ??= homeCountry(fares)
    matches.push(...fares.filter((fare) => inScope(fare, scope, home)))
    const returned = Array.isArray(asRecord(output).destinations) ? (asRecord(output).destinations as unknown[]).length : 0
    if (isOpen(scope) || matches.length >= want || returned < SCAN_PAGE) break
  }
  return cheapestFirst(matches)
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
  options: {
    today: string
    fallbackPrice?: number
    nonstopOnly?: boolean | undefined
    /** Only this airline's fares, as a two-character code. */
    airline?: string | null
    cabin?: Cabin
    /** Which daily cap the call counts against. Tracked trips have their own. */
    kind?: 'check' | 'track'
  },
): Promise<Verdict | null> {
  if (!trip.returnDate) throw new Error('return_date is required: Standby checks round trips')
  await spend(store, options.kind ?? 'check', options.today)
  const cabin = CABINS.indexOf(options.cabin ?? 'economy')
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
        ...(options.airline ? { include_airlines: options.airline } : {}),
        // 1 is economy, the provider's default; 2 to 4 are premium economy, business and first.
        ...(cabin > 0 ? { travel_class: String(cabin + 1) } : {}),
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
      readonly deal: {
        readonly fare: Fare
        readonly verdict: Verdict
        /** True when the destination is on the user's watchlist. */
        readonly watched: boolean
        readonly alertText: string
      }
      readonly checked: ReadonlyArray<string>
    }

/**
 * The deal run: scan, price-check up to three fresh destinations, and return
 * the best deal or none. `scheduled` runs alert at most once a day and never
 * repeat a destination within a week.
 *
 * Watchlist places are scanned by name on top of the scope and take up to
 * `WATCH_CHECKS_PER_RUN` of the checks, the one waiting longest first; a deal
 * there is sent ahead of any other. A one-off `scope` leaves the watchlist out.
 */
export async function findDeal(
  monid: Monid,
  store: Store,
  profile: Profile,
  options: { now: Date; scheduled: boolean; scope?: Scope },
): Promise<DealResult> {
  const today = isoDay(options.now)
  const alerted = asRecord(await store.get('alerted')) as DayMap
  if (options.scheduled && Object.values(alerted).includes(today)) {
    return { deal: null, reason: 'Already sent an alert today.', checked: [] }
  }

  const scope = options.scope ?? profile.scope
  // Alternate days between the two halves of the world's main airports.
  const dayIndex = daysBetween('2026-01-01', today)
  const fares = await scanFares(monid, store, profile, { today, scope, gatewayHalf: dayIndex })
  const watching = options.scope ? [] : await loadWatchlist(store)
  let watchFares: Fare[] = []
  if (watching.length > 0) {
    try {
      watchFares = await scanFares(monid, store, profile, { today, destinations: watching })
    } catch (error) {
      // Out of scans for today: go on with what the main scan found.
      if (!(error instanceof LimitError)) throw error
    }
  }
  if (fares.length === 0 && watchFares.length === 0) {
    const reason = isOpen(scope) ? 'No fares found from the home airport.' : 'No fares found in that part of the world.'
    return { deal: null, reason, checked: [] }
  }

  const checked = asRecord(await store.get('checked')) as DayMap
  // An alerted destination stays out for a week, a checked one for three days.
  const isFresh = (fare: Fare): boolean => {
    const day = alerted[fare.destination]
    return !day || daysBetween(day, today) >= REALERT_AFTER_DAYS
  }
  // Watchlist places first: not the cheapest but the one waiting longest, so every place gets its turn.
  const watchPicks = watchFares
    .filter((fare) => fare.returnDate && isFresh(fare) && checked[fare.destination] !== today)
    .sort((a, b) => (checked[a.destination] ?? '').localeCompare(checked[b.destination] ?? '') || a.price - b.price)
    .slice(0, WATCH_CHECKS_PER_RUN)
  const watched = new Set(watchFares.map((fare) => fare.destination))
  const slots = CHECKS_PER_RUN - watchPicks.length
  const fresh = fares.filter((fare) => isFresh(fare) && !watchPicks.some((pick) => pick.destination === fare.destination))
  const pick = (from: ReadonlyArray<Fare>, max: number): Fare[] =>
    pickCandidates(from, { checked, today, max, recheckAfterDays: RECHECK_AFTER_DAYS })
  // The cheapest fares are nearly always short domestic hops. When the user
  // has not narrowed the scope, hold one of the checks for the cheapest fare
  // abroad, so long-haul routes get their turn too.
  const home = homeCountry([...fares, ...watchFares])
  const abroad = isOpen(scope) ? fresh.filter((fare) => isAbroad(fare, home)) : []
  const far = pick(abroad, slots)
  const near = pick(abroad.length ? fresh.filter((fare) => !isAbroad(fare, home)) : fresh, slots)
  let farTake = Math.min(far.length, Math.max(1, slots - near.length))
  // With one check left after the watchlist, near and far take turns by day.
  if (slots === 1 && near.length > 0 && dayIndex % 2 === 0) farTake = 0
  const candidates = [...watchPicks, ...near.slice(0, slots - farTake), ...far.slice(0, farTake)]

  const deals: Array<{ fare: Fare; verdict: Verdict; watched: boolean }> = []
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
    if (verdict?.isDeal && (!profile.maxPriceUsd || verdict.price <= profile.maxPriceUsd)) {
      deals.push({ fare, verdict, watched: watched.has(fare.destination) })
    }
  }
  await store.set('checked', prune(checked, today))

  if (deals.length === 0) {
    return { deal: null, reason: 'Nothing is below its usual price today.', checked: names }
  }
  // A watchlist place first, then the best grade, then the deepest cut: $300 off a long-haul fare beats $5 off a short hop.
  const best = deals.sort(
    (a, b) =>
      Number(b.watched) - Number(a.watched) ||
      rank(b.verdict) - rank(a.verdict) ||
      discount(b.verdict) - discount(a.verdict) ||
      a.verdict.price - b.verdict.price,
  )[0]!
  alerted[best.fare.destination] = today
  await store.set('alerted', prune(alerted, today))
  return { deal: { ...best, alertText: formatAlert(best.fare, best.verdict, best.watched) }, checked: names }
}

const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))

function readTrip(value: unknown): TrackedTrip | null {
  const raw = asRecord(value)
  const str = (field: unknown): string => (typeof field === 'string' ? field : '')
  const usd = (field: unknown): number | null => (typeof field === 'number' && Number.isFinite(field) ? field : null)
  const [origin, destination, departDate, returnDate] = [str(raw.origin), str(raw.destination), str(raw.departDate), str(raw.returnDate)]
  if (!origin || !destination || !isDay(departDate) || !isDay(returnDate)) return null
  return {
    id: str(raw.id) || tripId(destination, departDate),
    city: str(raw.city) || destination,
    origin,
    destination,
    departDate,
    returnDate,
    paidUsd: usd(raw.paidUsd),
    targetUsd: usd(raw.targetUsd),
    nonstop: raw.nonstop === true,
    airline: str(raw.airline) || null,
    cabin: CABINS.includes(raw.cabin as Cabin) ? (raw.cabin as Cabin) : 'economy',
    addedOn: str(raw.addedOn),
    startUsd: usd(raw.startUsd),
    lastUsd: usd(raw.lastUsd),
    lastChecked: str(raw.lastChecked) || null,
    alertedUsd: usd(raw.alertedUsd),
  }
}

/** "LIS-05-03": short enough to say back, and the same trip tracked twice replaces itself. */
const tripId = (destination: string, departDate: string): string => `${destination}-${departDate.slice(5)}`

/** The trips being tracked. One that has already departed is left out. */
export async function loadTrips(store: Store, today: string): Promise<TrackedTrip[]> {
  const raw = await store.get('trips')
  return (Array.isArray(raw) ? raw : [])
    .map(readTrip)
    .filter((trip): trip is TrackedTrip => trip !== null && trip.departDate >= today)
    .slice(0, MAX_TRACKED_TRIPS)
}

export type TripCheck = { readonly trip: TrackedTrip; readonly verdict: Verdict | null; readonly drop: PriceDrop | null }

/** Price one tracked trip ($0.015) and work out whether the new price is worth a text. */
async function refreshTrip(monid: Monid, store: Store, trip: TrackedTrip, today: string): Promise<TripCheck> {
  const verdict = await checkTrip(monid, store, trip, {
    today,
    nonstopOnly: trip.nonstop,
    airline: trip.airline,
    cabin: trip.cabin,
    kind: 'track',
  })
  if (!verdict) return { trip: { ...trip, lastChecked: today }, verdict: null, drop: null }
  const drop = priceDrop(trip, verdict.price)
  return {
    trip: {
      ...trip,
      startUsd: trip.startUsd ?? verdict.price,
      lastUsd: verdict.price,
      lastChecked: today,
      alertedUsd: drop ? verdict.price : trip.alertedUsd,
    },
    verdict,
    drop,
  }
}

export type TripInput = {
  readonly origin: string
  readonly destination: string
  readonly city?: string | undefined
  readonly departDate: string
  readonly returnDate: string
  readonly paidUsd?: number | undefined
  readonly targetUsd?: number | undefined
  readonly nonstop?: boolean | undefined
  readonly airline?: string | undefined
  readonly cabin?: string | undefined
}

/**
 * Start tracking a trip and price it once, so the user hears the current
 * price straight away. Tracking the same destination and departure day again
 * replaces the earlier entry. `note` says so when the first price is missing.
 */
export async function trackTrip(
  monid: Monid,
  store: Store,
  input: TripInput,
  today: string,
): Promise<TripCheck & { readonly note: string | null }> {
  const origin = iataCode(input.origin, 'origin')
  const destination = iataCode(input.destination, 'destination')
  if (!isDay(input.departDate) || !isDay(input.returnDate)) throw new Error('Dates must be YYYY-MM-DD.')
  if (input.departDate < today) throw new Error('That trip has already departed.')
  if (input.returnDate < input.departDate) throw new Error('return_date is before depart_date.')
  const airline = input.airline?.trim().toUpperCase() || null
  if (airline && !/^[A-Z0-9]{2}$/.test(airline)) throw new Error('airline must be a two-character airline code, e.g. UA or B6')
  const cabin = (input.cabin?.trim().toLowerCase().replace(/[\s-]+/g, '_') || 'economy') as Cabin
  if (!CABINS.includes(cabin)) throw new Error(`cabin must be one of: ${CABINS.join(', ')}`)
  const usd = (value: number | undefined): number | null => (value && value > 0 ? value : null)
  const paidUsd = usd(input.paidUsd)

  const id = tripId(destination, input.departDate)
  const others = (await loadTrips(store, today)).filter((trip) => trip.id !== id)
  if (others.length >= MAX_TRACKED_TRIPS) throw new Error(`Standby tracks at most ${MAX_TRACKED_TRIPS} trips at once. Stop tracking one first.`)
  const trip: TrackedTrip = {
    id,
    city: input.city?.trim() || destination,
    origin,
    destination,
    departDate: input.departDate,
    returnDate: input.returnDate,
    paidUsd,
    // A booked trip is measured against what was paid, so a target means nothing for it.
    targetUsd: paidUsd === null ? usd(input.targetUsd) : null,
    nonstop: input.nonstop === true,
    airline,
    cabin,
    addedOn: today,
    startUsd: null,
    lastUsd: null,
    lastChecked: null,
    alertedUsd: null,
  }
  // Saved before the paid call, so a failed price check does not lose the trip.
  await store.set('trips', [...others, trip])
  let first: TripCheck
  try {
    first = await refreshTrip(monid, store, trip, today)
  } catch (error) {
    const note =
      error instanceof LimitError
        ? "Today's tracking lookups are used up. The first price check runs with the next daily check."
        : `The first price check failed (${error instanceof Error ? error.message : String(error)}). It runs again with the next daily check.`
    return { trip, verdict: null, drop: null, note }
  }
  await store.set('trips', [...others, first.trip])
  return { ...first, note: first.verdict ? null : 'No price record for that route and those dates yet.' }
}

/** Stop tracking a trip, by its id or by its destination when only one trip goes there. */
export async function stopTracking(store: Store, which: string, today: string): Promise<{ removed: TrackedTrip | null; trips: TrackedTrip[] }> {
  const trips = await loadTrips(store, today)
  const wanted = which.trim().toUpperCase()
  const matches = trips.filter((trip) => trip.id.toUpperCase() === wanted)
  const found = matches.length ? matches : trips.filter((trip) => trip.destination === wanted)
  if (found.length > 1) throw new Error(`More than one tracked trip goes to ${wanted}. Use its trip_id: ${found.map((trip) => trip.id).join(', ')}.`)
  const removed = found[0] ?? null
  const kept = trips.filter((trip) => trip !== removed)
  if (removed) await store.set('trips', kept)
  return { removed, trips: kept }
}

/**
 * Re-price the tracked trips that are due and say which fell enough to text
 * about. The daily run (`scheduled`) checks a trip every `TRACK_EVERY_DAYS`;
 * asked by the user, it checks every trip not already checked today. Stops
 * quietly when the day's tracking lookups run out.
 */
export async function checkTrackedTrips(
  monid: Monid,
  store: Store,
  options: { today: string; scheduled: boolean },
): Promise<{ trips: TrackedTrip[]; checks: TripCheck[]; alerts: string[] }> {
  const { today } = options
  const trips = await loadTrips(store, today)
  if (trips.length === 0) return { trips, checks: [], alerts: [] }
  const due = trips
    .filter((trip) =>
      options.scheduled ? !trip.lastChecked || daysBetween(trip.lastChecked, today) >= TRACK_EVERY_DAYS : trip.lastChecked !== today,
    )
    .sort((a, b) => (a.lastChecked ?? '').localeCompare(b.lastChecked ?? ''))
  const checks: TripCheck[] = []
  try {
    for (const trip of due) {
      const check = await refreshTrip(monid, store, trip, today)
      checks.push(check)
      trips[trips.indexOf(trip)] = check.trip
    }
  } catch (error) {
    // Out of lookups, or a failure after some trips were priced: keep what there is.
    if (!(error instanceof LimitError) && checks.length === 0) throw error
  }
  await store.set('trips', trips)
  const alerts = checks.flatMap((check) =>
    check.drop && check.trip.lastUsd !== null ? [formatTripAlert(check.trip, check.trip.lastUsd, check.drop, check.verdict)] : [],
  )
  return { trips, checks, alerts }
}

export type DailyRun = {
  readonly deal: DealResult
  /** One text per tracked trip whose price fell. */
  readonly tripAlerts: ReadonlyArray<string>
  /** Everything to send today, or null to stay silent. */
  readonly alertText: string | null
}

/**
 * What the daily loop does: re-price the tracked trips that are due, then
 * look for a deal. Either half failing does not cost the user the other.
 */
export async function dailyRun(monid: Monid, store: Store, profile: Profile, now: Date): Promise<DailyRun> {
  let tripAlerts: string[] = []
  let tripError: unknown = null
  try {
    tripAlerts = (await checkTrackedTrips(monid, store, { today: isoDay(now), scheduled: true })).alerts
  } catch (error) {
    tripError = error
  }
  let deal: DealResult
  try {
    deal = await findDeal(monid, store, profile, { now, scheduled: true })
  } catch (error) {
    // A price drop already found has been recorded as sent, so it must still go out.
    if (tripAlerts.length === 0) throw error
    deal = { deal: null, reason: `The deal check failed: ${error instanceof Error ? error.message : String(error)}`, checked: [] }
  }
  if (tripError && !deal.deal) throw tripError
  const texts = [...tripAlerts, ...(deal.deal ? [deal.deal.alertText] : [])]
  return { deal, tripAlerts, alertText: texts.length ? texts.join('\n\n') : null }
}

const rank = (verdict: Verdict): number => (verdict.grade === 'great' ? 2 : verdict.grade === 'good' ? 1 : 0)

/** How far under its usual price a fare is, as a fraction; 0 when there is no record to compare with. */
function discount(verdict: Verdict): number {
  const usual = verdict.typicalLow ?? verdict.median
  return usual && usual > 0 ? Math.max(0, 1 - verdict.price / usual) : 0
}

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
