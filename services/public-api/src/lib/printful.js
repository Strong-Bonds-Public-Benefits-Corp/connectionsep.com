'use strict';

/* printful.js — Printful fulfillment + SELF-HEALING variant mapping
 * (Tony, Dec 18, 2026: "every new item mapped correctly, instant on
 * the back end, no manual next-day fulfillment for midnight orders").
 *
 * Why orders were NOT seamless before: the SKU -> Printful sync
 * variant map was a hand-maintained JSON blob in Render env
 * (PRINTFUL_VARIANT_MAP) that only ever covered the Resilience
 * Hoodie (sync product 491447520, mapped Dec 6). Every product
 * added after that — Coping Tee included — was unmapped, so the
 * Dec 17 order paid in Square and then stopped: no Printful order.
 * The Square catalog watch added products to the market but never
 * touched Printful mapping, so the gap grew with every new item.
 *
 * Fix: mapping now resolves server-side, where PRINTFUL_API_KEY
 * already lives, in this order per product:
 *   1. product.printfulSyncVariantId cached in Mongo (instant).
 *   2. PRINTFUL_VARIANT_MAP env entry (legacy, still honored).
 *   3. AUTO-MATCH against the live Printful sync catalog
 *      (GET /sync/products + /sync/products/{id}): normalized
 *      product name + variant label (size/color/dimensions) +
 *      retail price as tiebreak. Only an unambiguous winner is
 *      accepted; it is then cached on the product doc so every
 *      future order is instant. Ambiguous or no match -> the
 *      order is recorded 'ambiguous:<sku>' / 'unmapped:<sku>' and
 *      the seller email says fulfill manually (never silently
 *      dropped, never guessed).
 * Auto-match also runs (a) when a product is seeded via
 * POST /api/admin/seed-products, so a new item is mapped the
 * moment it is added, and (b) on demand for the whole catalog via
 * POST /api/admin/printful/sync-mapping, which returns a
 * mapped/unmapped/ambiguous report.
 *
 * The duplicate $40.00 hoodie sync product 491833815 (same blank/
 * sizes as the $49.50 Resilience Hoodie 491447520) is EXCLUDED
 * from auto-matching on purpose; add more ids via
 * PRINTFUL_EXCLUDED_SYNC_PRODUCT_IDS (comma-separated).
 *
 * Store facts (verified Dec 6, 2026): Square-integrated Printful
 * store id 19035663; /store/* endpoints do not apply. Classic v1:
 * POST /orders (draft) -> POST /orders/{id}/confirm -> GET status.
 * external_id = site order id. A Printful failure never fails the
 * paid site order.
 */

const PRINTFUL_API = 'https://api.printful.com';
const DEFAULT_EXCLUDED_SYNC_PRODUCT_IDS = [491833815]; // duplicate $40 hoodie
const CATALOG_CACHE_MS = 10 * 60 * 1000;

let catalogCache = { at: 0, catalog: null };

function excludedSyncProductIds(env = process.env) {
  const extra = String(env.PRINTFUL_EXCLUDED_SYNC_PRODUCT_IDS || '')
    .split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
  return new Set([...DEFAULT_EXCLUDED_SYNC_PRODUCT_IDS, ...extra]);
}

function envVariantMap(env = process.env) {
  try {
    const parsed = JSON.parse(env.PRINTFUL_VARIANT_MAP || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_err) {
    return null; // signals bad_map to legacy callers
  }
}

/* ---------- name / variant normalization ---------- */

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[®™©]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/(\d)[″"”]?\s*[×x]\s*(\d)/g, '$1x$2') // 3"×4" -> 3x4 dimension token
    .replace(/[″"”]/g, ' in ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(value) {
  const norm = normalizeText(value);
  return norm ? norm.split(' ') : [];
}

/* Market names carry the variant after an em dash:
 * "Coping Tee — M", "Splash Radius Twill Bib Apron — Deep Black",
 * "All the Bells and Coffee Stickers — 3x4 in". No dash = no label. */
function splitMarketName(name) {
  const raw = String(name || '');
  const idx = raw.lastIndexOf(' — ');
  if (idx === -1) return { base: raw.trim(), label: '' };
  return { base: raw.slice(0, idx).trim(), label: raw.slice(idx + 3).trim() };
}

const SIZE_ALIASES = {
  'extra small': 'xs', 'small': 's', 'medium': 'm', 'large': 'l',
  'extra large': 'xl', '2x large': '2xl', 'xxl': '2xl', '3x large': '3xl',
  'xxxl': '3xl', 'one size': 'one size',
};

function normalizeLabelTokens(label) {
  let norm = normalizeText(label);
  for (const [from, to] of Object.entries(SIZE_ALIASES)) {
    norm = norm.replace(new RegExp(`(^| )${from}( |$)`), `$1${to}$2`);
  }
  // "3x4 in" / "15x3.75 in" -> single dimension token + drop unit noise
  return norm.split(' ').filter((t) => t && t !== 'in' && t !== 'inch' && t !== 'inches');
}

function variantLabelTokens(variantName) {
  // Printful variant names look like "Black / M", "11 oz", "3x4 in",
  // "Deep Black", "S/M". Normalize the same way as market labels.
  const parts = String(variantName || '').split('/').map((p) => p.trim());
  // "S/M" is one size, not two parts; keep slash sizes intact.
  const joined = parts.length === 2 && parts.every((p) => /^[a-z]{1,3}$/i.test(p))
    ? [parts.join('/')]
    : parts;
  return joined.flatMap((p) => normalizeLabelTokens(p.replace('/', ' ')));
}

/* ---------- deterministic matcher (pure, unit-tested) ---------- */

/* catalog: [{ syncProductId, name, variants: [{ id, name, retailPrice, sku }] }]
 * product: { sku, name, price }
 * Returns { status:'matched', variantId, syncProductId, score }
 *       | { status:'ambiguous', candidates:[{variantId,syncProductId,variantName,productName,score}] }
 *       | { status:'unmapped', reason } */
function matchProduct(product, catalog, excluded = excludedSyncProductIds()) {
  const { base, label } = splitMarketName(product.name);
  const baseNorm = normalizeText(base);
  const fullNorm = normalizeText(product.name);
  const baseTokens = new Set(tokens(base));
  const labelTokens = normalizeLabelTokens(label);
  const price = typeof product.price === 'number' ? product.price : null;

  const scored = [];
  for (const syncProduct of catalog || []) {
    if (excluded.has(Number(syncProduct.syncProductId))) continue;
    const syncNorm = normalizeText(syncProduct.name);
    const syncTokens = new Set(tokens(syncProduct.name));
    let nameScore = 0;
    if (syncNorm === baseNorm || syncNorm === fullNorm) nameScore = 100;
    else if (baseTokens.size > 0 && [...baseTokens].every((t) => syncTokens.has(t))) nameScore = 80;
    else if (syncTokens.size > 0 && [...syncTokens].every((t) => baseTokens.has(t))) nameScore = 80;
    if (nameScore === 0) continue;

    for (const variant of syncProduct.variants || []) {
      if (variant.ignored) continue;
      // Printful variant names now repeat the product name:
      // "Die-cut stickers / 4x4", "Tough Case for iPhone / iPhone 14",
      // even doubled for the apron. Strip sync-name tokens (multiset,
      // repeatedly) so the remaining tokens are the true label; this
      // also makes exact-label scoring distinguish "iPhone 14" from
      // "iPhone 14 Plus" and apron "Brown" from "Duck Brown".
      let vTokens = variantLabelTokens(variant.name);
      const syncSeq = tokens(syncProduct.name);
      while (syncSeq.length > 0 && vTokens.length > syncSeq.length
          && syncSeq.every((t, i) => vTokens[i] === t)) {
        vTokens = vTokens.slice(syncSeq.length);
      }
      let score = nameScore;
      if (labelTokens.length > 0) {
        // Every market label token (size, color word, dimension)
        // must appear in the Printful variant name. Extra tokens
        // on the Printful side (e.g. a color the market name does
        // not carry) keep it a candidate but create ambiguity if
        // several colors share the size — correctly not guessed.
        // Market "4 in" (square sticker) = Printful "4x4" dimension token.
        const labelOk = labelTokens.every((t) => vTokens.includes(t)
          || (/^\d+(\.\d+)?$/.test(t) && vTokens.includes(`${t}x${t}`)));
        if (!labelOk) continue;
        score += 40;
        if (vTokens.length === labelTokens.length) score += 10; // exact label
      } else if ((syncProduct.variants || []).length === 1) {
        score += 40; // no label and only one variant exists
      }
      if (price !== null && typeof variant.retailPrice === 'number'
          && Math.abs(variant.retailPrice - price) < 0.011) {
        score += 20; // price tiebreak (duplicate listings differ by price)
      }
      scored.push({
        variantId: variant.id,
        syncProductId: syncProduct.syncProductId,
        productName: syncProduct.name,
        variantName: variant.name,
        score,
      });
    }
  }

  if (scored.length === 0) {
    return { status: 'unmapped', reason: 'no Printful sync product/variant matches name+label' };
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const tied = scored.filter((c) => c.score === top.score && c.variantId !== top.variantId);
  if (tied.length > 0) {
    return { status: 'ambiguous', candidates: [top, ...tied].slice(0, 8) };
  }
  return { status: 'matched', variantId: top.variantId, syncProductId: top.syncProductId, score: top.score };
}

/* ---------- Printful sync catalog fetch (cached) ---------- */

async function fetchSyncCatalog(apiKey, fetchImpl = fetch, { force = false } = {}) {
  if (!force && catalogCache.catalog && Date.now() - catalogCache.at < CATALOG_CACHE_MS) {
    return catalogCache.catalog;
  }
  const headers = { Authorization: `Bearer ${apiKey}` };
  const list = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetchImpl(`${PRINTFUL_API}/sync/products?limit=100&offset=${offset}`, { headers });
    if (!res.ok) throw new Error(`printful sync list http_${res.status}`);
    const data = await res.json().catch(() => ({}));
    const page = Array.isArray(data.result) ? data.result : [];
    list.push(...page);
    if (page.length < 100) break;
  }
  const catalog = [];
  const queue = [...list];
  async function worker() {
    while (queue.length > 0) {
      const item = queue.shift();
      let res = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        res = await fetchImpl(`${PRINTFUL_API}/sync/products/${item.id}`, { headers });
        if (res.ok) break;
        // Printful rate-limits bursts (429); silently dropping the
        // product made mapped counts flap run to run (Dec 22, 2026).
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
      if (!res || !res.ok) continue;
      const data = await res.json().catch(() => ({}));
      const result = data.result || {};
      const syncProduct = result.sync_product || item;
      catalog.push({
        syncProductId: syncProduct.id,
        name: syncProduct.name,
        thumbnailUrl: syncProduct.thumbnail_url || null,
        variants: (result.sync_variants || []).map((v) => ({
          id: v.id,
          name: v.name,
          sku: v.sku || null,
          retailPrice: v.retail_price != null ? Number(v.retail_price) : null,
          ignored: Boolean(v.ignored),
          previewUrl: ((v.files || []).find((f) => f.type === 'preview') || {}).preview_url
            || ((v.files || []).find((f) => f.type === 'preview') || {}).url || null,
        })),
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, Math.max(1, list.length)) }, worker));
  catalogCache = { at: Date.now(), catalog };
  return catalog;
}

/* ---------- resolution + persistence ---------- */

async function persistMapping(db, sku, variantId, syncProductId, source) {
  if (!db || !sku) return;
  try {
    await db.collection('products').updateOne(
      { sku },
      { $set: {
        printfulSyncVariantId: variantId,
        printfulSyncProductId: syncProductId || null,
        printfulMapSource: source,
        printfulMappedAt: new Date(),
      } },
    );
  } catch (_err) { /* cache write is best effort; order still proceeds */ }
}

/* product: full product doc (or {sku,name,price,printfulSyncVariantId}).
 * Returns { variantId, source } or { error:'unmapped'|'ambiguous'|'not_configured'|'catalog_unavailable', candidates? } */
async function resolveVariantId({ db, product, apiKey, fetchImpl = fetch, catalog = null, env = process.env }) {
  if (product.printfulSyncVariantId) {
    return { variantId: product.printfulSyncVariantId, source: 'cached' };
  }
  const map = envVariantMap(env);
  if (map && map[product.sku]) {
    await persistMapping(db, product.sku, map[product.sku], null, 'env');
    return { variantId: map[product.sku], source: 'env' };
  }
  if (!apiKey) return { error: 'not_configured' };
  let cat = catalog;
  if (!cat) {
    try {
      cat = await fetchSyncCatalog(apiKey, fetchImpl);
    } catch (_err) {
      return { error: 'catalog_unavailable' };
    }
  }
  const match = matchProduct(product, cat, excludedSyncProductIds(env));
  if (match.status === 'matched') {
    await persistMapping(db, product.sku, match.variantId, match.syncProductId, 'auto');
    return { variantId: match.variantId, syncProductId: match.syncProductId, source: 'auto' };
  }
  return { error: match.status, candidates: match.candidates || [], reason: match.reason || null };
}

/* Map the whole catalog. Cached/env mappings count as mapped (and a
 * cached id that no longer exists in Printful is re-matched).
 * Two market products claiming the same variant = conflict: neither
 * is persisted, both reported ambiguous. */
async function syncPrintfulMapping({ db, apiKey, fetchImpl = fetch, env = process.env }) {
  if (!apiKey) return { error: 'not_configured' };
  const catalog = await fetchSyncCatalog(apiKey, fetchImpl, { force: true });
  const liveVariantIds = new Set(catalog.flatMap((p) => p.variants.map((v) => v.id)));
  const products = await db.collection('products')
    .find({ available: { $ne: false } }).sort({ name: 1 }).toArray();
  const map = envVariantMap(env) || {};

  const results = [];
  for (const product of products) {
    if (product.printfulSyncVariantId && liveVariantIds.has(product.printfulSyncVariantId)) {
      results.push({ sku: product.sku, name: product.name, status: 'mapped', source: 'cached', variantId: product.printfulSyncVariantId });
      continue;
    }
    if (map[product.sku]) {
      results.push({ sku: product.sku, name: product.name, status: 'mapped', source: 'env', variantId: map[product.sku], persist: true });
      continue;
    }
    const match = matchProduct(product, catalog, excludedSyncProductIds(env));
    if (match.status === 'matched') {
      results.push({ sku: product.sku, name: product.name, status: 'mapped', source: 'auto', variantId: match.variantId, syncProductId: match.syncProductId, persist: true });
    } else {
      results.push({ sku: product.sku, name: product.name, status: match.status, reason: match.reason || null, candidates: match.candidates || [] });
    }
  }

  const claims = new Map();
  for (const r of results.filter((x) => x.status === 'mapped')) {
    claims.set(r.variantId, [...(claims.get(r.variantId) || []), r.sku]);
  }
  for (const r of results) {
    if (r.status === 'mapped' && claims.get(r.variantId).length > 1 && r.source === 'auto') {
      r.status = 'ambiguous';
      r.reason = `variant also claimed by ${claims.get(r.variantId).filter((s) => s !== r.sku).join(', ')}`;
      r.persist = false;
    }
  }

  let newlyMapped = 0;
  for (const r of results) {
    if (r.status === 'mapped' && r.persist) {
      await persistMapping(db, r.sku, r.variantId, r.syncProductId || null, r.source);
      newlyMapped += 1;
    }
    delete r.persist;
  }

  const mapped = results.filter((r) => r.status === 'mapped');
  return {
    total: products.length,
    mapped: mapped.length,
    newlyMapped,
    unmapped: results.filter((r) => r.status === 'unmapped'),
    ambiguous: results.filter((r) => r.status === 'ambiguous'),
    excludedSyncProductIds: [...excludedSyncProductIds(env)],
    syncProducts: catalog.length,
    syncVariants: liveVariantIds.size,
    results,
  };
}

/* ---------- order creation ---------- */

/* items: [{ sku, quantity, name?, price?, printfulSyncVariantId? }]
 * Pass db so unmapped SKUs auto-match + cache at order time. */
async function createPrintfulOrder({ orderId, items, recipient, db = null, fetchImpl = fetch, env = process.env }) {
  const apiKey = (env.PRINTFUL_API_KEY || '').trim();
  if (!apiKey) return { attempted: false, status: 'not_configured' };
  if (envVariantMap(env) === null && !db) return { attempted: false, status: 'bad_map' };

  const printfulItems = [];
  for (const item of items) {
    let product = item;
    if (db && (!item.name || !item.printfulSyncVariantId)) {
      const doc = await db.collection('products').findOne({ sku: item.sku }).catch(() => null);
      if (doc) product = { ...doc, ...item, name: item.name || doc.name, price: item.price != null ? item.price : doc.price, printfulSyncVariantId: item.printfulSyncVariantId || doc.printfulSyncVariantId };
    }
    const resolved = await resolveVariantId({ db, product, apiKey, fetchImpl, env });
    if (!resolved.variantId) {
      const kind = resolved.error === 'ambiguous' ? 'ambiguous' : 'unmapped';
      return { attempted: false, status: `${kind}:${item.sku}` };
    }
    printfulItems.push({ sync_variant_id: resolved.variantId, quantity: item.quantity });
  }

  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  try {
    const res = await fetchImpl(`${PRINTFUL_API}/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        external_id: orderId,
        recipient: {
          name: recipient.name,
          address1: recipient.street,
          city: recipient.city,
          state_code: recipient.state,
          country_code: 'US',
          zip: recipient.zip,
          email: recipient.email,
        },
        items: printfulItems,
      }),
    });
    const data = await res.json().catch(() => ({}));
    const printfulOrderId = data && data.result && data.result.id ? String(data.result.id) : '';
    if (!res.ok || !printfulOrderId) {
      return { attempted: true, status: `failed:http_${res.status}` };
    }
    await fetchImpl(`${PRINTFUL_API}/orders/${printfulOrderId}/confirm`, {
      method: 'POST', headers: { Authorization: `Bearer ${apiKey}` },
    }).catch(() => null);
    const check = await fetchImpl(`${PRINTFUL_API}/orders/${printfulOrderId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json()).catch(() => null);
    const liveStatus = check && check.result && check.result.status;
    if (liveStatus === 'draft') return { attempted: true, status: 'created_draft', printfulOrderId };
    if (liveStatus && liveStatus !== 'pending') {
      return { attempted: true, status: `created_${liveStatus}`, printfulOrderId };
    }
    return { attempted: true, status: 'created', printfulOrderId };
  } catch (_err) {
    return { attempted: true, status: 'failed:network_error' };
  }
}

module.exports = {
  createPrintfulOrder,
  resolveVariantId,
  syncPrintfulMapping,
  fetchSyncCatalog,
  matchProduct,
  splitMarketName,
  normalizeText,
  excludedSyncProductIds,
  _resetCatalogCache: () => { catalogCache = { at: 0, catalog: null }; },
};
