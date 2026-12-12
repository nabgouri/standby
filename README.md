# Standby

An iMessage agent that texts you when a flight from your home airport drops below its usual price.

Standby replaces **Going** (formerly Scott's Cheap Flights), a flight-deal newsletter that charges $49 a year for Premium and $199 a year for Elite. Going's staff find cheap fares and email them to members. Standby does the same three steps (scan, judge, alert) with an agent, over iMessage, with no subscription.

Built on [Keiki](https://onkeiki.com) (hosting and iMessage) and [Monid](https://monid.ai) (flight data).

## How it works

1. You text Standby your home airport. It saves it and starts a daily check for you.
2. Once a day it scans the cheapest round-trip fares from that airport.
3. It checks the best candidates against each route's usual price range.
4. It texts you only if a fare is below that range. On every other day it sends nothing.

You can also ask it things at any time: "where can I go for under $300 in February?", "is $420 to Lisbon in May a good price?", "any deals right now?".

### Where it looks

The cheapest fares from any airport are nearly always short domestic hops, so an open question like "where can I go for under $300?" gets one question back first: anywhere, only inside your country, only abroad, or somewhere in particular? Standby takes the answer in any shape and skips the question when you have already said it:

| You say | Standby searches |
| --- | --- |
| "under $300 in Europe" | the continent's main airports |
| "just domestic" | your home country, US territories included for a US traveller |
| "abroad, but not Canada" | 100 main international airports, minus Canada |
| "the US or Mexico" | the main airports of those two countries |
| "Japan" or "Southeast Asia" | the main airports of those countries |
| "Tokyo" | that city |
| "anywhere" | the cheapest places nearby plus 50 main airports worldwide, and it lists the cheapest fares abroad next to the cheapest overall |

Tell it what the daily alerts should cover ("only text me deals abroad") and it saves that. With nothing saved, the daily check watches everywhere and keeps one of its three price checks for the cheapest fare abroad.

Two facts about the fare provider shape all of this. It has no country filter and returns no country, so Standby decides that itself from a table of 9,054 airports built from [OurAirports](https://ourairports.com/data/) (public domain); rebuild it with `bun scripts/build-airports.ts <path-to-airports.csv>`. And a scan that names no destination only returns the cheapest places near the origin: from San Francisco on December 11, 2026 that was 73 US cities and 17 Canadian ones, at $67 to $338, and nothing further. Long-haul fares come back only when their airports are named (the same day, naming Japan's airports returned 34 of them from $853). So anything beyond "domestic" is searched by sending airport lists, taken from that table and from a list of 100 main international airports in [`src/airports.ts`](src/airports.ts).

### Watchlist

Tell it the places you care about ("keep an eye on Tokyo and Lisbon") and it keeps a watchlist of up to ten. City names work for about 200 major cities; a country becomes its two or three main cities. Those places are scanned by name every day, whatever the daily alerts otherwise cover, and take up to two of the day's three price checks, the place that has waited longest first. A deal there is sent ahead of any other and starts with "Watchlist deal".

### Tracked trips and price drops

Give it one trip with exact dates and it follows that price, re-checking every two days until the trip departs. Up to five trips at once.

| You say | Standby texts you when |
| --- | --- |
| "I booked JFK to Lisbon, May 3 to 10, for $640" | the lowest fare for those dates is 10% or more under what you paid |
| "tell me when Tokyo in April is under $800" | the lowest fare is at or under your target |
| "tell me if Denver for Thanksgiving gets cheaper" | the lowest fare is 10% under its price on the day you asked |

After a text, the next one needs the price to fall another 5%. Name the airline, say the flight is nonstop, or give the cabin, and only those fares are compared. This matters: on December 12, 2026, New York (LGA) to Detroit for January 19 to 24 was $96 on any airline and $159 nonstop on Delta, so Standby asks for the airline of a booked trip. It follows the lowest fare for the airports and dates, not one flight number, and the text says so:

```
Price drop on your booked trip: Lisbon (JFK–LIS), May 3–10.

The lowest fare for those dates is now $560, $80 (13%) under the $640 you paid. If that is your flight, ask the airline about a credit for the difference.

Check it: https://www.google.com/travel/flights?q=Flights%20from%20JFK%20to%20LIS%20on%202027-05-03%20through%202027-05-10
```

The Lisbon numbers are test data. The rules live in [`priceDrop`](src/deals.ts).

### The deal alert

An alert looks like this (three iMessage bubbles, plain text):

```
Deal from New York: Cleveland for $133 round trip.

Under the usual $180–$320 for these dates. Feb 11–15, JetBlue Airways, nonstop.

Check it: https://www.google.com/travel/flights?q=Flights%20from%20JFK%20to%20CLE%20on%202027-02-11%20through%202027-02-15
```

The wording and layout come from the code; the Cleveland numbers are test data.

## A real conversation

This is the conversation in the demo video, recorded in Keiki's phone preview on December 12, 2026 with the deployed agent. Standby's replies are copied from the recording, and the fares are live Monid results from that day. The $185 booking is an example figure.

> **You:** Hi
>
> **Standby:** Hi! What's your home airport or city? I watch round-trip fares from there and text you only when one is priced below what that route usually costs.
>
> **You:** New York
>
> **Standby:** You're set with New York (all airports). I check fares every day and text you at most once a day, only when something is truly below its usual price. You can ask me about flights any time. You can also give me places to watch first, or a trip with dates, booked or not, and I'll follow its price.
>
> **You:** Where can I go for under $400
>
> **Standby:** Happy to look. Where do you want to search: anywhere, only inside the US, only abroad, or particular countries or regions?
>
> **You:** abroad, but not Canada
>
> **Standby:** Abroad, not Canada, under $400 from New York: Punta Cana, Dominican Republic: $279, Jan 26 to Feb 3, Delta, nonstop. Nassau, Bahamas: $280, Mar 16 to 23, Delta, nonstop. Montego Bay, Jamaica: $299, Jan 25 to Feb 4, JetBlue, nonstop. Oranjestad, Aruba: $306, Jan 4 to 13, Delta, nonstop. Liberia, Costa Rica: $321, Jan 23 to 27, American, 1 stop. These are the lowest cached fares, not confirmed deals. Want me to check whether one is actually below its usual price?
>
> **You:** Keep an eye on Tokyo and Lisbon
>
> **Standby:** Done. Your watchlist is Tokyo and Lisbon. They're checked first every day, whatever the daily alerts otherwise cover, and a deal there reaches you ahead of any other.
>
> **You:** I booked LaGuardia to Detroit, Jan 19 to 24, for $185
>
> **Standby:** Nice, I can follow that one. Which airline did you book, and is it nonstop? Also, is $185 per person?
>
> **You:** Delta, nonstop
>
> **Standby:** Tracking LaGuardia to Detroit, Jan 19 to 24, on Delta nonstop. The lowest Delta nonstop fare right now is $159, already under your $185, so it's worth asking Delta about a credit for the difference. I'll text you when the lowest fare drops to $166 or less (10% under what you paid), and I look every two days. I watch the lowest fare for those airports and dates, which may not be your exact flight.
>
> **You:** Any deals right now?
>
> **Standby:** Watchlist deal from New York: Tokyo for $1079 round trip. 30% under its 60-day median of $1537. Apr 6–14. Check it: https://www.google.com/travel/flights?q=Flights%20from%20EWR%20to%20HND%20on%202027-04-06%20through%202027-04-14

Three things to notice. The open question gets a question back before any search. The fare list is labelled as cached fares, not deals. And the booked trip is not tracked until the airline is known, because the cheapest fare on any airline that day was a different, lower number.

## What counts as a deal

A cheap route at its normal price is not a deal. Standby judges the live lowest price for the exact airports and dates against that route's own record from Google Flights:

| Verdict | Rule |
| --- | --- |
| Great deal | The price is under the bottom of the route's usual range. |
| Good deal | Google rates the price "low", or it is 20% or more under the route's 60-day median. |
| Not a deal | Everything else. Standby stays silent. |

The rule lives in [`judge`](src/deals.ts) and is covered by tests, including a real case: New York to Orlando at $144 against a usual range of $55–$190 is correctly not a deal.

## Tools

The agent has eleven tools. Each paid lookup is a single Monid call.

| Tool | What it does | Monid endpoint | Cost |
| --- | --- | --- | --- |
| `save_trip_profile` | Saves home airport, budget, trip length, nonstop preference and what the daily alerts cover | none | free |
| `get_trip_profile` | Reads the saved profile, the watchlist and the tracked trips | none | free |
| `reset_trip_profile` | Erases everything saved about the user when they say "start over" | none | free |
| `find_cheap_flights` | Cheapest cached round trips from the home airport, inside the part of the world the user wants | `jinko` `/flights/destinations` | $0.002 to $0.006 |
| `check_price` | Is this trip below its usual price? | `serpapi` `/google/flights` | $0.015 |
| `check_for_deals` | Scan, check up to 3 destinations, return one deal or none. The daily run also re-prices the tracked trips that are due | both of the above | up to $0.053, plus $0.015 a trip |
| `reprice_fare` | Live price for a scanned fare before the user books | `jinko` `/flights/search` | $0.01 |
| `update_watchlist` | Adds and removes watchlist places | none | free |
| `track_trip` | Starts tracking a trip and prices it once | `serpapi` `/google/flights` | $0.015 |
| `stop_tracking_trip` | Stops tracking a trip | none | free |
| `check_tracked_trips` | Re-prices the tracked trips when the user asks how they stand | `serpapi` `/google/flights` | $0.015 a trip |

A scan makes one to three calls: airports are asked for 50 to a call, and a domestic search reads further down the price list until enough fares match. A watchlist adds one more call to the daily run.

The daily check is a Keiki loop (`daily-deal-check`, in [`src/prompt.ts`](src/prompt.ts)) that calls `check_for_deals`. It skips destinations it checked in the last three days, so successive days cover more of the map, and it never repeats an alert for the same destination within a week. A deal on the watchlist goes first; after that, between two deals of the same grade, it alerts on the one furthest below its usual price. A price drop on a tracked trip is sent in the same daily text, ahead of the deal.

## Cost

The daily check costs at most $0.049 per user per day in Monid calls when it watches anywhere: two scan calls (the nearby one, and one half of the 100 main international airports, alternating by day) and three price checks. That is about $18 a year per user if every check runs every day, against $49 a year for Going Premium. A user who narrows the alerts can cost up to $0.051 a day, because the scan may take three calls.

A watchlist adds $0.002 a day, under $1 a year. Each tracked trip adds $0.015 every two days, about $2.74 for a trip tracked all year. A user with a watchlist and five trips tracked every day of the year would cost about $32 a year. These figures leave out the Keiki plan and model usage.

Each user is capped at 15 scans, 9 price checks, 5 re-prices and 8 tracked-trip checks a day, so one texter cannot drain the Monid wallet. Tracked trips have their own count, so following them never uses up the checks a user's questions need. The caps are in [`src/standby.ts`](src/standby.ts).

## Setup

You need [Bun](https://bun.sh), a Keiki account and a Monid account.

```sh
bun install
cp .env.example .env
```

Fill in `.env`:

- `KEIKI_API_KEY`: an org-wide key from https://onkeiki.com/settings?tab=api-keys
- `MONID_API_KEY`: a key from https://app.monid.ai/access/api-keys

Then push the agent to Keiki:

```sh
bun run sync
```

This uploads the prompt, the eleven tools, the daily loop and the Monid key (stored as an encrypted Keiki secret). Keiki hosts the agent from then on; nothing keeps running on your machine.

To talk to it without a phone, open the agent's Test tab in the Keiki dashboard. To text it, open the Channels tab for the shared iMessage number and join code.

## Tests

```sh
bun test
bun run typecheck
```

The tests cover the deal rule, search scope, candidate selection, the watchlist, tracked trips and the price-drop rule, alert wording, the Monid client and the daily run. They use trimmed copies of real Monid responses in [`test/fixtures`](test/fixtures), and no network.

## Project layout

| File | Purpose |
| --- | --- |
| [`src/agent.ts`](src/agent.ts) | Agent definition and `kit.sync()` |
| [`src/prompt.ts`](src/prompt.ts) | System prompt and the daily loop |
| [`src/tools.ts`](src/tools.ts) | The eleven tools |
| [`src/standby.ts`](src/standby.ts) | Scan, price check, watchlist, tracked trips, daily run, re-price, per-user caps |
| [`src/deals.ts`](src/deals.ts) | Pure deal logic, search scope, the price-drop rule and alert wording |
| [`src/airports.ts`](src/airports.ts) | Country and continent of an airport, read from the generated `airports-data.ts` |
| [`src/cities.ts`](src/cities.ts) | City names to codes, so "Tokyo" on the watchlist becomes TYO |
| [`src/monid.ts`](src/monid.ts) | Monid REST client |
| [`scripts/build-airports.ts`](scripts/build-airports.ts) | Rebuilds `airports-data.ts` from OurAirports |

## Limits

- **Standby does not book.** It gives a link and you book with the airline.
- **Scanned fares are cached.** A scanned fare can be gone by the time you look, which is why the verdict uses the live Google price and `reprice_fare` exists. In testing, a $99 cached fare to Detroit re-priced live at $159 a day later.
- **It only price-checks three destinations a day.** A deal on a route outside that day's three is missed until its turn comes.
- **A continent or "abroad" search only covers 100 main international airports.** A cheap fare to a smaller airport is missed. Naming the country or city avoids this, because its own airports are asked for.
- **A tracked trip follows the lowest fare, not your flight.** Standby compares the lowest fare for the airports and dates, narrowed by airline, nonstop and cabin when you give them. It does not follow one flight number, so a drop may be on a different departure than the one you booked.
- **A watchlist place waits its turn.** Two watchlist places are price-checked a day, so with ten on the list each is checked every five days.
- **No mistake fares, points deals or business-class deals.** Going's staff catch pricing errors that a price-range check can miss, Going Premium sends points and miles deals, and Going Elite covers premium cabins. Standby's deal alerts cover economy round trips paid in cash. A tracked trip can be in any cabin.
- **One date pair per deal.** Going only sends a deal with at least ten departure dates. Standby alerts on the single cheapest date pair it found.
- **Keiki limits proactive texts.** Keiki allows three sends since a contact's last reply, so daily alerts pause until the user texts back.
- **The daily loop needs an active Keiki plan.** Keiki's docs say loop installation is disabled for sandbox organizations.

## License

[MIT](LICENSE)
