# RealEstate Price Tracker — browser extension

Personal [Manifest V3](https://developer.chrome.com/docs/extensions/mv3/intro/)
extension (Brave is Chromium-based, so it loads like a Chrome extension). It
records **realestate.com.au** and **rightmove.co.uk** listing prices as you
browse and builds a per-property price history — no backend, all in
`chrome.storage.local`.

## What it does

On any `www.realestate.com.au/*` page it **automatically processes every
listing card** the moment you land (and again as more cards load on scroll /
pagination — a `MutationObserver` catches them):

- **Records the price** for each property, keyed by its **listing id** (the
  trailing number in the details link, e.g. `…-151696544`) — not the DOM node,
  which is recreated each visit with build-hashed, unstable class names.
- **On every revisit** it bumps the property's `lastSeen` + `timesSeen`. If the
  price has **changed** (single figures *and* ranges like `$690,000 - $759,000`),
  it appends a history entry with the **old price** and the computed change
  (amount + %, up/down).
- **Inline price movements**: under each card's price it lists the full price
  history — every recorded price and the date, oldest → newest (there's no info
  icon / popover; the movements are shown directly on the card).
- **Changed cards are flagged**: a coloured left rail (green = down, red = up)
  and a corner badge (`▼ $10,000 · was $700,000`) so drops/rises jump out.
- **Export**: a small floating control (bottom-right) shows how many properties
  are tracked and downloads everything as **JSON** or **CSV** (one CSV row per
  history entry).

On every realestate.com.au page it also **strips non-essential `<script>` tags**
(ads / analytics / tracking — GPT, Rubicon, Tealium, New Relic, …), with a strict
allow-list so the Argonaut app scripts, JSON-LD, and anything from `reastatic.net`
are always kept. It runs at `document_idle`, so this is DOM hygiene that also
catches ad scripts injected after load rather than a network-level blocker.

On a single **property-detail page** (`/property-…-<id>`) it additionally:

- **Records that listing's price** into the same `chrome.storage.local` DB (so a
  property you only ever open directly still builds a history), and renders a
  **price-over-time chart** (dependency-free SVG) from that history.
- **Shows every photo as a tile grid** ("All photos", 3 columns on desktop) with
  a **click-to-enlarge lightbox** (arrow keys / Esc). The full image set is read
  from the page's embedded state, not just the few visible thumbnails.
- **Removes the big hero image** (the tile grid stands in for it), the AI
  **"Property highlights" summary** and its *"AI-generated from property
  description…"* disclaimer, and the **borrowing-power / affordability and
  renovation calculators**.

  These detail-page tweaks anchor on the page's stable hooks (the
  `.divided-content` section wrapper, the disclaimer sentence, the
  `#renovation-calculator` / `calculator*Placeholder` mount points,
  `.property-price`) rather than the build-hashed class names, and re-apply via
  the `MutationObserver` as the SPA lazy-loads each section.

## rightmove.co.uk

On any `www.rightmove.co.uk/*` search-results page the extension tracks **just
the price + first seen** for every property card (no detail-page gallery/chart —
that's realestate.com.au only):

- **Records the price** for each card, keyed by its **listing id** read from the
  stable per-card anchor `<a id="prop90601914">` (falling back to the
  `/properties/<id>` price link). Handles `£` figures, ranges, `k`/`m` suffixes,
  price qualifiers (`Guide Price £35,000,000`, `Offers in Region of …`), and
  non-numeric prices (`POA`).
- **On every revisit** it bumps `lastSeen` + `timesSeen`, and on a **price
  change** appends a history entry with the old price + computed change.
- **Inline history** under each card's price (first seen + every movement,
  oldest → newest), a **coloured left rail**, and a **corner badge** on changed
  cards — same UI as the realestate.com.au cards.
- **Export**: the same floating control downloads the Rightmove records as
  **JSON** / **CSV** (`rightmove-prices-<date>.…`).

Rightmove is a Next.js app with build-hashed class names, so the script only
relies on stable `data-testid` hooks —
`[data-testid^="propertyCard-vrt-"]`, `[data-testid="property-price"]`,
`[data-testid="property-address"]` — plus the `<a id="prop…">` anchor and the
readable `PropertyPrice_price__` / `PropertyPrice_priceQualifier__` CSS-module
prefixes. Records are namespaced under `rm:` so they never collide with the
realestate.com.au `rea:` records. See `src/rightmove.js`.

### Price handling

The raw price text is always stored. Numeric bounds (`low`/`high`) are parsed
when present — a single price sets both equal; a range keeps both; `k`/`m`
suffixes ("Offers above $1.2m") are expanded. Change detection compares the
normalised raw text, so non-numeric prices ("Contact Agent") are tracked too;
delta maths uses the range midpoint and is skipped when a side has no number.

### Stable selectors

realestate.com.au uses build-hashed class names (`Card__Box-sc-3mecgt-0 dbxWlS`)
that change between deploys, so the extension only relies on stable hooks:
`article[data-testid="ResidentialCard"]`, `.property-price` /
`.residential-card__price`, and `a.details-link`. If the site changes those,
update the selectors in `src/content.js`.

## Storage shape

One `chrome.storage.local` key per property, `rea:<id>`:

```jsonc
{
  "id": "151696544",
  "address": "2A Stooke Street, Yarraville",
  "url": "https://www.realestate.com.au/property-townhouse-vic-yarraville-151696544",
  "firstSeen": 1751000000000,
  "lastSeen": 1751086400000,
  "timesSeen": 3,
  "current": { "raw": "$690,000 - $759,000", "low": 690000, "high": 759000 },
  "history": [
    { "raw": "$700,000 - $770,000", "low": 700000, "high": 770000, "at": 1751000000000, "initial": true },
    { "raw": "$690,000 - $759,000", "low": 690000, "high": 759000, "at": 1751086400000,
      "prev": "$700,000 - $770,000", "delta": { "dir": "down", "diff": 10500, "pct": -1.4 } }
  ]
}
```

## Build & load

```sh
npm run build            # clean → copy src/ to dist/ → generate icons
```

Then load the unpacked extension: `brave://extensions` (or
`chrome://extensions`) → enable **Developer mode** → **Load unpacked** →
select this package's `dist/` folder. Browse to a realestate.com.au search page.

`npm run zip` produces `realestate-price-tracker.zip` for a one-file install.

## Layout

```
src/
  manifest.json   MV3 manifest (storage permission; content scripts on realestate.com.au + rightmove.co.uk)
  content.js      realestate.com.au: cards + detail-page gallery/chart, record/diff prices, inline history + badge, export
  rightmove.js    rightmove.co.uk: search cards only, record/diff £ prices, inline history + badge, export
  tracker.css     injected UI styles (all scoped to .rea-*)
scripts/
  generate-icons.mjs   writes solid red PNG icons into dist/icons (no deps)
```

`dist/` and the `.zip` are build output (git-ignored).
