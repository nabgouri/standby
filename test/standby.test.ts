import { describe, expect, test } from 'bun:test'
import { ANYWHERE, type Scope } from '../src/deals'
import type { Monid, MonidInput } from '../src/monid'
import {
  checkTrackedTrips,
  checkTrip,
  clearProfile,
  DAILY_LIMITS,
  dailyRun,
  findDeal,
  LimitError,
  loadProfile,
  loadTrips,
  loadWatchlist,
  MAX_SCAN_PAGES,
  MAX_TRACKED_TRIPS,
  MAX_WATCHLIST,
  reprice,
  saveProfile,
  scanFares,
  SCAN_PAGE,
  stopTracking,
  trackTrip,
  updateWatchlist,
  type Profile,
  type Store,
  type TripInput,
} from '../src/standby'
// Trimmed from real Jinko responses for New York, recorded 2026-12-10 and 2026-12-11.
import destinations from './fixtures/jinko-destinations.json'
import search from './fixtures/jinko-search.json'

function memoryStore(): Store & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => structuredClone(data.get(key)),
    set: async (key, value) => void data.set(key, structuredClone(value)),
  }
}

type Insights = { lowest_price?: number; price_level?: string; typical_price_range?: number[]; price_history?: number[][] }

/**
 * Answers the scan from the fixture and each price check from `byDestination`.
 * `pages` replaces the fixture: one scan response per page, picked by the request's offset.
 */
function fakeMonid(
  byDestination: Record<string, Insights> = {},
  pages?: ReadonlyArray<unknown>,
  /** Answers a scan that names ten destinations or fewer, as a watchlist scan does. */
  shortList?: unknown,
) {
  const calls: Array<{ provider: string; endpoint: string; input: MonidInput; maxCost: number }> = []
  const monid: Monid = {
    async run(provider, endpoint, input, maxCost) {
      calls.push({ provider, endpoint, input, maxCost })
      if (endpoint === '/flights/destinations') {
        const named = input.body?.destinations as string[] | undefined
        if (shortList !== undefined && named && named.length <= 10) return shortList
        if (!pages) return destinations
        return pages[Number(input.body?.offset ?? 0) / SCAN_PAGE] ?? { destinations: [] }
      }
      if (endpoint === '/flights/search') return search
      const destination = String(input.queryParams?.arrival_id)
      return { price_insights: byDestination[destination] ?? { lowest_price: 150, price_level: 'typical', typical_price_range: [100, 200] } }
    },
  }
  return {
    monid,
    calls,
    scans: () => calls.filter((c) => c.endpoint === '/flights/destinations'),
    checks: () => calls.filter((c) => c.provider === 'serpapi'),
  }
}

/** One destination in Jinko's shape: a round trip from JFK landing at `airport`. */
const dest = (city: string, airport: string, dollars: number) => ({
  city_name: city,
  iata_code: airport,
  lowest_fare: {
    offer_token: `tok-${airport}`,
    origin: { code: 'NYC', name: 'New York' },
    total: { value: dollars * 100, currency: 'USD', decimal_places: 2 },
    outbound: { origin: 'JFK', destination: airport, departure_datetime: '2027-02-10T09:00:00-05:00', airline_name: 'Test Air', stops: 0 },
    inbound: { origin: airport, destination: 'JFK', departure_datetime: '2027-02-17T09:00:00-05:00', airline_name: 'Test Air', stops: 0 },
  },
})

/** A full page of cheap domestic fares, the way a real scan from New York starts. */
const domesticPage = (from: number) => ({
  destinations: Array.from({ length: SCAN_PAGE }, (_, i) => dest(`Town ${from + i}`, ['ORD', 'ATL', 'DEN', 'DFW'][i % 4]!, from + i)),
})

const NYC: Profile = { homeAirports: ['NYC'], maxPriceUsd: null, minStayDays: 3, maxStayDays: 10, nonstopOnly: false, scope: ANYWHERE }
const at = (day: string) => new Date(`${day}T15:00:00Z`)
const scopeOf = (over: Partial<Scope>): Scope => ({ ...ANYWHERE, ...over })

describe('profile', () => {
  test('saves normalised codes and reads them back with defaults', async () => {
    const store = memoryStore()
    await saveProfile(store, { homeAirports: [' jfk', 'JFK', 'ewr'], maxPriceUsd: 400 })
    expect(await loadProfile(store)).toEqual({
      homeAirports: ['JFK', 'EWR'],
      maxPriceUsd: 400,
      minStayDays: 3,
      maxStayDays: 10,
      nonstopOnly: false,
      scope: ANYWHERE,
    })
  })

  test('saves what the daily alerts cover and reads it back', async () => {
    const store = memoryStore()
    await saveProfile(store, { homeAirports: ['NYC'], scope: { kind: 'International', countries: ['uk', 'jp'], continents: ['South America'] } })
    expect((await loadProfile(store))?.scope).toEqual({
      kind: 'international',
      countries: ['GB', 'JP'],
      continents: ['south_america'],
      excludeCountries: [],
    })
  })

  test('rejects a scope it cannot read, and a profile saved before scopes watches anywhere', async () => {
    await expect(saveProfile(memoryStore(), { homeAirports: ['NYC'], scope: { countries: ['Japan'] } })).rejects.toThrow('two-letter ISO codes')
    await expect(saveProfile(memoryStore(), { homeAirports: ['NYC'], scope: { kind: 'nearby' } })).rejects.toThrow('anywhere, domestic or international')
    const store = memoryStore()
    await store.set('profile', { homeAirports: ['NYC'], maxPriceUsd: null, minStayDays: 3, maxStayDays: 10, nonstopOnly: false })
    expect((await loadProfile(store))?.scope).toEqual(ANYWHERE)
  })

  test('rejects anything that is not a three-letter code', async () => {
    await expect(saveProfile(memoryStore(), { homeAirports: ['New York'] })).rejects.toThrow('three-letter IATA codes')
    await expect(saveProfile(memoryStore(), { homeAirports: [] })).rejects.toThrow()
  })

  test('is null before anything is saved', async () => {
    expect(await loadProfile(memoryStore())).toBeNull()
  })
})

describe('clearProfile', () => {
  test('forgets the airport and alert history but keeps today\'s usage count', async () => {
    const store = memoryStore()
    await saveProfile(store, { homeAirports: ['SFO'] })
    await store.set('alerted', { SAN: '2026-12-11' })
    await store.set('checked', { SAN: '2026-12-11' })
    await store.set('usage', { day: '2026-12-11', scan: 2, check: 3, reprice: 0 })
    await updateWatchlist(store, { add: ['TYO'] })
    await store.set('trips', [{ origin: 'SFO', destination: 'LIS', departDate: '2027-05-03', returnDate: '2027-05-10' }])
    await clearProfile(store)
    expect(await loadWatchlist(store)).toEqual([])
    expect(await loadTrips(store, '2026-12-11')).toEqual([])
    expect(await loadProfile(store)).toBeNull()
    expect(await store.get('alerted')).toBeNull()
    expect(await store.get('checked')).toBeNull()
    expect(await store.get('usage')).toEqual({ day: '2026-12-11', scan: 2, check: 3, reprice: 0 })
  })
})

describe('scanFares', () => {
  test('asks Jinko for round trips in the default window with the profile filters', async () => {
    const { monid, calls } = fakeMonid()
    const fares = await scanFares(monid, memoryStore(), { ...NYC, maxPriceUsd: 300, nonstopOnly: true }, { today: '2026-12-11' })
    expect(fares).toHaveLength(5)
    expect(calls[0]).toMatchObject({
      provider: 'jinko',
      endpoint: '/flights/destinations',
      maxCost: 0.01,
      input: {
        body: {
          origins: ['NYC'],
          trip_type: 'roundtrip',
          departure_date_ranges: [{ start: '2026-12-25', end: '2027-04-10' }],
          stay_days_range: { min: 3, max: 10 },
          max_total: 300,
          direct_only: true,
        },
      },
    })
  })
})

describe('scanFares with a scope', () => {
  const today = '2026-12-11'

  test("abroad only: asks for the world's main airports by name, and counts US territories as home", async () => {
    // A plain scan from a US airport returns almost nothing abroad, so the far places have to be named.
    const page = { destinations: [dest('London', 'LHR', 420), dest('San Juan', 'SJU', 150), dest('Toronto', 'YYZ', 180), dest('Chicago', 'ORD', 90)] }
    const { monid, scans } = fakeMonid({}, [page])
    const fares = await scanFares(monid, memoryStore(), NYC, { today, scope: scopeOf({ kind: 'international' }) })
    expect(fares.map((f) => f.city)).toEqual(['Toronto', 'London']) // each once, though both calls returned them
    const sent = scans().map((c) => c.input.body?.destinations as string[])
    expect(sent.map((codes) => codes.length)).toEqual([50, 50])
    for (const hub of ['LHR', 'NRT', 'CUN', 'SYD', 'GRU', 'JNB']) expect(sent[0]).toContain(hub)
    expect(new Set(sent.flat()).size).toBe(100)
    expect(scans()[0]!.input.body?.limit).toBe(SCAN_PAGE)
  })

  test('domestic only reads further down the price list until enough fares match', async () => {
    const canada = Array.from({ length: SCAN_PAGE - 2 }, (_, i) => dest(`Ville ${i}`, i % 2 ? 'YYZ' : 'YVR', 40 + i))
    const first = { destinations: [...canada, dest('Chicago', 'ORD', 90), dest('San Juan', 'SJU', 150)] }
    const second = { destinations: [dest('Denver', 'DEN', 200), dest('Montreal', 'YUL', 210)] }
    const { monid, scans } = fakeMonid({}, [first, second])
    const fares = await scanFares(monid, memoryStore(), NYC, { today, scope: scopeOf({ kind: 'domestic' }), want: 3 })
    expect(fares.map((f) => f.city)).toEqual(['Chicago', 'San Juan', 'Denver'])
    expect(scans().map((c) => c.input.body?.offset)).toEqual([undefined, SCAN_PAGE])
    expect(scans().every((c) => c.input.body?.destinations === undefined)).toBe(true)
  })

  test('domestic only keeps the home country and its territories', async () => {
    const page = { destinations: [dest('Chicago', 'ORD', 90), dest('San Juan', 'SJU', 150), dest('Toronto', 'YYZ', 180)] }
    const { monid, scans } = fakeMonid({}, [page])
    const fares = await scanFares(monid, memoryStore(), NYC, { today, scope: scopeOf({ kind: 'domestic' }) })
    expect(fares.map((f) => f.city)).toEqual(['Chicago', 'San Juan'])
    expect(scans()).toHaveLength(1) // a short page is the end of the list
  })

  test('named countries are sent as their main airports, so far-away places are found in one call', async () => {
    const page = { destinations: [dest('Tokyo', 'NRT', 900), dest('Seoul', 'ICN', 800)] }
    const { monid, scans } = fakeMonid({}, [page])
    const fares = await scanFares(monid, memoryStore(), NYC, { today, scope: scopeOf({ countries: ['JP'] }) })
    expect(fares.map((f) => f.city)).toEqual(['Tokyo'])
    const sent = scans()[0]!.input.body?.destinations as string[]
    expect(sent).toContain('NRT')
    expect(sent).toContain('HND')
    expect(sent.length).toBeLessThanOrEqual(50)
  })

  test('a region with many airports is split over several calls, never by price page', async () => {
    const page = { destinations: [dest('Bangkok', 'BKK', 950)] }
    const { monid, scans } = fakeMonid({}, [page])
    const scope = scopeOf({ countries: ['TH', 'VN', 'ID', 'MY', 'PH', 'SG'] })
    await scanFares(monid, memoryStore(), NYC, { today, scope })
    expect(scans().length).toBeGreaterThan(1)
    expect(scans().length).toBeLessThanOrEqual(MAX_SCAN_PAGES)
    const sent = scans().map((c) => c.input.body?.destinations as string[])
    expect(sent.every((codes) => codes.length > 0 && codes.length <= 50)).toBe(true)
    expect(sent.flat()).toContain('SIN')
    expect(new Set(sent.flat()).size).toBe(sent.flat().length) // no airport asked for twice
    expect(scans().every((c) => c.input.body?.offset === undefined)).toBe(true)
  })

  test("a continent is searched through its main airports, and exclusions still apply", async () => {
    const page = { destinations: [dest('London', 'LHR', 420), dest('Paris', 'CDG', 450), dest('Chicago', 'ORD', 90)] }
    const { monid, scans } = fakeMonid({}, [page])
    const scope = scopeOf({ continents: ['europe'], excludeCountries: ['GB'] })
    expect((await scanFares(monid, memoryStore(), NYC, { today, scope })).map((f) => f.city)).toEqual(['Paris'])
    expect(scans()).toHaveLength(1)
    const sent = scans()[0]!.input.body?.destinations as string[]
    expect(sent).toContain('CDG')
    expect(sent).not.toContain('NRT')
  })

  test('a continent and a country together ask for both', async () => {
    const { monid, scans } = fakeMonid({}, [{ destinations: [] }])
    await scanFares(monid, memoryStore(), NYC, { today, scope: scopeOf({ continents: ['oceania'], countries: ['IS'] }) })
    const sent = scans().flatMap((c) => c.input.body?.destinations as string[])
    expect(sent).toContain('SYD')
    expect(sent).toContain('KEF')
  })

  test('gives up after the page limit when nothing matches', async () => {
    const { monid, scans } = fakeMonid({}, [domesticPage(50), domesticPage(150), domesticPage(250), domesticPage(350)])
    const fares = await scanFares(monid, memoryStore(), NYC, { today, scope: scopeOf({ excludeCountries: ['US'] }) })
    expect(fares).toEqual([])
    expect(scans()).toHaveLength(MAX_SCAN_PAGES)
  })

  test('an unlimited scan is one call, or two when the far half of the world is wanted too', async () => {
    const plain = fakeMonid({}, [domesticPage(50), domesticPage(150)])
    expect(await scanFares(plain.monid, memoryStore(), NYC, { today })).toHaveLength(SCAN_PAGE)
    expect(plain.scans()).toHaveLength(1)

    const wide = fakeMonid({}, [{ destinations: [dest('Chicago', 'ORD', 90), dest('Lisbon', 'LIS', 380)] }])
    const fares = await scanFares(wide.monid, memoryStore(), NYC, { today, gatewayHalf: 1 })
    expect(fares.map((f) => f.city)).toEqual(['Chicago', 'Lisbon'])
    expect(wide.scans()).toHaveLength(2)
    expect(wide.scans()[0]!.input.body?.destinations).toBeUndefined()
    const sent = wide.scans()[1]!.input.body?.destinations as string[]
    expect(sent).toHaveLength(50)
    expect(sent).toContain('VIE') // second half
    expect(sent).not.toContain('LHR') // first half
  })

  test('running out of scans part-way returns what was found so far', async () => {
    const first = { destinations: [...domesticPage(50).destinations.slice(0, 99), dest('Toronto', 'YYZ', 180)] }
    const { monid, scans } = fakeMonid({}, [first, domesticPage(150)])
    const store = memoryStore()
    await store.set('usage', { day: today, scan: DAILY_LIMITS.scan - 1, check: 0, reprice: 0 })
    const fares = await scanFares(monid, store, NYC, { today, scope: scopeOf({ excludeCountries: ['US'] }) })
    expect(fares.map((f) => f.city)).toEqual(['Toronto'])
    expect(scans()).toHaveLength(1)

    // The same holds when the calls are destination lists: the one that was paid for still answers.
    await store.set('usage', { day: today, scan: DAILY_LIMITS.scan - 1, check: 0, reprice: 0 })
    const lists = fakeMonid({}, [{ destinations: [dest('London', 'LHR', 420)] }])
    expect((await scanFares(lists.monid, store, NYC, { today, scope: scopeOf({ kind: 'international' }) })).map((f) => f.city)).toEqual(['London'])
    expect(lists.scans()).toHaveLength(1)
  })
})

describe('checkTrip', () => {
  test("judges Google's live lowest price for the exact airports and dates", async () => {
    const { monid, calls } = fakeMonid({ DTW: { lowest_price: 99, price_level: 'low', typical_price_range: [120, 210] } })
    const verdict = await checkTrip(
      monid,
      memoryStore(),
      { origin: 'LGA', destination: 'DTW', departDate: '2027-01-19', returnDate: '2027-01-24' },
      { today: '2026-12-11', fallbackPrice: 150 },
    )
    expect(verdict).toMatchObject({ isDeal: true, grade: 'great', price: 99 })
    expect(calls[0]!.input.queryParams).toEqual({
      departure_id: 'LGA',
      arrival_id: 'DTW',
      outbound_date: '2027-01-19',
      return_date: '2027-01-24',
      type: '1',
      currency: 'USD',
      hl: 'en',
      gl: 'us',
      json_restrictor: 'price_insights',
    })
  })
})

describe('findDeal', () => {
  test('stays silent when every fare is at its normal price', async () => {
    const { monid, checks } = fakeMonid()
    const store = memoryStore()
    const result = await findDeal(monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    expect(result).toEqual({ deal: null, reason: 'Nothing is below its usual price today.', checked: ['Detroit', 'Cleveland', 'Melbourne'] })
    expect(checks()).toHaveLength(3)
    expect(store.data.get('alerted')).toBeUndefined()
  })

  test('returns the one fare that is under its usual range, with the alert text', async () => {
    const { monid } = fakeMonid({ CLE: { lowest_price: 133, price_level: 'low', typical_price_range: [180, 320] } })
    const result = await findDeal(monid, memoryStore(), NYC, { now: at('2026-12-11'), scheduled: true })
    expect(result.deal?.fare.city).toBe('Cleveland')
    expect(result.deal?.alertText.split('\n\n').slice(0, 2)).toEqual([
      'Deal from New York: Cleveland for $133 round trip.',
      'Under the usual $180–$320 for these dates. Feb 11–15, JetBlue Airways, nonstop.',
    ])
  })

  test('a scheduled run alerts at most once a day', async () => {
    const { monid, calls } = fakeMonid({ CLE: { lowest_price: 133, typical_price_range: [180, 320] } })
    const store = memoryStore()
    const first = await findDeal(monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    expect(first.deal).not.toBeNull()
    const before = calls.length
    const second = await findDeal(monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    expect(second).toEqual({ deal: null, reason: 'Already sent an alert today.', checked: [] })
    expect(calls.length).toBe(before) // no paid calls on the second run
  })

  test('the next day skips what it just checked and does not repeat the alert', async () => {
    const { monid, checks } = fakeMonid({ CLE: { lowest_price: 133, typical_price_range: [180, 320] } })
    const store = memoryStore()
    await findDeal(monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    const next = await findDeal(monid, store, NYC, { now: at('2026-12-12'), scheduled: true })
    expect(next.deal).toBeNull()
    expect(next.checked).toEqual(['Washington', 'Austin'])
    expect(checks().slice(3).map((c) => c.input.queryParams?.arrival_id)).toEqual(['DCA', 'AUS'])
  })

  const mixed = { destinations: [dest('Chicago', 'ORD', 90), dest('Atlanta', 'ATL', 95), dest('Denver', 'DEN', 99), dest('Cancun', 'CUN', 210), dest('London', 'LHR', 420)] }

  test('holds one of the three checks for the cheapest fare abroad', async () => {
    const { monid, checks, scans } = fakeMonid({}, [mixed])
    const result = await findDeal(monid, memoryStore(), NYC, { now: at('2026-12-11'), scheduled: true })
    expect(checks().map((c) => c.input.queryParams?.arrival_id)).toEqual(['ORD', 'ATL', 'CUN'])
    expect(result.checked).toEqual(['Chicago', 'Atlanta', 'Cancun'])
    // The daily scan is the plain one plus one half of the world's main airports.
    expect(scans().map((c) => (c.input.body?.destinations as string[] | undefined)?.length)).toEqual([undefined, 50])
  })

  test('alternates between the two halves of the world from one day to the next', async () => {
    const first = fakeMonid({}, [mixed])
    await findDeal(first.monid, memoryStore(), NYC, { now: at('2026-12-11'), scheduled: true })
    const second = fakeMonid({}, [mixed])
    await findDeal(second.monid, memoryStore(), NYC, { now: at('2026-12-12'), scheduled: true })
    const sent = [first, second].map((run) => run.scans()[1]!.input.body?.destinations as string[])
    expect(sent[0]!.filter((code) => sent[1]!.includes(code))).toEqual([])
  })

  test('between two deals of the same grade, the deeper cut wins', async () => {
    const { monid } = fakeMonid(
      { ORD: { lowest_price: 90, typical_price_range: [95, 200] }, CUN: { lowest_price: 210, typical_price_range: [400, 600] } },
      [mixed],
    )
    const result = await findDeal(monid, memoryStore(), NYC, { now: at('2026-12-11'), scheduled: true })
    expect(result.deal?.fare.city).toBe('Cancun')
  })

  test('a saved scope limits the daily check, and a one-off scope overrides it', async () => {
    const abroadOnly: Profile = { ...NYC, scope: scopeOf({ kind: 'international' }) }
    const saved = fakeMonid({}, [mixed])
    await findDeal(saved.monid, memoryStore(), abroadOnly, { now: at('2026-12-11'), scheduled: true })
    expect(saved.checks().map((c) => c.input.queryParams?.arrival_id)).toEqual(['CUN', 'LHR'])

    const once = fakeMonid({}, [mixed])
    await findDeal(once.monid, memoryStore(), abroadOnly, { now: at('2026-12-11'), scheduled: false, scope: scopeOf({ kind: 'domestic' }) })
    expect(once.checks().map((c) => c.input.queryParams?.arrival_id)).toEqual(['ORD', 'ATL', 'DEN'])
  })

  test('respects the user budget', async () => {
    const { monid } = fakeMonid({ CLE: { lowest_price: 133, typical_price_range: [180, 320] } })
    const result = await findDeal(monid, memoryStore(), { ...NYC, maxPriceUsd: 120 }, { now: at('2026-12-11'), scheduled: false })
    expect(result.deal).toBeNull()
  })
})

describe('watchlist', () => {
  const mixed = { destinations: [dest('Chicago', 'ORD', 90), dest('Atlanta', 'ATL', 95), dest('Denver', 'DEN', 99), dest('Cancun', 'CUN', 210), dest('London', 'LHR', 420)] }
  const watchedPlaces = { destinations: [dest('Lisbon', 'LIS', 500), dest('Tokyo', 'NRT', 900), dest('Paris', 'CDG', 450)] }
  const arrivals = (run: ReturnType<typeof fakeMonid>) => run.checks().map((c) => c.input.queryParams?.arrival_id)

  test('adds and removes normalised codes, and refuses bad ones and an eleventh', async () => {
    const store = memoryStore()
    expect(await updateWatchlist(store, { add: [' tyo', 'LIS', 'TYO'] })).toEqual(['TYO', 'LIS'])
    expect(await updateWatchlist(store, { add: ['ROM'], remove: ['lis'] })).toEqual(['TYO', 'ROM'])
    expect(await updateWatchlist(store, {})).toEqual(['TYO', 'ROM'])
    await expect(updateWatchlist(store, { add: ['Japan'] })).rejects.toThrow('three-letter IATA code')
    const codes = Array.from({ length: MAX_WATCHLIST - 1 }, (_, i) => `A${String.fromCharCode(65 + i)}A`)
    await expect(updateWatchlist(store, { add: codes })).rejects.toThrow(`at most ${MAX_WATCHLIST}`)
    expect(await loadWatchlist(store)).toEqual(['TYO', 'ROM']) // a refused change saves nothing
  })

  test('takes a city name where the model sends one instead of a code', async () => {
    const store = memoryStore()
    // What the deployed agent sent for "watch Japan" in the 2026-12-12 eval run.
    expect(await updateWatchlist(store, { add: ['Tokyo', 'Osaka'] })).toEqual(['TYO', 'OSA'])
    expect(await updateWatchlist(store, { add: ['São Paulo, Brazil', ' new york ', 'TYO'], remove: ['osaka'] })).toEqual(['TYO', 'SAO', 'NYC'])
    // Three capitals are a code; the same letters in lower case are the city.
    expect(await updateWatchlist(store, { add: ['GOA', 'goa'] })).toEqual(['TYO', 'SAO', 'NYC', 'GOA', 'GOI'])
    await expect(updateWatchlist(store, { add: ['Atlantis'] })).rejects.toThrow('"Atlantis" is not one')
  })

  test('is scanned by name on top of the daily scan, and takes two of the three checks', async () => {
    const store = memoryStore()
    await updateWatchlist(store, { add: ['LIS', 'TYO'] })
    const run = fakeMonid({}, [mixed], { destinations: watchedPlaces.destinations.slice(0, 2) })
    const result = await findDeal(run.monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    expect(run.scans().map((c) => c.input.body?.destinations)).toEqual([undefined, expect.any(Array), ['LIS', 'TYO']])
    expect(arrivals(run)).toEqual(['LIS', 'NRT', 'ORD'])
    expect(result.checked).toEqual(['Lisbon', 'Tokyo', 'Chicago'])
  })

  test('the one check left takes turns between near and far by day', async () => {
    const store = memoryStore()
    await updateWatchlist(store, { add: ['LIS', 'TYO'] })
    const run = fakeMonid({}, [mixed], { destinations: watchedPlaces.destinations.slice(0, 2) })
    await findDeal(run.monid, store, NYC, { now: at('2026-12-12'), scheduled: true })
    expect(arrivals(run)).toEqual(['LIS', 'NRT', 'CUN'])
  })

  test('a deal on the watchlist is sent ahead of a better one elsewhere, and says so', async () => {
    const store = memoryStore()
    await updateWatchlist(store, { add: ['LIS', 'TYO'] })
    const run = fakeMonid(
      { ORD: { lowest_price: 60, typical_price_range: [95, 200] }, LIS: { lowest_price: 500, price_level: 'low', typical_price_range: [480, 760] } },
      [mixed],
      { destinations: watchedPlaces.destinations.slice(0, 2) },
    )
    const result = await findDeal(run.monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    expect(result.deal).toMatchObject({ watched: true, fare: { city: 'Lisbon' }, verdict: { grade: 'good' } })
    expect(result.deal?.alertText.split('\n\n')[0]).toBe('Watchlist deal from New York: Lisbon for $500 round trip.')
  })

  test('the place that has waited longest is checked first the next day', async () => {
    const store = memoryStore()
    await updateWatchlist(store, { add: ['LIS', 'TYO', 'PAR'] })
    const run = fakeMonid({}, [mixed], watchedPlaces)
    await findDeal(run.monid, store, NYC, { now: at('2026-12-11'), scheduled: true })
    expect(arrivals(run).slice(0, 2)).toEqual(['CDG', 'LIS']) // none checked yet: the two cheapest
    await findDeal(run.monid, store, NYC, { now: at('2026-12-12'), scheduled: true })
    expect(arrivals(run).slice(3, 5)).toEqual(['NRT', 'CDG'])
  })

  test('a one-off scope leaves the watchlist out, and running out of scans does not stop the run', async () => {
    const store = memoryStore()
    await updateWatchlist(store, { add: ['LIS'] })
    const once = fakeMonid({}, [mixed], watchedPlaces)
    await findDeal(once.monid, store, NYC, { now: at('2026-12-11'), scheduled: false, scope: scopeOf({ kind: 'domestic' }) })
    expect(once.scans()).toHaveLength(1)
    expect(arrivals(once)).toEqual(['ORD', 'ATL', 'DEN'])

    const low = memoryStore()
    await updateWatchlist(low, { add: ['LIS'] })
    await low.set('usage', { day: '2026-12-12', scan: DAILY_LIMITS.scan - 2, check: 0, reprice: 0 })
    const capped = fakeMonid({}, [mixed], watchedPlaces)
    const result = await findDeal(capped.monid, low, NYC, { now: at('2026-12-12'), scheduled: true })
    expect(capped.scans()).toHaveLength(2) // the daily scan's two calls; none left for the watchlist
    expect(result.checked).toHaveLength(3)
  })
})

describe('tracked trips', () => {
  const today = '2026-12-12'
  const lisbon: TripInput = { origin: 'jfk', destination: 'lis', city: 'Lisbon', departDate: '2027-05-03', returnDate: '2027-05-10' }
  const price = (dollars: number): Insights => ({ lowest_price: dollars, price_level: 'typical', typical_price_range: [520, 760] })

  test('saves the trip and prices it once, like for like, against its own daily count', async () => {
    const { monid, checks } = fakeMonid({ LIS: price(630) })
    const store = memoryStore()
    const first = await trackTrip(monid, store, { ...lisbon, paidUsd: 640, targetUsd: 500, nonstop: true, airline: 'tp', cabin: 'Business' }, today)
    expect(first).toMatchObject({ drop: null, note: null, verdict: { price: 630 } })
    expect(first.trip).toEqual({
      id: 'LIS-05-03',
      city: 'Lisbon',
      origin: 'JFK',
      destination: 'LIS',
      departDate: '2027-05-03',
      returnDate: '2027-05-10',
      paidUsd: 640,
      targetUsd: null, // a booked trip is measured against what was paid
      nonstop: true,
      airline: 'TP',
      cabin: 'business',
      addedOn: today,
      startUsd: 630,
      lastUsd: 630,
      lastChecked: today,
      alertedUsd: null,
    })
    expect(await loadTrips(store, today)).toEqual([first.trip])
    expect(checks()[0]!.input.queryParams).toMatchObject({
      departure_id: 'JFK',
      arrival_id: 'LIS',
      outbound_date: '2027-05-03',
      return_date: '2027-05-10',
      stops: '1',
      include_airlines: 'TP',
      travel_class: '3',
    })
    expect(store.data.get('usage')).toMatchObject({ day: today, check: 0, track: 1 })
  })

  test('refuses what it cannot track', async () => {
    const { monid, calls } = fakeMonid()
    const store = memoryStore()
    await expect(trackTrip(monid, store, { ...lisbon, departDate: '2026-12-01' }, today)).rejects.toThrow('already departed')
    await expect(trackTrip(monid, store, { ...lisbon, returnDate: '2027-05-01' }, today)).rejects.toThrow('before depart_date')
    await expect(trackTrip(monid, store, { ...lisbon, departDate: 'May 3' }, today)).rejects.toThrow('YYYY-MM-DD')
    await expect(trackTrip(monid, store, { ...lisbon, airline: 'United' }, today)).rejects.toThrow('two-character airline code')
    await expect(trackTrip(monid, store, { ...lisbon, cabin: 'sleeper' }, today)).rejects.toThrow('cabin must be one of')
    await expect(trackTrip(monid, store, { ...lisbon, destination: 'Lisbon' }, today)).rejects.toThrow('three-letter IATA code')
    expect(calls).toHaveLength(0)
    expect(await loadTrips(store, today)).toEqual([])
  })

  test('holds five trips; tracking the same one again replaces it', async () => {
    const { monid } = fakeMonid()
    const store = memoryStore()
    for (let i = 0; i < MAX_TRACKED_TRIPS; i++) await trackTrip(monid, store, { ...lisbon, departDate: `2027-05-0${i + 1}` }, today)
    await expect(trackTrip(monid, store, { ...lisbon, destination: 'OPO' }, today)).rejects.toThrow(`at most ${MAX_TRACKED_TRIPS}`)
    const again = await trackTrip(monid, store, { ...lisbon, targetUsd: 450 }, today)
    expect(again.trip.targetUsd).toBe(450)
    expect(await loadTrips(store, today)).toHaveLength(MAX_TRACKED_TRIPS)
  })

  test('a booked trip is re-priced every two days and texted at 10% under what was paid', async () => {
    const prices = { LIS: price(630) }
    const { monid, checks } = fakeMonid(prices)
    const store = memoryStore()
    await trackTrip(monid, store, { ...lisbon, paidUsd: 640 }, today)

    const nextDay = await checkTrackedTrips(monid, store, { today: '2026-12-13', scheduled: true })
    expect(nextDay.checks).toEqual([])
    expect(checks()).toHaveLength(1) // not due yet: no paid call

    prices.LIS = price(560)
    const dropped = await checkTrackedTrips(monid, store, { today: '2026-12-14', scheduled: true })
    expect(dropped.alerts).toHaveLength(1)
    expect(dropped.alerts[0]!.split('\n\n').slice(0, 2)).toEqual([
      'Price drop on your booked trip: Lisbon (JFK–LIS), May 3–10.',
      'The lowest fare for those dates is now $560, $80 (13%) under the $640 you paid. If that is your flight, ask the airline about a credit for the difference.',
    ])

    prices.LIS = price(550) // lower, but not 5% under the price already texted
    expect((await checkTrackedTrips(monid, store, { today: '2026-12-16', scheduled: true })).alerts).toEqual([])
    prices.LIS = price(520)
    expect((await checkTrackedTrips(monid, store, { today: '2026-12-18', scheduled: true })).alerts).toHaveLength(1)
    expect((await loadTrips(store, '2026-12-18'))[0]).toMatchObject({ startUsd: 630, lastUsd: 520, alertedUsd: 520, lastChecked: '2026-12-18' })
  })

  test('a planned trip is texted at its target, or 10% under its first price', async () => {
    const prices = { LIS: price(600), DEN: price(300) }
    const { monid } = fakeMonid(prices)
    const store = memoryStore()
    await trackTrip(monid, store, { ...lisbon, targetUsd: 500 }, today)
    await trackTrip(monid, store, { origin: 'JFK', destination: 'DEN', city: 'Denver', departDate: '2027-11-24', returnDate: '2027-11-28' }, today)

    prices.LIS = price(540) // 10% down, but there is a target and it is not met
    prices.DEN = price(275)
    expect((await checkTrackedTrips(monid, store, { today: '2026-12-14', scheduled: true })).alerts).toEqual([])

    prices.LIS = price(495)
    prices.DEN = price(268)
    const { alerts } = await checkTrackedTrips(monid, store, { today: '2026-12-16', scheduled: true })
    expect(alerts.map((text) => text.split('\n\n')[0])).toEqual([
      'Your tracked trip hit your price: Lisbon (JFK–LIS), May 3–10.',
      'Your tracked trip dropped: Denver (JFK–DEN), Nov 24–28.',
    ])
  })

  test('asked by the user, every trip is priced unless it already was today', async () => {
    const { monid, checks } = fakeMonid({ LIS: price(630) })
    const store = memoryStore()
    await trackTrip(monid, store, lisbon, today)
    expect((await checkTrackedTrips(monid, store, { today, scheduled: false })).checks).toEqual([])
    const tomorrow = await checkTrackedTrips(monid, store, { today: '2026-12-13', scheduled: false })
    expect(tomorrow.checks).toHaveLength(1)
    expect(checks()).toHaveLength(2)
  })

  test('a trip that has departed is forgotten', async () => {
    const { monid, checks } = fakeMonid()
    const store = memoryStore()
    await trackTrip(monid, store, lisbon, today)
    expect(await loadTrips(store, '2027-05-03')).toHaveLength(1)
    expect(await loadTrips(store, '2027-05-04')).toEqual([])
    expect(await checkTrackedTrips(monid, store, { today: '2027-05-04', scheduled: true })).toEqual({ trips: [], checks: [], alerts: [] })
    expect(checks()).toHaveLength(1)
  })

  test('out of lookups: the trip is still saved, and the daily check prices it later', async () => {
    const { monid, checks } = fakeMonid({ LIS: price(630) })
    const store = memoryStore()
    await store.set('usage', { day: today, scan: 0, check: 0, reprice: 0, track: DAILY_LIMITS.track })
    const first = await trackTrip(monid, store, lisbon, today)
    expect(first.note).toContain('used up')
    expect(first.trip.lastChecked).toBeNull()
    expect(checks()).toHaveLength(0)
    await checkTrackedTrips(monid, store, { today, scheduled: true }) // still capped today
    expect(checks()).toHaveLength(0)
    const next = await checkTrackedTrips(monid, store, { today: '2026-12-13', scheduled: true })
    expect(next.trips[0]).toMatchObject({ startUsd: 630, lastChecked: '2026-12-13' })
  })

  test('a failed first price check does not lose the trip', async () => {
    const monid: Monid = { run: async () => Promise.reject(new Error('network refused')) }
    const store = memoryStore()
    const first = await trackTrip(monid, store, lisbon, today)
    expect(first.note).toContain('network refused')
    expect(await loadTrips(store, today)).toHaveLength(1)
  })

  test('stops tracking by id, or by destination when only one trip goes there', async () => {
    const { monid } = fakeMonid()
    const store = memoryStore()
    await trackTrip(monid, store, lisbon, today)
    await trackTrip(monid, store, { ...lisbon, departDate: '2027-06-01', returnDate: '2027-06-08' }, today)
    await expect(stopTracking(store, 'LIS', today)).rejects.toThrow('More than one tracked trip')
    expect((await stopTracking(store, 'lis-06-01', today)).removed?.departDate).toBe('2027-06-01')
    expect((await stopTracking(store, 'OPO', today)).removed).toBeNull()
    expect((await stopTracking(store, 'LIS', today)).trips).toEqual([])
  })
})

describe('dailyRun', () => {
  const lisbon: TripInput = { origin: 'JFK', destination: 'LIS', city: 'Lisbon', departDate: '2027-05-03', returnDate: '2027-05-10', paidUsd: 640 }

  test('stays silent when there is no deal and no price drop', async () => {
    const { monid } = fakeMonid()
    const run = await dailyRun(monid, memoryStore(), NYC, at('2026-12-11'))
    expect(run).toMatchObject({ alertText: null, tripAlerts: [], deal: { deal: null } })
  })

  test('sends a price drop on its own, and ahead of the deal when there are both', async () => {
    const prices: Record<string, Insights> = { LIS: { lowest_price: 630, typical_price_range: [520, 760] } }
    const { monid } = fakeMonid(prices)
    const store = memoryStore()
    await trackTrip(monid, store, lisbon, '2026-12-11')

    prices.LIS = { lowest_price: 560, typical_price_range: [520, 760] }
    const alone = await dailyRun(monid, store, NYC, at('2026-12-13'))
    expect(alone.deal.deal).toBeNull()
    expect(alone.alertText).toBe(alone.tripAlerts[0]!)
    expect(alone.alertText).toStartWith('Price drop on your booked trip: Lisbon')

    prices.LIS = { lowest_price: 500, typical_price_range: [520, 760] }
    prices.CLE = { lowest_price: 133, typical_price_range: [180, 320] }
    // Three days on, Cleveland is due for another look and the trip for its next price.
    const both = await dailyRun(monid, store, NYC, at('2026-12-16'))
    expect(both.alertText!.split('\n\n').map((bubble) => bubble.split(':')[0])).toEqual([
      'Price drop on your booked trip',
      'The lowest fare for those dates is now $500, $140 (22%) under the $640 you paid. If that is your flight, ask the airline about a credit for the difference.',
      'Check it',
      'Deal from New York',
      'Under the usual $180–$320 for these dates. Feb 11–15, JetBlue Airways, nonstop.',
      'Check it',
    ])
  })

  test('a failed deal check still sends the price drop already found', async () => {
    const prices: Record<string, Insights> = { LIS: { lowest_price: 630 } }
    const fake = fakeMonid(prices)
    const store = memoryStore()
    await trackTrip(fake.monid, store, lisbon, '2026-12-11')
    prices.LIS = { lowest_price: 560 }
    const failingScan: Monid = {
      run: (provider, endpoint, input, maxCost) =>
        endpoint === '/flights/destinations' ? Promise.reject(new Error('scan is down')) : fake.monid.run(provider, endpoint, input, maxCost),
    }
    const run = await dailyRun(failingScan, store, NYC, at('2026-12-13'))
    expect(run.tripAlerts).toHaveLength(1)
    expect(run.deal).toMatchObject({ deal: null, reason: 'The deal check failed: scan is down' })
    await expect(dailyRun(failingScan, memoryStore(), NYC, at('2026-12-13'))).rejects.toThrow('scan is down')
  })
})

describe('daily limits', () => {
  test('refuses paid lookups past the cap and resets the next day', async () => {
    const { monid, calls } = fakeMonid()
    const store = memoryStore()
    for (let i = 0; i < DAILY_LIMITS.scan; i++) await scanFares(monid, store, NYC, { today: '2026-12-11' })
    await expect(scanFares(monid, store, NYC, { today: '2026-12-11' })).rejects.toBeInstanceOf(LimitError)
    expect(calls).toHaveLength(DAILY_LIMITS.scan)
    await scanFares(monid, store, NYC, { today: '2026-12-12' })
    expect(calls).toHaveLength(DAILY_LIMITS.scan + 1)
  })
})

describe('reprice', () => {
  test('reports that the cached fare is gone and gives the cheapest live offer', async () => {
    const { monid, calls } = fakeMonid()
    const live = await reprice(monid, memoryStore(), 'es-token', '2026-12-11')
    expect(calls[0]).toMatchObject({ endpoint: '/flights/search', input: { body: { offer_token: 'es-token' } } })
    // The $98.97 Frontier fare from the scan was gone a day later; Delta at $158.80 was the live price.
    expect(live).toMatchObject({
      sameFlights: false,
      price: 158.8,
      currency: 'USD',
      airline: 'Delta Air Lines',
      stops: 0,
      fareName: 'DELTA MAIN BASIC',
      checkedBagIncluded: false,
    })
    expect(live?.bookingSearchUrl).toContain('Flights%20from%20LGA%20to%20DTW%20on%202027-01-19%20through%202027-01-24')
  })

  test('is null when nothing is on sale', async () => {
    const monid: Monid = { run: async () => ({ offers: [], exact_match_found: false }) }
    expect(await reprice(monid, memoryStore(), 'tok', '2026-12-11')).toBeNull()
  })
})
