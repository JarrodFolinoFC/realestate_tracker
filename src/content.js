// RealEstate Price Tracker — records realestate.com.au listing prices as you
// browse, keeps a per-property price history in chrome.storage.local, and adds
// an info icon on each card to view it.
//
// Design notes:
//  • Cards are keyed by their **listing id** (the trailing number in the details
//    href, e.g. /property-townhouse-vic-yarraville-151696544), NOT the DOM node —
//    the node is recreated on every visit and its class names (Card__Box-sc-…)
//    are build-hashed and unstable. We target stable selectors only:
//    article[data-testid="ResidentialCard"], .property-price, a.details-link.
//  • A new history entry is appended only when the price *changes*; unchanged
//    revisits just bump lastSeen + timesSeen. Full history is always viewable.
//  • Cards load on scroll / pagination, so a MutationObserver re-scans as new
//    articles appear. Each card element is processed once (data-rea-done).

const KEY_PREFIX = "rea:";

// ── Price parsing ────────────────────────────────────────────────────────────

// Pull every dollar figure out of a price string, honouring k/m suffixes.
// "$690,000 - $759,000" → [690000, 759000]; "Offers above $1.2m" → [1200000].
function parseAmounts(raw) {
  const out = [];
  const re = /\$\s*([\d,]+(?:\.\d+)?)\s*([mk])?/gi;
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

// A parsed price: the raw text plus numeric low/high bounds (null when the price
// is non-numeric, e.g. "Contact Agent").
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
  return "$" + n.toLocaleString("en-AU");
}

// A short human label for a parsed price (range or single, else the raw text).
function priceLabel(price) {
  if (price.low == null) return price.raw || "—";
  if (price.high != null && price.high !== price.low) {
    return `${fmtMoney(price.low)} – ${fmtMoney(price.high)}`;
  }
  return fmtMoney(price.low);
}

// Representative value for delta maths: the midpoint of a range, else the single
// figure. null for text-only prices.
function midpoint(price) {
  if (price.low == null) return null;
  if (price.high == null) return price.low;
  return (price.low + price.high) / 2;
}

// Compare two parsed prices → { dir: 'up'|'down'|'flat', diff, pct } or null
// when either side has no numbers to compare.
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

function cardInfo(card) {
  const link = card.querySelector("a.details-link, a.residential-card__details-link");
  const href = link?.getAttribute("href") || "";
  // Listing id = the trailing number group in the details href.
  const idMatch = href.match(/-(\d+)(?:[/?#]|$)/);
  const id = idMatch ? idMatch[1] : null;
  const priceEl = card.querySelector(".property-price, .residential-card__price");
  const priceText = priceEl?.textContent?.trim() || "";
  const address = link?.textContent?.trim() || "";
  const url = href ? new URL(href, location.origin).href : "";
  return { id, priceText, address, url, priceEl };
}

// ── Core: record a price into the local-storage DB ───────────────────────────

// Persist a price for `id` into chrome.storage.local, appending a history entry
// only when the price actually changed. Shared by the card scanner (search
// pages) and the detail-page tracker below. Returns { rec, change }.
async function recordPrice(id, priceText, address, url) {
  const now = Date.now();
  const price = parsePrice(priceText);
  let rec = await getRecord(id);
  let change = null; // set when this visit recorded a price move

  if (!rec) {
    rec = {
      id,
      address,
      url,
      firstSeen: now,
      lastSeen: now,
      timesSeen: 1,
      current: price,
      // history[0] is the initial price; later entries are changes.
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

  const { id, priceText, address, url, priceEl } = cardInfo(card);
  if (!id || !priceText) {
    card.dataset.reaDone = "skip"; // ad / non-listing / not yet rendered
    return;
  }

  const { rec, change } = await recordPrice(id, priceText, address, url);
  injectHistory(card, priceEl, rec);
  if (change) flagCard(card, change);
}

// ── UI: inline price movements on each card ──────────────────────────────────
// No info icon / popover — each card shows its price history (every movement and
// the date it was recorded) directly under the price, oldest → newest.

function shortDate(ts) {
  return new Date(ts).toLocaleDateString("en-AU", { day: "numeric", month: "short" });
}

function injectHistory(card, priceEl, rec) {
  // Re-render so a freshly recorded movement appears immediately.
  card.querySelector(".rea-history")?.remove();

  const host =
    priceEl?.closest(".residential-card__price") ||
    priceEl?.parentElement ||
    card.querySelector(".residential-card__title") ||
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
      `realestate-prices-${new Date().toISOString().slice(0, 10)}.json`,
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
      `realestate-prices-${new Date().toISOString().slice(0, 10)}.csv`,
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
    'article[data-testid="ResidentialCard"]:not([data-rea-done]), article.residential-card:not([data-rea-done])',
  );
  for (const card of cards) await processCard(card);
  const ctrl = document.getElementById("rea-control");
  if (ctrl?._count) refreshExportCount(ctrl._count);
}

function scheduleScan() {
  if (scanScheduled) return;
  scanScheduled = true;
  // Coalesce bursts of DOM mutations (infinite scroll adds many nodes at once).
  setTimeout(scan, 150);
}

// ── Property-detail page ─────────────────────────────────────────────────────
// realestate.com.au class names are build-hashed, so the detail enhancements
// below anchor on the stable hooks the page actually keeps: the `.divided-content`
// section wrapper (each detail block is a direct child of it), the AI-highlights
// disclaimer text, `#renovation-calculator`, the `calculator*Placeholder` mount
// classes, `.property-price`, `.property-info-address`, and the templated image
// hashes. A short, plain date for the price chart's axis labels.

const REA_ID_RE = /-(\d+)\/?$/;

function detailListingId() {
  const m = location.pathname.match(REA_ID_RE);
  return m ? m[1] : null;
}
function isDetailPage() {
  return /^\/(?:sold\/)?property-.+-\d+\/?$/.test(location.pathname);
}

function fmtDay(ts) {
  return new Date(ts).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

// Hide via a data attribute + a `!important` stylesheet rule, so a React
// re-render can't clear it (React doesn't manage attributes it never set); the
// MutationObserver re-applies if the node is swapped out entirely.
function hideEl(el) {
  if (el && el.nodeType === 1 && !el.hasAttribute("data-rea-hidden")) {
    el.setAttribute("data-rea-hidden", "");
  }
}

// The section chunk for `el`: climb to the direct child of `.divided-content`
// (each detail section is one such child), else return `el` itself.
function detailSectionOf(el) {
  let node = el;
  while (node && node.parentElement) {
    if (node.parentElement.classList?.contains("divided-content")) return node;
    node = node.parentElement;
  }
  return el;
}

// The tightest element whose normalised text contains `needle` (case-insensitive).
function findByText(needle) {
  const want = needle.toLowerCase();
  let best = null;
  const els = document.querySelectorAll(".divided-content *");
  for (const el of els) {
    const t = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (t.includes(want) && (!best || el.textContent.length < best.textContent.length)) {
      best = el;
    }
  }
  return best;
}

// Remove the big hero image (the thumbnails below it stand in for it), the AI
// "Property highlights" summary + its disclaimer, and the borrowing-power /
// renovation calculators.
function applyDetailHides() {
  // Hero image container (big image + media bar + the page's 3 thumbnails) —
  // our own tile grid below stands in for it. Keep the property-info pip
  // (address / price / inspection) that sits alongside it in the poster.
  document.querySelectorAll(".hero-poster__mosaic, .hero-image").forEach(hideEl);

  // AI highlights block (heading + disclaimer + AI bullet list) — anchored on
  // the unique disclaimer sentence, hidden as a whole section.
  const disclaimer = findByText("ai-generated from property description");
  if (disclaimer) hideEl(detailSectionOf(disclaimer));

  // Home-loan / borrowing / affordability calculators: their loading
  // placeholders (stable mount classes) and whichever launcher A/B variant
  // loads ("How much can I borrow" / "Can you afford this property").
  document
    .querySelectorAll('[class*="calculator-launcher__Placeholder"], [class*="calculator__Placeholder"]')
    .forEach((el) => hideEl(detailSectionOf(el)));
  for (const phrase of ["how much can i borrow", "can you afford this property"]) {
    const el = findByText(phrase);
    if (el) hideEl(detailSectionOf(el));
  }

  // Renovation calculator — stable mount id/class, present before and after load.
  document
    .querySelectorAll("#renovation-calculator, .renovation-calculator")
    .forEach((el) => hideEl(detailSectionOf(el)));
}

// ── Detail: all-images tile gallery + click-to-enlarge lightbox ───────────────

// This listing's own images + floorplans (up to 18). The full set lives in the
// embedded state JSON, where the listing's media is under `"images":[…]` /
// `"floorplans":[…]` arrays; related-listing / suggested-property thumbnails
// elsewhere on the page only carry a single `"mainImage"`, so scoping to those
// arrays keeps the count to just this property. Falls back to the hero DOM.
// Restricted to `image.*` so agency logos (`/logo.jpg`) / agent photos
// (`/main.jpg`) are excluded either way.
const REA_IMG_RE = /([0-9a-f]{64})(?:\\u002F|\/)image\.(jpg|jpeg|png|gif)/gi;

function collectFromArrays(html) {
  // The JSON is embedded as an escaped string, so keys look like `\"images\":[`.
  const keyRe = /\\?"(?:images|floorplans)\\?"\s*:\s*\[/g;
  const blocks = [];
  let m;
  while ((m = keyRe.exec(html))) {
    const start = m.index + m[0].length - 1; // the '['
    const end = html.indexOf("]", start); // image/floorplan arrays don't nest
    if (end !== -1) blocks.push(html.slice(start, end));
  }
  return blocks.join(" ");
}

function collectListingImages() {
  const html = document.documentElement.innerHTML;
  const seen = new Set();
  const out = [];
  const scan = (text) => {
    let m;
    REA_IMG_RE.lastIndex = 0;
    while ((m = REA_IMG_RE.exec(text))) {
      const hash = m[1].toLowerCase();
      if (seen.has(hash)) continue;
      seen.add(hash);
      out.push({ hash, ext: m[2].toLowerCase() });
    }
  };
  scan(collectFromArrays(html)); // this property's media arrays
  if (!out.length) scan((document.querySelector(".details__hero") || document.body).innerHTML);
  return out.slice(0, 18);
}
function reaImgUrl(img, size) {
  return `https://i2.au.reastatic.net/${size}/${img.hash}/image.${img.ext}`;
}

let lightbox = null;
let lightboxImages = [];
let lightboxIndex = 0;

function showLightbox(i) {
  lightboxIndex = (i + lightboxImages.length) % lightboxImages.length;
  if (!lightbox) {
    lightbox = document.createElement("div");
    lightbox.className = "rea-lightbox";
    lightbox.innerHTML =
      '<button class="rea-lb-close" aria-label="Close">✕</button>' +
      '<button class="rea-lb-nav rea-lb-prev" aria-label="Previous">‹</button>' +
      '<img class="rea-lb-img" alt="Enlarged property image">' +
      '<button class="rea-lb-nav rea-lb-next" aria-label="Next">›</button>';
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox || e.target.classList.contains("rea-lb-close")) hideLightbox();
      else if (e.target.classList.contains("rea-lb-prev")) showLightbox(lightboxIndex - 1);
      else if (e.target.classList.contains("rea-lb-next")) showLightbox(lightboxIndex + 1);
    });
    document.body.appendChild(lightbox);
  }
  lightbox.querySelector(".rea-lb-img").src = reaImgUrl(lightboxImages[lightboxIndex], "1600x1200");
  lightbox.classList.add("rea-lb-open");
  document.addEventListener("keydown", onLightboxKey, true);
}
function hideLightbox() {
  if (lightbox) lightbox.classList.remove("rea-lb-open");
  document.removeEventListener("keydown", onLightboxKey, true);
}
function onLightboxKey(e) {
  if (e.key === "Escape") hideLightbox();
  else if (e.key === "ArrowLeft") showLightbox(lightboxIndex - 1);
  else if (e.key === "ArrowRight") showLightbox(lightboxIndex + 1);
}

function buildGallery() {
  if (document.getElementById("rea-gallery")) return;
  const anchor = document.querySelector(".divided-content");
  if (!anchor) return;
  const images = collectListingImages();
  if (!images.length) return;
  lightboxImages = images;

  const section = document.createElement("section");
  section.id = "rea-gallery";
  section.className = "rea-gallery";
  const h = document.createElement("h2");
  h.className = "rea-section-title";
  h.textContent = `All photos (${images.length})`;
  section.appendChild(h);

  const grid = document.createElement("div");
  grid.className = "rea-gallery-grid";
  images.forEach((img, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rea-tile";
    btn.setAttribute("aria-label", `View image ${i + 1} of ${images.length}`);
    const el = document.createElement("img");
    el.loading = "lazy";
    el.src = reaImgUrl(img, "640x480");
    el.alt = `Property image ${i + 1}`;
    btn.appendChild(el);
    btn.addEventListener("click", () => showLightbox(i));
    grid.appendChild(btn);
  });
  section.appendChild(grid);
  anchor.insertBefore(section, anchor.firstChild);
}

// ── Detail: price-over-time chart (from the local-storage DB) ─────────────────

function renderPriceChart(rec) {
  const wrap = document.createElement("section");
  wrap.id = "rea-price-chart";
  wrap.className = "rea-chart-section";
  const h = document.createElement("h2");
  h.className = "rea-section-title";
  h.textContent = "Price over time";
  wrap.appendChild(h);

  const pts = rec.history
    .map((e) => ({ t: e.at, v: midpoint(e), raw: e.raw }))
    .filter((p) => p.v != null)
    .sort((a, b) => a.t - b.t);

  if (!pts.length) {
    const note = document.createElement("p");
    note.className = "rea-chart-note";
    note.textContent = `No numeric price recorded yet (${rec.current?.raw || "—"}).`;
    wrap.appendChild(note);
    return wrap;
  }

  const W = 600;
  const H = 240;
  const padL = 70;
  const padR = 20;
  const padT = 20;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const vMin = Math.min(...pts.map((p) => p.v));
  const vMax = Math.max(...pts.map((p) => p.v));
  const vLo = vMin === vMax ? vMin * 0.95 : vMin - (vMax - vMin) * 0.1;
  const vHi = vMin === vMax ? vMax * 1.05 : vMax + (vMax - vMin) * 0.1;
  const tMin = pts[0].t;
  const tMax = pts[pts.length - 1].t;

  const x = (t) => (tMax === tMin ? padL + innerW / 2 : padL + ((t - tMin) / (tMax - tMin)) * innerW);
  const y = (v) => padT + innerH - ((v - vLo) / (vHi - vLo)) * innerH;

  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "rea-chart");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Chart of tracked price over time");

  const el = (name, attrs, text) => {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  };

  // y grid + price labels (top / mid / bottom)
  [vHi, (vHi + vLo) / 2, vLo].forEach((v) => {
    svg.appendChild(el("line", { x1: padL, y1: y(v), x2: W - padR, y2: y(v), class: "rea-chart-grid" }));
    svg.appendChild(el("text", { x: padL - 8, y: y(v) + 4, class: "rea-chart-ylabel", "text-anchor": "end" }, fmtMoney(Math.round(v))));
  });

  // line + points
  if (pts.length > 1) {
    svg.appendChild(el("polyline", { points: pts.map((p) => `${x(p.t)},${y(p.v)}`).join(" "), class: "rea-chart-line" }));
  }
  pts.forEach((p) => {
    const dot = el("circle", { cx: x(p.t), cy: y(p.v), r: 4, class: "rea-chart-dot" });
    dot.appendChild(el("title", {}, `${p.raw} · ${fmtDay(p.t)}`));
    svg.appendChild(dot);
  });

  // x labels (first / last date)
  svg.appendChild(el("text", { x: x(tMin), y: H - 10, class: "rea-chart-xlabel", "text-anchor": tMax === tMin ? "middle" : "start" }, fmtDay(tMin)));
  if (tMax !== tMin) {
    svg.appendChild(el("text", { x: x(tMax), y: H - 10, class: "rea-chart-xlabel", "text-anchor": "end" }, fmtDay(tMax)));
  }

  wrap.appendChild(svg);
  const note = document.createElement("p");
  note.className = "rea-chart-note";
  note.textContent =
    pts.length < 2
      ? "Tracking started — the line fills in as the price changes on future visits."
      : `${pts.length} price points · seen ${rec.timesSeen}× since ${fmtDay(rec.firstSeen)}.`;
  wrap.appendChild(note);
  return wrap;
}

let detailRecorded = false;

async function buildPriceChart() {
  if (document.getElementById("rea-price-chart")) return;
  const id = detailListingId();
  if (!id) return;
  const priceEl = document.querySelector(".property-price");
  if (!priceEl) return; // price not mounted yet — the observer retries

  if (!detailRecorded) {
    const address = document.querySelector(".property-info-address, .property-info__address")?.textContent?.trim() || "";
    // Save the current price to the local-storage DB (chrome.storage.local),
    // appending to the per-property history only when it actually changed.
    await recordPrice(id, priceEl.textContent.trim(), address, location.href);
    detailRecorded = true;
  }
  const rec = await getRecord(id);
  if (!rec) return;

  const section = renderPriceChart(rec);
  const gallery = document.getElementById("rea-gallery");
  const anchor = document.querySelector(".divided-content");
  if (gallery) gallery.insertAdjacentElement("afterend", section);
  else if (anchor) anchor.insertBefore(section, anchor.firstChild);
}

let detailScheduled = false;
async function detailPass() {
  detailScheduled = false;
  if (!isDetailPage()) return;
  applyDetailHides(); // idempotent — safe to re-run as sections lazy-load
  buildGallery(); // guarded by #rea-gallery
  await buildPriceChart(); // guarded by #rea-price-chart
}
function scheduleDetail() {
  if (detailScheduled || !isDetailPage()) return;
  detailScheduled = true;
  setTimeout(detailPass, 200);
}

// ── Strip non-essential (ad / analytics / tracking) script tags ──────────────
// Runs at document_idle, so page scripts have already executed — this is DOM
// hygiene that also catches ad scripts injected *later* (GPT, Rubicon, Tealium's
// utag.js). Essentials are allow-listed so the Argonaut SPA keeps working:
// anything from reastatic.net / realestate.com.au static, any inline Argonaut
// bootstrap, and JSON-LD are always kept; unknown external scripts are kept too.

// External src hosts to drop (ads, analytics, RUM, data brokers).
const SCRIPT_BLOCK_SRC = [
  "doubleclick.net",
  "googletagservices",
  "googletagmanager",
  "google-analytics",
  "gpt.js",
  "rubiconproject.com",
  "prebid",
  "reagroupdata.com.au", // Tealium (utag.js)
  "newrelic.com",
  "nr-data.net",
  "zaius.com",
  "id5-sync.com",
  "demdex.net",
  "scorecardresearch",
  "quantserve",
  "connect.facebook",
  "facebook.net",
];
// Inline snippets to drop, matched on a marker in their text.
const SCRIPT_BLOCK_INLINE = ["googletag", "pbjs", "rubiconproject", "NREUM", "newrelic", "google-analytics"];

function stripNonEssentialScripts(root) {
  const scope = root && root.querySelectorAll ? root : document;
  for (const s of scope.querySelectorAll("script")) {
    if (s.dataset.reaKept) continue; // already vetted
    const src = (s.src || "").toLowerCase();
    const type = (s.getAttribute("type") || "").toLowerCase();
    const text = s.textContent || "";

    // Essentials — always keep.
    if (type === "application/ld+json" || type === "application/json") {
      s.dataset.reaKept = "1";
      continue;
    }
    if (/argonaut/i.test(text)) {
      // Argonaut app bootstrap / state (ArgonautExchange, ARGONAUT_*, manifest).
      s.dataset.reaKept = "1";
      continue;
    }
    if (src) {
      if (src.includes("reastatic.net") || src.includes("realestate.com.au/static")) {
        s.dataset.reaKept = "1"; // app bundles
        continue;
      }
      if (SCRIPT_BLOCK_SRC.some((h) => src.includes(h))) {
        s.remove();
        continue;
      }
      s.dataset.reaKept = "1"; // unknown external src → keep (safe default)
      continue;
    }
    // Inline: drop only recognised ad/analytics snippets.
    if (SCRIPT_BLOCK_INLINE.some((m) => text.includes(m))) {
      s.remove();
      continue;
    }
    s.dataset.reaKept = "1";
  }
}

function init() {
  buildExportControl();
  stripNonEssentialScripts(); // drop ad / analytics / tracking <script> tags
  scan();
  scheduleDetail(); // detail-page: hides, gallery, price chart (no-op elsewhere)
  // Re-scan when new cards mount (scroll / pagination / SPA navigation), re-run
  // the detail pass as the SPA lazy-loads its sections, and re-strip any
  // ad/analytics scripts injected after load.
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.addedNodes.length) {
        stripNonEssentialScripts();
        scheduleScan();
        scheduleDetail();
        return;
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
}

init();
