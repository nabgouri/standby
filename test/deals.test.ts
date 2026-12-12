import { describe, expect, test } from 'bun:test'
import { airportsIn, GATEWAYS, gatewaysIn, placeOf } from '../src/airports'
import {
  addDays,
  ANYWHERE,
  cheapestAbroad,
  daysBetween,
  fareWords,
  formatAlert,
  formatDates,
  formatTripAlert,
  googleFlightsUrl,
  homeCountry,
  inScope,
  isAbroad,
  isOpen,
  judge,
  parseDestinations,
  parsePriceInsights,
  pickCandidates,
  priceDrop,
  toScope,
  type Fare,
  type PriceInsights,
  type TrackedTrip,
} from '../src/deals'
// Trimmed from a real Jinko response for New York, recorded 2026-12-10.
import destinations from './fixtures/jinko-destinations.json'

const insights = (over: Partial<PriceInsights> = {}): PriceInsights => ({
  lowestPrice: null,
  priceLevel: 'typical',
  typicalLow: 120,
  typicalHigh: 210,
  median: 160,
  ...over,
})

const fare = (over: Partial<Fare> = {}): Fare => ({
  city: 'Detroit',
  originCity: 'New York',
  origin: 'LGA',
  destination: 'DTW',
  price: 98.97,
  currency: 'USD',
  departDate: '2027-01-19',
  returnDate: '2027-01-24',
  airline: 'Frontier Airlines',
  stops: 0,
  offerToken: 'tok',
  ...over,
})

describe('parseDestinations', () => {
  const fares = parseDestinations(destinations)

  test('reads every destination, cheapest first', () => {
    expect(fares.map((f) => f.city)).toEqual(['Detroit', 'Cleveland', 'Melbourne', 'Washington', 'Austin'])
  })

  test('turns minor units into dollars and keeps the airports flown', () => {
    expect(fares[0]).toMatchObject({
      city: 'Detroit',
      originCity: 'New York',
      origin: 'LGA',
      destination: 'DTW',
      price: 98.97,
      currency: 'USD',
      departDate: '2027-01-19',
      returnDate: '2027-01-24',
      airline: 'Frontier Airlines',
      stops: 0,
    })
    expect(fares[0]!.offerToken.startsWith('es-')).toBe(true)
  })

  test('returns nothing for an unexpected shape', () => {
    expect(parseDestinations(null)).toEqual([])
    expect(parseDestinations({ destinations: [{ city_name: 'X' }] })).toEqual([])
  })
})

describe('parsePriceInsights', () => {
  test('reads range, level and the median of the history', () => {
    const parsed = parsePriceInsights({
      price_insights: {
        lowest_price: 144,
        price_level: 'typical',
        typical_price_range: [55, 190],
        price_history: [
          [1, 150],
          [2, 170],
          [3, 144],
          [4, 160],
        ],
      },
    })
    expect(parsed).toEqual({ lowestPrice: 144, priceLevel: 'typical', typicalLow: 55, typicalHigh: 190, median: 155 })
  })

  test('is null when the block is missing', () => {
    expect(parsePriceInsights({})).toBeNull()
  })
})

describe('judge', () => {
  test('a real fare inside its usual range is not a deal', () => {
    // New York to Orlando, Jan 2027, as Google returned it: $144, typical, $55-$190.
    const verdict = judge(144, insights({ typicalLow: 55, typicalHigh: 190, median: 150 }))
    expect(verdict.isDeal).toBe(false)
    expect(verdict.reason).toBe('Inside the usual $55–$190 for these dates.')
  })

  test('under the usual range is a great deal', () => {
    const verdict = judge(99, insights())
    expect(verdict).toMatchObject({ isDeal: true, grade: 'great', price: 99 })
    expect(verdict.reason).toBe('Under the usual $120–$210 for these dates.')
  })

  test('20% under the median is a good deal even inside the range', () => {
    const verdict = judge(125, insights({ median: 160 }))
    expect(verdict).toMatchObject({ isDeal: true, grade: 'good' })
    expect(verdict.reason).toBe('22% under its 60-day median of $160.')
  })

  test('19% under the median is not enough', () => {
    expect(judge(130, insights({ median: 160 })).isDeal).toBe(false)
  })

  test("Google's low rating counts on its own", () => {
    expect(judge(150, insights({ priceLevel: 'low' }))).toMatchObject({ isDeal: true, grade: 'good' })
  })

  test('no record means no deal', () => {
    const verdict = judge(80, insights({ typicalLow: null, typicalHigh: null, median: null, priceLevel: null }))
    expect(verdict.isDeal).toBe(false)
  })
})

describe('pickCandidates', () => {
  const fares = [
    fare({ destination: 'DTW', price: 99 }),
    fare({ destination: 'CLE', price: 133 }),
    fare({ destination: 'DTW', price: 140 }),
    fare({ destination: 'MLB', price: 148 }),
    fare({ destination: 'AUS', price: 152 }),
    fare({ destination: 'ONE', price: 60, returnDate: null }),
  ]

  test('takes the cheapest round trips, one per destination', () => {
    const picked = pickCandidates(fares, { checked: {}, today: '2026-12-11', max: 3, recheckAfterDays: 3 })
    expect(picked.map((f) => f.destination)).toEqual(['DTW', 'CLE', 'MLB'])
  })

  test('skips destinations checked in the last three days, so later days reach further', () => {
    const picked = pickCandidates(fares, {
      checked: { DTW: '2026-12-10', CLE: '2026-12-08' },
      today: '2026-12-11',
      max: 3,
      recheckAfterDays: 3,
    })
    expect(picked.map((f) => f.destination)).toEqual(['CLE', 'MLB', 'AUS'])
  })
})

describe('airports', () => {
  test('knows the country and continent of an airport', () => {
    expect(placeOf('dtw')).toEqual({ country: 'US', continent: 'north_america' })
    expect(placeOf('CUN')).toEqual({ country: 'MX', continent: 'north_america' })
    expect(placeOf('NRT')).toEqual({ country: 'JP', continent: 'asia' })
    expect(placeOf('LHR')).toEqual({ country: 'GB', continent: 'europe' })
    expect(placeOf('ZZZ')).toBeNull()
  })

  test('lists the main airports of the named countries', () => {
    const codes = airportsIn(['JP', 'KR'], 50, 3)
    expect(codes).toHaveLength(50) // every large airport, then medium ones up to one full batch
    for (const hub of ['HND', 'NRT', 'KIX', 'ICN', 'GMP']) expect(codes).toContain(hub)
    expect(codes.every((code) => ['JP', 'KR'].includes(placeOf(code)!.country))).toBe(true)
    expect(airportsIn(['XX'], 50, 3)).toEqual([])
  })

  test('a big country takes more batches, and gets no list at all when its large airports do not fit', () => {
    const us = airportsIn(['US'], 50, 3)
    expect(us).toHaveLength(100)
    for (const hub of ['JFK', 'LAX', 'ORD', 'MIA', 'SEA']) expect(us).toContain(hub)
    expect(airportsIn(['US'], 50, 1)).toEqual([])
  })

  test('the gateways are a hundred known airports, and each half covers every continent', () => {
    expect(new Set(GATEWAYS).size).toBe(100)
    expect(GATEWAYS.filter((code) => placeOf(code) === null)).toEqual([])
    for (const half of [GATEWAYS.slice(0, 50), GATEWAYS.slice(50)]) {
      const continents = new Set(half.map((code) => placeOf(code)!.continent))
      expect([...continents].sort()).toEqual(['africa', 'asia', 'europe', 'north_america', 'oceania', 'south_america'])
    }
    expect(gatewaysIn(['oceania'])).toEqual(['SYD', 'AKL', 'MEL', 'BNE', 'NAN', 'PPT'])
  })

  test('a country with only small airports still gets a list', () => {
    expect(airportsIn(['AD'], 50, 3)).toEqual(['ALV'])
  })
})

describe('scope', () => {
  const to = (destination: string) => fare({ destination })

  test('nothing set means anywhere', () => {
    expect(toScope({})).toEqual(ANYWHERE)
    expect(isOpen(ANYWHERE)).toBe(true)
    expect(inScope(to('ZZZ'), ANYWHERE, 'US')).toBe(true)
  })

  test('takes the other words the model uses for a scope', () => {
    // "abroad" is what the deployed agent sent in the 2026-12-12 eval run.
    for (const word of ['abroad', ' Abroad ', 'overseas', 'International']) expect(toScope({ kind: word }).kind).toBe('international')
    for (const word of ['home', 'home_country', 'in-country']) expect(toScope({ kind: word }).kind).toBe('domestic')
    for (const word of ['everywhere', 'worldwide', 'any']) expect(toScope({ kind: word }).kind).toBe('anywhere')
    expect(() => toScope({ kind: 'nearby' })).toThrow('scope must be anywhere, domestic or international')
    expect(() => toScope({ kind: '' })).toThrow('scope must be')
  })

  test('domestic and international are relative to the home country', () => {
    const domestic = toScope({ kind: 'domestic' })
    const abroad = toScope({ kind: 'international' })
    expect(inScope(to('DTW'), domestic, 'US')).toBe(true)
    expect(inScope(to('CUN'), domestic, 'US')).toBe(false)
    expect(inScope(to('CUN'), abroad, 'US')).toBe(true)
    expect(inScope(to('DTW'), abroad, 'US')).toBe(false)
    // The same Detroit fare is abroad for someone flying from Toronto.
    expect(inScope(to('DTW'), abroad, 'CA')).toBe(true)
    expect(homeCountry([fare({ origin: 'YYZ' })])).toBe('CA')
  })

  test('a US territory is home for a US traveller but can still be named', () => {
    expect(isAbroad(to('SJU'), 'US')).toBe(false)
    expect(inScope(to('SJU'), toScope({ kind: 'domestic' }), 'US')).toBe(true)
    expect(inScope(to('SJU'), toScope({ countries: ['PR'] }), 'US')).toBe(true)
  })

  test('a mix of countries and continents keeps a fare that matches either', () => {
    const scope = toScope({ countries: ['us', 'MX'], continents: ['Asia'] })
    expect(['DTW', 'CUN', 'NRT', 'LHR'].filter((code) => inScope(to(code), scope, 'US'))).toEqual(['DTW', 'CUN', 'NRT'])
  })

  test('"abroad but not Canada"', () => {
    const scope = toScope({ kind: 'international', excludeCountries: ['CA'] })
    expect(['DTW', 'YYZ', 'CUN'].filter((code) => inScope(to(code), scope, 'US'))).toEqual(['CUN'])
  })

  test('the cheapest fares abroad are one per country, not five towns in the nearest one', () => {
    // The order a live scan from San Francisco gave on 2026-12-11.
    const fares = [
      fare({ city: 'Los Angeles', destination: 'ONT', price: 67 }),
      fare({ city: 'Calgary', destination: 'YYC', price: 248 }),
      fare({ city: 'Kelowna', destination: 'YLW', price: 264 }),
      fare({ city: 'Vancouver', destination: 'YVR', price: 276 }),
      fare({ city: 'Nassau', destination: 'NAS', price: 366 }),
      fare({ city: 'Mexico City', destination: 'MEX', price: 371 }),
      fare({ city: 'Cancun', destination: 'CUN', price: 418 }),
      fare({ city: 'Dublin', destination: 'DUB', price: 542 }),
    ]
    expect(cheapestAbroad(fares, 'US', 3).map((f) => f.city)).toEqual(['Calgary', 'Nassau', 'Mexico City'])
    expect(cheapestAbroad(fares, null, 3)).toEqual([])
  })

  test('an airport it cannot place never passes a filter', () => {
    expect(inScope(to('ZZZ'), toScope({ kind: 'international' }), 'US')).toBe(false)
    expect(inScope(to('ZZZ'), toScope({ kind: 'domestic' }), 'US')).toBe(false)
  })
})

describe('wording', () => {
  test('alert is three plain-text bubbles with the numbers behind it', () => {
    const text = formatAlert(fare(), judge(99, insights()))
    expect(text.split('\n\n')).toEqual([
      'Deal from New York: Detroit for $99 round trip.',
      'Under the usual $120–$210 for these dates. Jan 19–24, Frontier Airlines, nonstop.',
      'Check it: https://www.google.com/travel/flights?q=Flights%20from%20LGA%20to%20DTW%20on%202027-01-19%20through%202027-01-24',
    ])
    expect(text).not.toMatch(/[*_#`]/)
  })

  test('leaves the airline out when the live price is far from the scanned fare', () => {
    const text = formatAlert(fare({ price: 98.97 }), judge(70, insights()))
    expect(text.split('\n\n')[1]).toBe('Under the usual $120–$210 for these dates. Jan 19–24.')
  })

  test('dates', () => {
    expect(formatDates('2027-01-19', '2027-01-24')).toBe('Jan 19–24')
    expect(formatDates('2027-01-28', '2027-02-02')).toBe('Jan 28–Feb 2')
    expect(formatDates('2027-03-05', null)).toBe('Mar 5')
    expect(addDays('2026-12-25', 14)).toBe('2027-01-08')
    expect(daysBetween('2026-12-08', '2026-12-11')).toBe(3)
  })

  test('link carries the route and dates', () => {
    expect(googleFlightsUrl({ origin: 'JFK', destination: 'CLE', departDate: '2027-02-11', returnDate: null })).toBe(
      'https://www.google.com/travel/flights?q=Flights%20from%20JFK%20to%20CLE%20on%202027-02-11',
    )
  })
})

describe('tracked trips', () => {
  const trip = (over: Partial<TrackedTrip> = {}): TrackedTrip => ({
    id: 'LIS-05-03',
    city: 'Lisbon',
    origin: 'JFK',
    destination: 'LIS',
    departDate: '2027-05-03',
    returnDate: '2027-05-10',
    paidUsd: null,
    targetUsd: null,
    nonstop: false,
    airline: null,
    cabin: 'economy',
    addedOn: '2026-12-12',
    startUsd: null,
    lastUsd: null,
    lastChecked: null,
    alertedUsd: null,
    ...over,
  })

  test('a booked trip is worth a text at 10% under what was paid, not before', () => {
    const booked = trip({ paidUsd: 640, startUsd: 700 })
    expect(priceDrop(booked, 577)).toBeNull()
    expect(priceDrop(booked, 576)).toEqual({ from: 640, kind: 'paid' })
    // What was paid is the reference, not the price when tracking started.
    expect(priceDrop(booked, 620)).toBeNull()
  })

  test('a planned trip uses its target, or 10% under the first price when there is none', () => {
    expect(priceDrop(trip({ targetUsd: 500, startUsd: 520 }), 501)).toBeNull()
    expect(priceDrop(trip({ targetUsd: 500, startUsd: 520 }), 500)).toEqual({ from: 500, kind: 'target' })
    expect(priceDrop(trip({ startUsd: 600 }), 545)).toBeNull()
    expect(priceDrop(trip({ startUsd: 600 }), 540)).toEqual({ from: 600, kind: 'start' })
    expect(priceDrop(trip(), 100)).toBeNull() // nothing to compare with yet
  })

  test('after an alert, only a further 5% fall is worth another', () => {
    const alerted = trip({ paidUsd: 640, alertedUsd: 560 })
    expect(priceDrop(alerted, 540)).toBeNull()
    expect(priceDrop(alerted, 532)).toEqual({ from: 640, kind: 'paid' })
  })

  test('says what kind of fare the price is the lowest of', () => {
    expect(fareWords(trip())).toBe('fare')
    expect(fareWords(trip({ nonstop: true, airline: 'TP' }))).toBe('nonstop TP fare')
    expect(fareWords(trip({ cabin: 'premium_economy' }))).toBe('premium economy fare')
  })

  test('words a price drop on a booked trip without claiming it is the same flight', () => {
    const text = formatTripAlert(trip({ paidUsd: 640, nonstop: true }), 560, { from: 640, kind: 'paid' }, null)
    expect(text.split('\n\n')).toEqual([
      'Price drop on your booked trip: Lisbon (JFK–LIS), May 3–10.',
      'The lowest nonstop fare for those dates is now $560, $80 (13%) under the $640 you paid. If that is your flight, ask the airline about a credit for the difference.',
      'Check it: https://www.google.com/travel/flights?q=Flights%20from%20JFK%20to%20LIS%20on%202027-05-03%20through%202027-05-10',
    ])
  })

  test('words a planned trip with the usual price next to it', () => {
    const verdict = judge(480, insights({ typicalLow: 520, typicalHigh: 760 }))
    expect(formatTripAlert(trip({ targetUsd: 500 }), 480, { from: 500, kind: 'target' }, verdict).split('\n\n').slice(0, 2)).toEqual([
      'Your tracked trip hit your price: Lisbon (JFK–LIS), May 3–10.',
      'The lowest fare for those dates is now $480, against your $500 target. Under the usual $520–$760 for these dates.',
    ])
    expect(formatTripAlert(trip({ startUsd: 600 }), 540, { from: 600, kind: 'start' }, null).split('\n\n')[1]).toBe(
      'The lowest fare for those dates is now $540, down $60 (10%) from $600 when you started tracking.',
    )
  })

  test('a watchlist deal says so', () => {
    const verdict = judge(99, insights())
    expect(formatAlert(fare(), verdict, true).split('\n\n')[0]).toBe('Watchlist deal from New York: Detroit for $99 round trip.')
    expect(formatAlert(fare(), verdict).split('\n\n')[0]).toBe('Deal from New York: Detroit for $99 round trip.')
  })
})
