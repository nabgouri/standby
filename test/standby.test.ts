import { describe, expect, test } from 'bun:test'
import type { Monid, MonidInput } from '../src/monid'
import {
  checkTrip,
  clearProfile,
  DAILY_LIMITS,
  findDeal,
  LimitError,
  loadProfile,
  reprice,
  saveProfile,
  scanFares,
  type Profile,
  type Store,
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

/** Answers the scan from the fixture and each price check from `byDestination`. */
function fakeMonid(byDestination: Record<string, Insights> = {}) {
  const calls: Array<{ provider: string; endpoint: string; input: MonidInput; maxCost: number }> = []
  const monid: Monid = {
    async run(provider, endpoint, input, maxCost) {
      calls.push({ provider, endpoint, input, maxCost })
      if (endpoint === '/flights/destinations') return destinations
      if (endpoint === '/flights/search') return search
      const destination = String(input.queryParams?.arrival_id)
      return { price_insights: byDestination[destination] ?? { lowest_price: 150, price_level: 'typical', typical_price_range: [100, 200] } }
    },
  }
  return { monid, calls, checks: () => calls.filter((c) => c.provider === 'serpapi') }
}

const NYC: Profile = { homeAirports: ['NYC'], maxPriceUsd: null, minStayDays: 3, maxStayDays: 10, nonstopOnly: false }
const at = (day: string) => new Date(`${day}T15:00:00Z`)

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
    })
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
    await clearProfile(store)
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

  test('respects the user budget', async () => {
    const { monid } = fakeMonid({ CLE: { lowest_price: 133, typical_price_range: [180, 320] } })
    const result = await findDeal(monid, memoryStore(), { ...NYC, maxPriceUsd: 120 }, { now: at('2026-12-11'), scheduled: false })
    expect(result.deal).toBeNull()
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
