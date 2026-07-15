// Rightmove Price Tracker — records rightmove.co.uk listing prices as you browse
// the search-results pages, keeps a per-property price history in
// chrome.storage.local, and shows each property's first-seen price + every
// movement inline under the card's price.
//
// Design notes:
//  • Scope is deliberately just the search-results cards: price tracking and
//    "first seen", nothing else (no detail-page gallery/chart like the
//    realestate.com.au script).
//  • Cards are keyed by their **listing id**, read from the stable per-card
//    anchor `<a id="prop90601914">` (falling back to the `/properties/<id>` price
//    link). The card DOM node and its class names (`PropertyCard_…__mcK1Z`) are
//    Next.js build-hashed and unstable, so we target `data-testid` hooks only:
//    [data-testid^="propertyCard-vrt-"], [data-testid="property-price"],
//    [data-testid="property-address"].
//  • A new history entry is appended only when the price *changes*; unchanged
//    revisits just bump lastSeen + timesSeen. Full history is always shown.
//  • Cards mount on scroll / pagination / SPA navigation, so a MutationObserver
//    re-scans as new cards appear. Each card is processed once (data-rea-done).
//  • Storage is namespaced under `rm:` so it never collides with the
//    realestate.com.au tracker's `rea:` records; the injected UI reuses the
//    shared `.rea-*` styles from tracker.css.

const KEY_PREFIX = "rm:";

// ── Price parsing (£) ─────────────────────────────────────────────────────────

// Pull every pound figure out of a price string, honouring k/m suffixes.
// "£690,000" → [690000]; "Offers in Region of £1.2m" → [1200000]; "POA" → [].
function parseAmounts(raw) {
  const out = [];
  const re = /£\s*([\d,]+(?:\.\d+)?)\s*([mk])?/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    let n = parseFloat(m[1].replace(/,/g, ""));
    if (Number.isNaN(n)) continue;
    const suffix = (m[2] || "").toLowerCase();
    if (suffix === "m") n *= 1e6;
    else if (suffix === "k") n *= 1e3;
    out.push(Math.round(n));
  }
  return out;
}

// A parsed price: raw text plus numeric low/high bounds (null when non-numeric,
// e.g. "POA").
function parsePrice(raw) {
  const text = raw.replace(/\s+/g, " ").trim();
  const amounts = parseAmounts(text);
  return {
    raw: text,
    low: amounts.length ? Math.min(...amounts) : null,
    high: amounts.length ? Math.max(...amounts) : null,
  };
}

// Canonical form for change detection — case/space-insensitive raw text.
function priceKey(price) {
  return price.raw.toLowerCase().replace(/\s+/g, " ").trim();
}

function fmtMoney(n) {
  if (n == null) return "—";
  return "£" + n.toLocaleString("en-GB");
}

// A short human label for a parsed price (range or single, else the raw text).
function priceLabel(price) {
  if (price.low == null) return price.raw || "—";
  if (price.high != null && price.high !== price.low) {
    return `${fmtMoney(price.low)} – ${fmtMoney(price.high)}`;
  }
  return fmtMoney(price.low);
}

// Representative value for delta maths: range midpoint, else the single figure.
function midpoint(price) {
  if (price.low == null) return null;
  if (price.high == null) return price.low;
  return (price.low + price.high) / 2;
}

// Compare two parsed prices → { dir, diff, pct } or null when either side has no
// numbers to compare.
function priceDelta(oldPrice, newPrice) {
  const a = midpoint(oldPrice);
  const b = midpoint(newPrice);
  if (a == null || b == null) return null;
  const diff = b - a;
  return {
    dir: diff > 0 ? "up" : diff < 0 ? "down" : "flat",
    diff: Math.abs(diff),
    pct: a ? (diff / a) * 100 : 0,
  };
}

// ── Storage ──────────────────────────────────────────────────────────────────

function getRecord(id) {
  return new Promise((resolve) => {
    chrome.storage.local.get(KEY_PREFIX + id, (obj) =>
      resolve(obj[KEY_PREFIX + id] || null),
    );
  });
}

function setRecord(id, rec) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [KEY_PREFIX + id]: rec }, resolve);
  });
}

function getAllRecords() {
  return new Promise((resolve) => {
    chrome.storage.local.get(null, (obj) => {
      const recs = [];
      for (const [k, v] of Object.entries(obj)) {
        if (k.startsWith(KEY_PREFIX)) recs.push(v);
      }
      resolve(recs);
    });
  });
}

// ── Card scraping ────────────────────────────────────────────────────────────

// Listing id + canonical url. Prefer the stable per-card anchor `<a id="prop…">`;
// fall back to the `/properties/<id>` price link.
function cardIdUrl(card) {
  const anchor = card.querySelector('a[id^="prop"]');
  let id = anchor ? anchor.id.replace(/^prop/, "") : null;
  const link =
    card.querySelector('[data-testid="property-price"]') ||
    card.querySelector('a[href*="/properties/"]');
  const href = link?.getAttribute("href") || "";
  if (!id) {
    const m = href.match(/\/properties\/(\d+)/);
    id = m ? m[1] : null;
  }
  const url = href
    ? new URL(href, location.origin).href
    : id
      ? `${location.origin}/properties/${id}`
      : "";
  return { id, url, priceLink: link };
}

// The card's price text, cleaned. The price node + its qualifier ("Guide Price",
// "Offers in Region of") keep readable CSS-module prefixes before the build hash,
// so we target those; the "FEATURED PROPERTY" marker inside the price link is
// stripped from the fallback.
function cardPriceText(priceLink) {
  if (!priceLink) return "";
  const priceNode = priceLink.querySelector('[class*="PropertyPrice_price__"]');
  const qual = priceLink.querySelector('[class*="PropertyPrice_priceQualifier__"]');
  let base = (priceNode?.textContent || "").trim();
  if (!base) base = priceLink.textContent.replace(/featured property/gi, "").trim();
  const q = (qual?.textContent || "").trim();
  return (q ? `${q} ${base}` : base).replace(/\s+/g, " ").trim();
}

function cardInfo(card) {
  const { id, url, priceLink } = cardIdUrl(card);
  const priceText = cardPriceText(priceLink);
  const address =
    card.querySelector('[data-testid="property-address"], address')?.textContent?.trim() || "";
  return { id, priceText, address, url, priceLink };
}

// ── Core: record a price into the local-storage DB ───────────────────────────

// Persist a price for `id`, appending a history entry only when the price
// actually changed. Returns { rec, change }.
async function recordPrice(id, priceText, address, url) {
  const now = Date.now();
  const price = parsePrice(priceText);
  let rec = await getRecord(id);
  let change = null;

  if (!rec) {
    rec = {
      id,
      address,
      url,
      firstSeen: now,
      lastSeen: now,
      timesSeen: 1,
      current: price,
      history: [{ ...price, at: now, initial: true }],
    };
  } else {
    rec.lastSeen = now;
    rec.timesSeen = (rec.timesSeen || 1) + 1;
    if (address) rec.address = address;
    if (url) rec.url = url;
    if (priceKey(price) !== priceKey(rec.current)) {
      const prev = rec.current;
      const delta = priceDelta(prev, price);
      rec.history.push({ ...price, at: now, prev: prev.raw, delta });
      rec.current = price;
      change = { prev, price, delta };
    }
  }

  await setRecord(id, rec);
  return { rec, change };
}

async function processCard(card) {
  // Mark synchronously so the MutationObserver can't double-process this node
  // while the async storage round-trip is in flight.
  if (card.dataset.reaDone) return;
  card.dataset.reaDone = "1";

  const { id, priceText, address, url, priceLink } = cardInfo(card);
  if (!id || !priceText) {
    card.dataset.reaDone = "skip"; // not a trackable listing / not yet rendered
    return;
  }

  const { rec, change } = await recordPrice(id, priceText, address, url);
  injectHistory(card, priceLink, rec);
  if (change) flagCard(card, change);
}

// ── UI: inline price movements on each card ──────────────────────────────────

function shortDate(ts) {
  return new Date(ts).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function injectHistory(card, priceLink, rec) {
  // Re-render so a freshly recorded movement appears immediately.
  card.querySelector(".rea-history")?.remove();

  const host =
    priceLink?.closest('[class*="PropertyPrice_container__"]') ||
    priceLink?.parentElement ||
    card;

  const box = document.createElement("div");
  box.className = "rea-history";

  rec.history.forEach((h) => {
    const row = document.createElement("div");
    row.className = "rea-hist-row";

    const tag = document.createElement("span");
    if (h.delta && h.delta.dir !== "flat") {
      const arrow = h.delta.dir === "up" ? "▲" : "▼";
      tag.className = `rea-delta rea-delta--${h.delta.dir}`;
      tag.textContent = `${arrow} ${fmtMoney(h.delta.diff)} (${h.delta.pct >= 0 ? "+" : ""}${h.delta.pct.toFixed(1)}%)`;
    } else {
      tag.className = h.initial ? "rea-delta rea-delta--first" : "rea-delta rea-delta--flat";
      tag.textContent = h.initial ? "first seen" : "changed";
    }
    row.appendChild(tag);

    const price = document.createElement("span");
    price.className = "rea-hist-price";
    price.textContent = priceLabel(h);
    row.appendChild(price);

    const when = document.createElement("span");
    when.className = "rea-hist-when";
    when.textContent = shortDate(h.at);
    row.appendChild(when);

    box.appendChild(row);
  });

  host.appendChild(box);
}

// ── UI: flag a card whose price changed since last visit ─────────────────────

function flagCard(card, change) {
  const dir = change.delta?.dir || "flat";
  card.dataset.reaChanged = dir;
  if (card.querySelector(".rea-badge")) return;
  const badge = document.createElement("div");
  badge.className = `rea-badge rea-badge--${dir}`;
  const arrow = dir === "up" ? "▲" : dir === "down" ? "▼" : "◆";
  const amount = change.delta ? " " + fmtMoney(change.delta.diff) : "";
  badge.textContent = `${arrow}${amount} · was ${change.prev.raw}`;
  badge.title = `Price changed since your last visit (was ${change.prev.raw})`;
  card.appendChild(badge);
}

// ── UI: floating export control ──────────────────────────────────────────────

function download(name, mime, text) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function toCsv(recs) {
  const cols = ["id", "address", "url", "price_raw", "low", "high", "recorded_at", "kind"];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [cols.join(",")];
  for (const r of recs) {
    for (const h of r.history) {
      rows.push(
        [
          r.id,
          r.address,
          r.url,
          h.raw,
          h.low ?? "",
          h.high ?? "",
          new Date(h.at).toISOString(),
          h.initial ? "initial" : "change",
        ]
          .map(esc)
          .join(","),
      );
    }
  }
  return rows.join("\n");
}

async function refreshExportCount(el) {
  const recs = await getAllRecords();
  const changed = recs.filter((r) => r.history.length > 1).length;
  el.textContent = `🏷 ${recs.length} tracked${changed ? ` · ${changed} moved` : ""}`;
}

function buildExportControl() {
  if (document.getElementById("rea-control")) return;
  const box = document.createElement("div");
  box.id = "rea-control";

  const count = document.createElement("span");
  count.className = "rea-count";
  box.appendChild(count);

  const jsonBtn = document.createElement("button");
  jsonBtn.type = "button";
  jsonBtn.className = "rea-export";
  jsonBtn.textContent = "JSON";
  jsonBtn.addEventListener("click", async () => {
    const recs = await getAllRecords();
    download(
      `rightmove-prices-${new Date().toISOString().slice(0, 10)}.json`,
      "application/json",
      JSON.stringify(recs, null, 2),
    );
  });

  const csvBtn = document.createElement("button");
  csvBtn.type = "button";
  csvBtn.className = "rea-export";
  csvBtn.textContent = "CSV";
  csvBtn.addEventListener("click", async () => {
    const recs = await getAllRecords();
    download(
      `rightmove-prices-${new Date().toISOString().slice(0, 10)}.csv`,
      "text/csv",
      toCsv(recs),
    );
  });

  box.appendChild(jsonBtn);
  box.appendChild(csvBtn);
  document.body.appendChild(box);
  refreshExportCount(count);
  box._count = count;
  return box;
}

// ── Scan orchestration ───────────────────────────────────────────────────────

let scanScheduled = false;
async function scan() {
  scanScheduled = false;
  const cards = document.querySelectorAll(
    '[data-testid^="propertyCard-vrt-"]:not([data-rea-done])',
  );
  for (const card of cards) await processCard(card);
  const ctrl = document.getElementById("rea-control");
  if (ctrl?._count) refreshExportCount(ctrl._count);
}

function scheduleScan() {
  if (scanScheduled) return;
  scanScheduled = true;
  // Coalesce bursts of DOM mutations (pagination / SPA nav swap many nodes).
  setTimeout(scan, 150);
}

function init() {
  buildExportControl();
  scan();
  // Re-scan when new cards mount (pagination / SPA navigation between searches).
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.addedNodes.length) {
        scheduleScan();
        return;
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
}

init();
