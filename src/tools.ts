/**
 * Standby's tools. Keiki bundles each one into a standalone cloud actor at
 * `kit.sync()`, finding it by name among this module's exports, so every tool
 * is exported and this file has no side effects on import.
 */

import { fileURLToPath } from 'node:url'
import { Effect, Schema } from 'effect'
import { defineTool, type ToolContext, type ToolDefinition } from '@onkeiki/agents'
import { formatDates, isoDay, stopsLabel, type Fare } from './deals.js'
import { createMonid, type Monid } from './monid.js'
import { checkTrip, clearProfile, findDeal, loadProfile, reprice, saveProfile, scanFares, type Profile, type Store } from './standby.js'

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
})

const describeFare = (fare: Fare) => ({
  city: fare.city,
  route: `${fare.origin}-${fare.destination}`,
  price_usd: Math.round(fare.price),
  dates: formatDates(fare.departDate, fare.returnDate),
  depart_date: fare.departDate,
  return_date: fare.returnDate,
  airline: fare.airline,
  stops: stopsLabel(fare.stops),
  offer_token: fare.offerToken,
})

const day = Schema.String.annotate({ description: 'Date as YYYY-MM-DD' })

export const saveTripProfile = tool({
  name: 'save_trip_profile',
  description:
    "Save or replace the user's home airport and trip preferences. Call it when they give or change their airport, budget, trip length or nonstop preference. Send every field you know, not only the changed one.",
  input: Schema.Struct({
    home_airports: Schema.Array(Schema.String).annotate({
      description:
        'Three-letter IATA codes. Use the city code for a city with several airports (NYC, LON, CHI, WAS, PAR); use the airport code when the user names one airport.',
    }),
    max_price_usd: Schema.optional(Schema.Number.annotate({ description: 'Highest round-trip price to alert on, in US dollars' })),
    min_trip_days: Schema.optional(Schema.Number.annotate({ description: 'Shortest trip in days. Default 3' })),
    max_trip_days: Schema.optional(Schema.Number.annotate({ description: 'Longest trip in days. Default 10' })),
    nonstop_only: Schema.optional(Schema.Boolean),
  }),
  run: async (input, { store }) => {
    const profile = await saveProfile(store, {
      homeAirports: input.home_airports,
      maxPriceUsd: input.max_price_usd,
      minStayDays: input.min_trip_days,
      maxStayDays: input.max_trip_days,
      nonstopOnly: input.nonstop_only,
    })
    return { saved: describeProfile(profile) }
  },
})

export const getTripProfile = tool({
  name: 'get_trip_profile',
  description: "Read the user's saved home airport and preferences. Returns profile null when nothing is saved yet.",
  input: Schema.Struct({}),
  run: async (_input, { store }) => {
    const profile = await loadProfile(store)
    return { profile: profile ? describeProfile(profile) : null }
  },
})

export const resetTripProfile = tool({
  name: 'reset_trip_profile',
  description:
    "Erase everything saved about the user: home airport, preferences and alert history. Call it only when they ask to start over, reset, or be forgotten.",
  input: Schema.Struct({}),
  run: async (_input, { store }) => {
    await clearProfile(store)
    return { cleared: true }
  },
})

export const findCheapFlights = tool({
  name: 'find_cheap_flights',
  description:
    'List the cheapest round-trip fares from the home airport, cheapest first. Use for "where can I go for under $300 in February?" or "cheapest flights to Tokyo this spring". Fares are cached lowest prices for one adult and are not yet checked against the usual price.',
  input: Schema.Struct({
    depart_from: Schema.optional(day),
    depart_to: Schema.optional(day),
    max_price_usd: Schema.optional(Schema.Number),
    destinations: Schema.optional(
      Schema.Array(Schema.String).annotate({ description: 'IATA city or airport codes to limit the search to. Omit to search everywhere.' }),
    ),
  }),
  run: async (input, { store, monid, now }) => {
    const profile = await loadProfile(store)
    if (!profile) return NO_PROFILE
    const fares = await scanFares(monid, store, profile, {
      today: isoDay(now),
      departFrom: input.depart_from,
      departTo: input.depart_to,
      maxPriceUsd: input.max_price_usd,
      destinations: input.destinations?.map((code) => code.trim().toUpperCase()),
      limit: 8,
    })
    return { fares: fares.slice(0, 8).map(describeFare) }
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
    "Look for a real deal from the user's home airport right now: scans fares, checks the best candidates against their usual price, and returns one deal with ready-to-send alert_text, or deal null. Set scheduled true only when the daily loop starts the turn.",
  input: Schema.Struct({
    scheduled: Schema.Boolean.annotate({ description: 'true for the daily loop run, false when the user asks' }),
  }),
  run: async (input, { store, monid, now }) => {
    const profile = await loadProfile(store)
    if (!profile) return NO_PROFILE
    const result = await findDeal(monid, store, profile, { now, scheduled: input.scheduled })
    if (!result.deal) return { deal: null, reason: result.reason, destinations_checked: result.checked }
    return {
      deal: { ...describeFare(result.deal.fare), price_usd: Math.round(result.deal.verdict.price), why: result.deal.verdict.reason },
      alert_text: result.deal.alertText,
      destinations_checked: result.checked,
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

export const tools = [saveTripProfile, getTripProfile, resetTripProfile, findCheapFlights, checkPrice, checkForDeals, repriceFare]
