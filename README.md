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

An alert looks like this (three iMessage bubbles, plain text):

```
Deal from New York: Cleveland for $133 round trip.

Under the usual $180–$320 for these dates. Feb 11–15, JetBlue Airways, nonstop.

Check it: https://www.google.com/travel/flights?q=Flights%20from%20JFK%20to%20CLE%20on%202027-02-11%20through%202027-02-15
```

The wording and layout come from the code; the Cleveland numbers are test data.

## A real conversation

This is the first conversation with the deployed agent, run in Keiki's phone preview on December 11, 2026. The fares are live Monid results from that day.

> **You:** Hi
>
> **Standby:** Hey — what's your home airport?
>
> **You:** New York
>
> **Standby:** Got it — NYC is saved. I'll watch round-trip fares from New York and only text you when one drops below its usual price.
>
> **You:** Where can I go for under $200 in February?
>
> **Standby:** A few cheap ones from NYC in February: Detroit $99 on Frontier, Cleveland $133 on JetBlue, Melbourne FL $148 on Delta, Washington $151 on JetBlue, and Austin $152 on Frontier. If you want, I can check which ones are actually below their usual price.
>
> **You:** is the Detroit one a good price?
>
> **Standby:** $99 to Detroit is cheap, but not a deal. That route is usually $70–$145 for those dates, so it's right in the normal range.
>
> **You:** Any deals right now?
>
> **Standby:** Yep — Detroit is $68 round trip for Jan 19–24, and that's under the usual $70–$165. Check it here: https://www.google.com/travel/flights?q=Flights%20from%20LGA%20to%20DTW%20on%202027-01-19%20through%202027-01-24

The fourth reply is the point of the product: a $99 fare that sounds cheap is called normal, because it is.

## What counts as a deal

A cheap route at its normal price is not a deal. Standby judges the live lowest price for the exact airports and dates against that route's own record from Google Flights:

| Verdict | Rule |
| --- | --- |
| Great deal | The price is under the bottom of the route's usual range. |
| Good deal | Google rates the price "low", or it is 20% or more under the route's 60-day median. |
| Not a deal | Everything else. Standby stays silent. |

The rule lives in [`judge`](src/deals.ts) and is covered by tests, including a real case: New York to Orlando at $144 against a usual range of $55–$190 is correctly not a deal.

## Tools

The agent has seven tools. Each paid one is a single Monid call.

| Tool | What it does | Monid endpoint | Cost |
| --- | --- | --- | --- |
| `save_trip_profile` | Saves home airport, budget, trip length, nonstop preference | none | free |
| `get_trip_profile` | Reads the saved profile | none | free |
| `reset_trip_profile` | Erases the saved profile and alert history when the user says "start over" | none | free |
| `find_cheap_flights` | Cheapest cached round trips from the home airport | `jinko` `/flights/destinations` | $0.002 |
| `check_price` | Is this trip below its usual price? | `serpapi` `/google/flights` | $0.015 |
| `check_for_deals` | Scan, check up to 3 destinations, return one deal or none | both of the above | up to $0.047 |
| `reprice_fare` | Live price for a scanned fare before the user books | `jinko` `/flights/search` | $0.01 |

The daily check is a Keiki loop (`daily-deal-check`, in [`src/prompt.ts`](src/prompt.ts)) that calls `check_for_deals`. It skips destinations it checked in the last three days, so successive days cover more of the map, and it never repeats an alert for the same destination within a week.

## Cost

The daily check costs at most $0.047 per user per day in Monid calls: one scan and three price checks. That is about $17 a year per user if every check runs every day, against $49 a year for Going Premium. This figure leaves out the Keiki plan and model usage.

Each user is capped at 15 scans, 9 price checks and 5 re-prices a day, so one texter cannot drain the Monid wallet. The caps are in [`src/standby.ts`](src/standby.ts).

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

This uploads the prompt, the seven tools, the daily loop and the Monid key (stored as an encrypted Keiki secret). Keiki hosts the agent from then on; nothing keeps running on your machine.

To talk to it without a phone, open the agent's Test tab in the Keiki dashboard. To text it, open the Channels tab for the shared iMessage number and join code.

## Tests

```sh
bun test
bun run typecheck
```

The tests cover the deal rule, candidate selection, alert wording, the Monid client and the daily run. They use trimmed copies of real Monid responses in [`test/fixtures`](test/fixtures), and no network.

## Project layout

| File | Purpose |
| --- | --- |
| [`src/agent.ts`](src/agent.ts) | Agent definition and `kit.sync()` |
| [`src/prompt.ts`](src/prompt.ts) | System prompt and the daily loop |
| [`src/tools.ts`](src/tools.ts) | The seven tools |
| [`src/standby.ts`](src/standby.ts) | Scan, price check, daily run, re-price, per-user caps |
| [`src/deals.ts`](src/deals.ts) | Pure deal logic and alert wording |
| [`src/monid.ts`](src/monid.ts) | Monid REST client |

## Limits

- **Standby does not book.** It gives a link and you book with the airline.
- **Scanned fares are cached.** A scanned fare can be gone by the time you look, which is why the verdict uses the live Google price and `reprice_fare` exists. In testing, a $99 cached fare to Detroit re-priced live at $159 a day later.
- **It only price-checks three destinations a day.** A deal on a route outside that day's three is missed until its turn comes.
- **No mistake fares or business class.** Going's staff catch pricing errors that a price-range check can miss, and Going Elite covers premium cabins. Standby covers economy round trips only.
- **Keiki limits proactive texts.** Keiki allows three sends since a contact's last reply, so daily alerts pause until the user texts back.
- **The daily loop needs an active Keiki plan.** Keiki's docs say loop installation is disabled for sandbox organizations.
