/**
 * Which country and continent an airport is in. Jinko's fares carry airport
 * codes but no country, so "domestic", "abroad" and "Europe" are decided from
 * this table. It is generated from OurAirports by scripts/build-airports.ts.
 */

import { AIRPORT_DATA } from './airports-data.js'

/** Continent names the tools accept, mapped to OurAirports' codes. */
const CONTINENT_CODES = {
  africa: 'AF',
  asia: 'AS',
  europe: 'EU',
  // OurAirports counts Central America and the Caribbean as North America.
  north_america: 'NA',
  oceania: 'OC',
  south_america: 'SA',
} as const

export type Continent = keyof typeof CONTINENT_CODES
export const CONTINENTS = Object.keys(CONTINENT_CODES) as ReadonlyArray<Continent>

export type Place = {
  /** ISO 3166 two-letter country code. */
  readonly country: string
  readonly continent: Continent | null
}

/** 0 = large with scheduled flights, 1 = medium with scheduled flights, 2 = the rest. */
type Entry = Place & { readonly tier: number }

let table: Map<string, Entry> | undefined

function load(): Map<string, Entry> {
  if (table) return table
  const byCode = new Map(Object.entries(CONTINENT_CODES).map(([name, code]) => [code as string, name as Continent]))
  table = new Map()
  for (const group of AIRPORT_DATA.split(';')) {
    const [key = '', codes = ''] = group.split('=')
    const [country = '', continent = ''] = key.split('.')
    if (!country) continue
    for (const [, mark, iata] of codes.matchAll(/([*+-])([A-Z]{3})/g)) {
      table.set(iata!, { country, continent: byCode.get(continent) ?? null, tier: mark === '*' ? 0 : mark === '+' ? 1 : 2 })
    }
  }
  return table
}

/** The country and continent of an airport, or null for a code the table does not have. */
export function placeOf(airport: string): Place | null {
  const entry = load().get(airport.trim().toUpperCase())
  return entry ? { country: entry.country, continent: entry.continent } : null
}

/**
 * A hundred main international airports, spread over every continent and
 * split in two halves that each cover the whole world.
 *
 * A scan with no destination list only returns the cheapest places near the
 * origin: from San Francisco, 73 US cities and 17 Canadian ones, and nothing
 * further (measured 2026-12-11). Long-haul fares exist in the data but come
 * back only when their airports are asked for by name, so "abroad" and a
 * whole continent are searched through this list.
 */
export const GATEWAYS: ReadonlyArray<string> = [
  // First half
  ...['LHR', 'CDG', 'AMS', 'FRA', 'MAD', 'BCN', 'FCO', 'DUB', 'LIS', 'IST', 'ATH', 'ZRH', 'KEF', 'CPH', 'MXP'],
  ...['NRT', 'HND', 'ICN', 'HKG', 'SIN', 'BKK', 'TPE', 'MNL', 'DEL', 'DXB', 'DOH', 'TLV', 'DPS', 'SYD', 'AKL'],
  ...['MEX', 'CUN', 'SJD', 'PVR', 'YVR', 'YYZ', 'YUL', 'SJO', 'PTY', 'MBJ', 'NAS', 'PUJ'],
  ...['GRU', 'EZE', 'BOG', 'LIM', 'SCL', 'JNB', 'CAI', 'CMN'],
  // Second half
  ...['VIE', 'MUC', 'ARN', 'OSL', 'EDI', 'MAN', 'PRG', 'BUD', 'WAW', 'BRU', 'HEL', 'NCE', 'VCE', 'OPO', 'GVA', 'BER'],
  ...['KIX', 'BOM', 'PEK', 'PVG', 'KUL', 'SGN', 'HAN', 'CGK', 'AUH', 'CMB', 'KTM', 'MLE', 'HKT', 'MEL', 'BNE', 'NAN', 'PPT'],
  ...['GDL', 'YYC', 'LIR', 'SDQ', 'AUA', 'BZE', 'GUA', 'SAL', 'GIG', 'UIO', 'MDE'],
  ...['CPT', 'RAK', 'NBO', 'ADD', 'LOS', 'ACC'],
]

/** The gateways on the given continents, in list order. */
export function gatewaysIn(continents: ReadonlyArray<Continent>): string[] {
  return GATEWAYS.filter((code) => {
    const continent = load().get(code)?.continent
    return continent !== null && continent !== undefined && continents.includes(continent)
  })
}

/**
 * The main airports of the given countries, to send as a scan's destination
 * lists of `batch` codes each. Every large airport is included; medium ones
 * fill what is left of the batches the large ones already need, with
 * countries taking turns. A country with no large or medium airport
 * contributes its small ones.
 *
 * Returns an empty list when the large airports alone need more than
 * `maxBatches`: a cut-off list would silently drop big cities, so the caller
 * should filter a full scan instead.
 */
export function airportsIn(countries: ReadonlyArray<string>, batch: number, maxBatches: number): string[] {
  const wanted = [...new Set(countries)]
  const tiers: string[][][] = [[], [], []] // tier -> one list per wanted country
  for (const tier of tiers) for (const _ of wanted) tier.push([])
  for (const [iata, entry] of load()) {
    const index = wanted.indexOf(entry.country)
    if (index >= 0) tiers[entry.tier]![index]!.push(iata)
  }
  // Small airports only stand in for a country that has nothing bigger.
  wanted.forEach((_, index) => {
    if (tiers[0]![index]!.length + tiers[1]![index]!.length > 0) tiers[2]![index] = []
  })

  const picked = tiers[0]!.flat()
  if (picked.length > batch * maxBatches) return []
  const max = Math.max(1, Math.ceil(picked.length / batch)) * batch
  for (const tier of [tiers[1]!, tiers[2]!]) {
    for (let i = 0; tier.some((list) => i < list.length); i++) {
      for (const list of tier) {
        if (picked.length >= max) return picked
        if (i < list.length) picked.push(list[i]!)
      }
    }
  }
  return picked
}
