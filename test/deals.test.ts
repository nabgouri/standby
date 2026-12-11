import { describe, expect, test } from 'bun:test'
import {
  addDays,
  daysBetween,
  formatAlert,
  formatDates,
  googleFlightsUrl,
  judge,
  parseDestinations,
  parsePriceInsights,
  pickCandidates,
  type Fare,
  type PriceInsights,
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
