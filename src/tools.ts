/**
 * Standby's tools. Keiki bundles each one into a standalone cloud actor at
 * `kit.sync()`, finding it by name among this module's exports, so every tool
 * is exported and this file has no side effects on import.
 */

import { fileURLToPath } from 'node:url'
import { Effect, Schema } from 'effect'
import { defineTool, type ToolContext, type ToolDefinition } from '@onkeiki/agents'
import { CONTINENTS } from './airports.js'
import {
  CABINS,
  cheapestAbroad,
  countryOf,
  fareWords,
  formatDates,
  homeCountry,
  isOpen,
  isoDay,
  PRICE_DROP,
  stopsLabel,
  toScope,
  type Fare,
  type Scope,
  type TrackedTrip,
} from './deals.js'
import { createMonid, type Monid } from './monid.js'
import {
  checkTrackedTrips,
  checkTrip,
  clearProfile,
  dailyRun,
  findDeal,
  loadProfile,
  loadTrips,
  loadWatchlist,
  MAX_TRACKED_TRIPS,
  MAX_WATCHLIST,
  reprice,
  saveProfile,
  scanFares,
  stopTracking,
  TRACK_EVERY_DAYS,
  trackTrip,
  updateWatchlist,
  type DealResult,
  type Profile,
  type Store,
  type TripCheck,
} from './standby.js'

/**
 * The SDK captures a tool's source file from the stack trace, but only matches
 * POSIX paths, so on Windows it has to be passed in. Guarded because the
 * bundled actor evaluates this line too.
 */
const SOURCE_FILE = (() => {
  try {
    return fileURLToPath(import.meta.url)
  } catch {
    return undefined
  }
})()

type Deps = { readonly store: Store; readonly monid: Monid; readonly now: Date }
type Failure = { readonly error: string }

const NO_PROFILE: Failure = { error: 'No home airport saved yet. Ask the user for it, then call save_trip_profile.' }

function tool<I, O>(def: {
  name: string
  description: string
  input: Schema.Codec<I, unknown>
  run: (input: I, deps: Deps) => Promise<O | Failure>
}): ToolDefinition<I, O | Failure> {
  return defineTool({
    name: def.name,
    description: def.description,
    input: def.input,
    ...(SOURCE_FILE ? { sourceFile: SOURCE_FILE } : {}),
    execute: (input, ctx) =>
      Effect.promise(async (): Promise<O | Failure> => {
        try {
          return await def.run(input, deps(ctx))
        } catch (error) {
          // Returned, not thrown, so the model can tell the user what went wrong.
          return { error: error instanceof Error ? error.message : String(error) }
        }
      }),
  })
}

function deps(ctx: ToolContext): Deps {
  let client: Monid | undefined
  return {
    now: new Date(),
    store: {
      get: (key) => Effect.runPromise(ctx.userState.get(key)),
      set: (key, value) => Effect.runPromise(ctx.userState.set(key, value)),
    },
    // The key is read on the first paid call only.
    monid: {
      async run(...args) {
        if (!client) {
          const key = await Effect.runPromise(ctx.secrets.get('MONID_API_KEY'))
          if (!key) throw new Error('MONID_API_KEY is not set on this agent.')
          client = createMonid(key)
        }
        return client.run(...args)
      },
    },
  }
}

const describeProfile = (profile: Profile) => ({
  home_airports: profile.homeAirports,
  max_price_usd: profile.maxPriceUsd,
  trip_length_days: `${profile.minStayDays}-${profile.maxStayDays}`,
  nonstop_only: profile.nonstopOnly,
  daily_alerts_cover: describeScope(profile.scope),
})

const describeScope = (scope: Scope) => ({
  scope: scope.kind,
  countries: scope.countries,
  continents: scope.continents,
  exclude_countries: scope.excludeCountries,
})

const describeFare = (fare: Fare) => ({
  city: fare.city,
  // ISO code of the destination country; null when the airport is not in the table.
  country: countryOf(fare),
  route: `${fare.origin}-${fare.destination}`,
  price_usd: Math.round(fare.price),
  dates: formatDates(fare.departDate, fare.returnDate),
  depart_date: fare.departDate,
  return_date: fare.returnDate,
  airline: fare.airline,
  stops: stopsLabel(fare.stops),
  offer_token: fare.offerToken,
})

const describeTrip = (trip: TrackedTrip) => ({
  trip_id: trip.id,
  city: trip.city,
  route: `${trip.origin}-${trip.destination}`,
  dates: formatDates(trip.departDate, trip.returnDate),
  booked: trip.paidUsd !== null,
  paid_usd: trip.paidUsd,
  target_usd: trip.targetUsd,
  // The price that is tracked: the lowest fare of this kind for the dates, not one particular flight.
  compares: `lowest ${fareWords(trip)}`,
  lowest_price_usd: trip.lastUsd === null ? null : Math.round(trip.lastUsd),
  price_when_tracking_started_usd: trip.startUsd === null ? null : Math.round(trip.startUsd),
  last_checked: trip.lastChecked,
  texts_when: textsWhen(trip),
})

/** In words, what makes Standby text about this trip. */
function textsWhen(trip: TrackedTrip): string {
  const percent = Math.round(PRICE_DROP * 100)
  if (trip.paidUsd !== null) return `the lowest fare is $${Math.floor(trip.paidUsd * (1 - PRICE_DROP))} or less, ${percent}% under what they paid`
  if (trip.targetUsd !== null) return `the lowest fare is $${Math.round(trip.targetUsd)} or less`
  if (trip.startUsd !== null) return `the lowest fare is $${Math.floor(trip.startUsd * (1 - PRICE_DROP))} or less, ${percent}% under today's price`
  return `the lowest fare falls ${percent}% from its first price`
}

const describeCheck = (check: TripCheck, note = 'No price record for that route and those dates.') => ({
  ...describeTrip(check.trip),
  // True when this check found a fall big enough to text about. The user is hearing it now, so it will not be texted again.
  price_drop: check.drop !== null,
  ...(check.verdict ? { usual_price: check.verdict.reason } : { note }),
})

const describeDeal = (result: DealResult) =>
  result.deal
    ? {
        deal: {
          ...describeFare(result.deal.fare),
          price_usd: Math.round(result.deal.verdict.price),
          why: result.deal.verdict.reason,
          on_watchlist: result.deal.watched,
        },
        destinations_checked: result.checked,
      }
    : { deal: null, reason: result.reason, destinations_checked: result.checked }

const day = Schema.String.annotate({ description: 'Date as YYYY-MM-DD' })

/**
 * Where to look, shared by the search tools and the saved profile. The four
 * fields combine: "abroad but not Canada" is scope international with
 * exclude_countries ["CA"]; "the US or Mexico" is countries ["US", "MX"].
 */
const where = {
  scope: Schema.optional(
    Schema.String.annotate({
      description:
        'anywhere (default), domestic (only inside the home country) or international (only outside it). Leave as anywhere when the user names countries that include their own.',
    }),
  ),
  countries: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: 'Only these countries, as ISO two-letter codes, e.g. ["JP"] or ["US", "MX"]. Use for a named country or a region smaller than a continent (the Caribbean, Scandinavia, Southeast Asia).',
    }),
  ),
  continents: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: `Only these continents: ${CONTINENTS.join(', ')}. north_america includes Central America and the Caribbean. A fare matching either countries or continents is kept.`,
    }),
  ),
  exclude_countries: Schema.optional(
    Schema.Array(Schema.String).annotate({ description: 'Never these countries, as ISO two-letter codes.' }),
  ),
}

type Where = {
  readonly scope?: string | undefined
  readonly countries?: ReadonlyArray<string> | undefined
  readonly continents?: ReadonlyArray<string> | undefined
  readonly exclude_countries?: ReadonlyArray<string> | undefined
}

const hasWhere = (input: Where): boolean =>
  input.scope !== undefined || input.countries !== undefined || input.continents !== undefined || input.exclude_countries !== undefined

const readWhere = (input: Where): Scope =>
  toScope({ kind: input.scope, countries: input.countries, continents: input.continents, excludeCountries: input.exclude_countries })

export const saveTripProfile = tool({
  name: 'save_trip_profile',
  description:
    "Save or replace the user's home airport and trip preferences. Call it when they give or change their airport, budget, trip length, nonstop preference, or which part of the world the daily alerts should cover. Send every field you know, not only the changed one; a field you leave out goes back to its default.",
  input: Schema.Struct({
    home_airports: Schema.Array(Schema.String).annotate({
      description:
        'Three-letter IATA codes. Use the city code for a city with several airports (NYC, LON, CHI, WAS, PAR); use the airport code when the user names one airport.',
    }),
    max_price_usd: Schema.optional(Schema.Number.annotate({ description: 'Highest round-trip price to alert on, in US dollars' })),
    min_trip_days: Schema.optional(Schema.Number.annotate({ description: 'Shortest trip in days. Default 3' })),
    max_trip_days: Schema.optional(Schema.Number.annotate({ description: 'Longest trip in days. Default 10' })),
    nonstop_only: Schema.optional(Schema.Boolean),
    // What the daily alerts cover. Omit all four to watch anywhere.
    ...where,
  }),
  run: async (input, { store }) => {
    const profile = await saveProfile(store, {
      homeAirports: input.home_airports,
      maxPriceUsd: input.max_price_usd,
      minStayDays: input.min_trip_days,
      maxStayDays: input.max_trip_days,
      nonstopOnly: input.nonstop_only,
      scope: readWhere(input),
    })
    return { saved: describeProfile(profile) }
  },
})

export const getTripProfile = tool({
  name: 'get_trip_profile',
  description:
    "Read everything saved about the user: home airport and preferences, the watchlist, and the trips being tracked with their trip_id. Returns profile null when no home airport is saved yet. Costs nothing.",
  input: Schema.Struct({}),
  run: async (_input, { store, now }) => {
    const profile = await loadProfile(store)
    return {
      profile: profile ? describeProfile(profile) : null,
      watchlist: await loadWatchlist(store),
      tracked_trips: (await loadTrips(store, isoDay(now))).map(describeTrip),
    }
  },
})

export const resetTripProfile = tool({
  name: 'reset_trip_profile',
  description:
    "Erase everything saved about the user: home airport, preferences, watchlist, tracked trips and alert history. Call it only when they ask to start over, reset, or be forgotten.",
  input: Schema.Struct({}),
  run: async (_input, { store }) => {
    await clearProfile(store)
    return { cleared: true }
  },
})

export const findCheapFlights = tool({
  name: 'find_cheap_flights',
  description:
    'List the cheapest round-trip fares from the home airport, cheapest first, inside the part of the world the user wants. Use for "where can I go for under $300 in February?", "cheapest flights abroad this spring" or "cheapest flights to Tokyo". Say where to look with scope, countries, continents and exclude_countries (they combine), or with destinations for named cities. With no limits at all it searches anywhere and also returns cheapest_abroad, the cheapest fare in each of the three cheapest countries outside the home country, because the overall cheapest are nearly always domestic. Fares are cached lowest prices for one adult and are not yet checked against the usual price.',
  input: Schema.Struct({
    depart_from: Schema.optional(day),
    depart_to: Schema.optional(day),
    max_price_usd: Schema.optional(Schema.Number),
    ...where,
    destinations: Schema.optional(
      Schema.Array(Schema.String).annotate({
        description: 'IATA city or airport codes, when the user names cities or airports (Tokyo is ["TYO"]). For a whole country use countries instead.',
      }),
    ),
  }),
  run: async (input, { store, monid, now }) => {
    const profile = await loadProfile(store)
    if (!profile) return NO_PROFILE
    const scope = readWhere(input)
    const fares = await scanFares(monid, store, profile, {
      today: isoDay(now),
      departFrom: input.depart_from,
      departTo: input.depart_to,
      maxPriceUsd: input.max_price_usd,
      destinations: input.destinations?.map((code) => code.trim().toUpperCase()),
      scope,
      want: 8,
      // An unlimited search also asks for the world's main airports, so cheapest_abroad is not just the neighbours.
      gatewayHalf: 0,
    })
    const home = homeCountry(fares)
    const top = fares.slice(0, 8)
    // Only an unlimited search needs the extra list; a narrowed one already is what the user asked for.
    const abroad = isOpen(scope) && !input.destinations?.length ? cheapestAbroad(fares, home, 3).filter((fare) => !top.includes(fare)) : []
    return {
      home_country: home,
      searched: describeScope(scope),
      fares: top.map(describeFare),
      ...(abroad.length ? { cheapest_abroad: abroad.map(describeFare) } : {}),
      ...(top.length === 0 ? { note: 'No cached fare matches that place, those dates and that budget.' } : {}),
    }
  },
})

export const checkPrice = tool({
  name: 'check_price',
  description:
    'Check whether one round trip is a deal: compares the live lowest price for those airports and dates with the route\'s usual price range. Use it before calling any fare a deal, and for "is $420 to Lisbon in May a good price?".',
  input: Schema.Struct({
    origin: Schema.String.annotate({ description: 'Departure airport, IATA code' }),
    destination: Schema.String.annotate({ description: 'Arrival airport, IATA code' }),
    depart_date: day,
    return_date: day,
  }),
  run: async (input, { store, monid, now }) => {
    const profile = await loadProfile(store)
    const verdict = await checkTrip(
      monid,
      store,
      {
        origin: input.origin.trim().toUpperCase(),
        destination: input.destination.trim().toUpperCase(),
        departDate: input.depart_date,
        returnDate: input.return_date,
      },
      { today: isoDay(now), nonstopOnly: profile?.nonstopOnly },
    )
    if (!verdict) return { error: 'No price record for that route and those dates.' }
    return {
      is_deal: verdict.isDeal,
      lowest_price_usd: Math.round(verdict.price),
      usual_range_usd: verdict.typicalLow !== null && verdict.typicalHigh !== null ? [verdict.typicalLow, verdict.typicalHigh] : null,
      why: verdict.reason,
    }
  },
})

export const checkForDeals = tool({
  name: 'check_for_deals',
  description:
    "Look for a real deal from the user's home airport right now: scans fares, checks the best candidates against their usual price, and returns one deal, or deal null. It looks where the saved profile says the daily alerts cover, plus the watchlist; pass scope, countries, continents or exclude_countries only when the user asks about somewhere else this once (\"any deals to Europe right now?\"). Set scheduled true only when the daily loop starts the turn, and then pass nothing else: that run also re-prices the tracked trips that are due. Whenever there is something to send, the result has alert_text, ready to send as it is: the deal, the price drops on tracked trips, or both.",
  input: Schema.Struct({
    scheduled: Schema.Boolean.annotate({ description: 'true for the daily loop run, false when the user asks' }),
    ...where,
  }),
  run: async (input, { store, monid, now }) => {
    const profile = await loadProfile(store)
    if (!profile) return NO_PROFILE
    // The daily run always uses the saved scope, and re-prices the tracked trips that are due.
    if (input.scheduled) {
      const run = await dailyRun(monid, store, profile, now)
      return { ...describeDeal(run.deal), price_drops: run.tripAlerts.length, ...(run.alertText ? { alert_text: run.alertText } : {}) }
    }
    const scope = hasWhere(input) ? readWhere(input) : undefined
    const result = await findDeal(monid, store, profile, { now, scheduled: false, ...(scope ? { scope } : {}) })
    return { ...describeDeal(result), ...(result.deal ? { alert_text: result.deal.alertText } : {}) }
  },
})

export const updateWatchlistTool = tool({
  name: 'update_watchlist',
  description: `Add places to, or remove them from, the user's watchlist: destinations they care about, which are scanned every day whatever the daily alerts otherwise cover, checked first, and alerted ahead of any other deal. Entries are IATA city or airport codes (Tokyo is TYO, Lisbon is LIS). For a country or region, add its two or three main cities. Returns the whole list. At most ${MAX_WATCHLIST} places. Costs nothing.`,
  input: Schema.Struct({
    add: Schema.optional(Schema.Array(Schema.String).annotate({ description: 'IATA city or airport codes to start watching' })),
    remove: Schema.optional(Schema.Array(Schema.String).annotate({ description: 'IATA codes to stop watching' })),
  }),
  run: async (input, { store }) => {
    if (!(await loadProfile(store))) return NO_PROFILE
    return { watchlist: await updateWatchlist(store, input) }
  },
})

export const trackTripTool = tool({
  name: 'track_trip',
  description: `Start watching the price of one round trip with fixed dates, and get its lowest fare right now. Use it when the user has booked a flight and wants to know if it gets cheaper (send paid_price_usd: they are texted when the lowest fare is ${Math.round(PRICE_DROP * 100)}% or more under it), or is planning a trip and wants to know when to buy (send target_price_usd if they named a price; otherwise they are texted when it falls ${Math.round(PRICE_DROP * 100)}% from today's). It tracks the lowest fare for those airports and dates, narrowed by airline, nonstop_only and cabin when given; it cannot follow one particular flight number. Trips are re-priced every ${TRACK_EVERY_DAYS} days by the daily loop and dropped after they depart. At most ${MAX_TRACKED_TRIPS} trips. Tracking the same destination and departure date again replaces the earlier entry.`,
  input: Schema.Struct({
    origin: Schema.String.annotate({ description: 'Departure airport, IATA code' }),
    destination: Schema.String.annotate({ description: 'Arrival airport, IATA code' }),
    destination_city: Schema.optional(Schema.String.annotate({ description: 'The destination as the user says it, e.g. Lisbon. Used in the texts.' })),
    depart_date: day,
    return_date: day,
    paid_price_usd: Schema.optional(Schema.Number.annotate({ description: 'What they paid for the round trip, per person, when it is already booked' })),
    target_price_usd: Schema.optional(Schema.Number.annotate({ description: 'For a trip not booked yet: text them at or under this price' })),
    airline: Schema.optional(
      Schema.String.annotate({ description: 'Two-character airline code, e.g. UA. Compares that airline only. Always send it for a booked trip; ask the user if they did not say.' }),
    ),
    nonstop_only: Schema.optional(Schema.Boolean.annotate({ description: 'true when their flight is nonstop or they only want nonstop' })),
    cabin: Schema.optional(Schema.String.annotate({ description: `${CABINS.join(', ')}. Default economy` })),
  }),
  run: async (input, { store, monid, now }) => {
    const profile = await loadProfile(store)
    const first = await trackTrip(
      monid,
      store,
      {
        origin: input.origin,
        destination: input.destination,
        city: input.destination_city,
        departDate: input.depart_date,
        returnDate: input.return_date,
        paidUsd: input.paid_price_usd,
        targetUsd: input.target_price_usd,
        airline: input.airline,
        nonstop: input.nonstop_only ?? profile?.nonstopOnly,
        cabin: input.cabin,
      },
      isoDay(now),
    )
    return {
      tracking: describeCheck(first, first.note ?? undefined),
      // Seen live: LGA to Detroit was $96 on any airline and $159 nonstop on Delta, the same day.
      ...(first.trip.paidUsd !== null && !first.trip.airline
        ? { warning: 'No airline given for a booked trip, so every airline is compared, budget ones included. Ask which airline they booked and track the trip again with it.' }
        : {}),
    }
  },
})

export const stopTrackingTrip = tool({
  name: 'stop_tracking_trip',
  description: 'Stop watching a tracked trip. Pass its trip_id from get_trip_profile, or its destination airport code when only one tracked trip goes there. Costs nothing.',
  input: Schema.Struct({ trip: Schema.String.annotate({ description: 'trip_id such as LIS-05-03, or a destination airport code' }) }),
  run: async (input, { store, now }) => {
    const { removed, trips } = await stopTracking(store, input.trip, isoDay(now))
    if (!removed) return { error: `No tracked trip matches ${input.trip}.`, tracked_trips: trips.map(describeTrip) }
    return { stopped: describeTrip(removed), tracked_trips: trips.map(describeTrip) }
  },
})

export const checkTrackedTripsTool = tool({
  name: 'check_tracked_trips',
  description:
    'Re-price the tracked trips now and return where each stands against what the user paid, their target, or the price when tracking started. Use for "how are my trips doing?" or "has my Lisbon flight dropped?". A trip already priced today is returned from that check without a new lookup.',
  input: Schema.Struct({}),
  run: async (_input, { store, monid, now }) => {
    const { trips, checks } = await checkTrackedTrips(monid, store, { today: isoDay(now), scheduled: false })
    if (trips.length === 0) return { tracked_trips: [], note: 'No trips are being tracked.' }
    const fresh = new Map(checks.map((check) => [check.trip.id, check]))
    return {
      tracked_trips: trips.map((trip) => {
        const check = fresh.get(trip.id)
        return check ? describeCheck(check) : describeTrip(trip)
      }),
    }
  },
})

export const repriceFare = tool({
  name: 'reprice_fare',
  description:
    'Get the live price for a fare from find_cheap_flights or check_for_deals, using its offer_token. Call it before telling the user a fare can be booked. same_flights false means the cached fare is gone and the result is the cheapest live alternative.',
  input: Schema.Struct({ offer_token: Schema.String }),
  run: async (input, { store, monid, now }) => {
    const live = await reprice(monid, store, input.offer_token, isoDay(now))
    if (!live) return { error: 'No live offer for that fare any more.' }
    return {
      same_flights: live.sameFlights,
      price_usd: Math.round(live.price),
      airline: live.airline,
      stops: stopsLabel(live.stops),
      departs: live.departs,
      returns: live.returns,
      fare_name: live.fareName,
      checked_bag_included: live.checkedBagIncluded,
      price_held_until: live.expiresAt,
      link: live.bookingSearchUrl,
    }
  },
})

export const tools = [
  saveTripProfile,
  getTripProfile,
  resetTripProfile,
  findCheapFlights,
  checkPrice,
  checkForDeals,
  repriceFare,
  updateWatchlistTool,
  trackTripTool,
  stopTrackingTrip,
  checkTrackedTripsTool,
]
