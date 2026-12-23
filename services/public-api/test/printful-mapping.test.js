'use strict';
/* Matcher + auto-mapping tests. No network, no database, no orders.
 * Run: node test/printful-mapping.test.js */
const assert = require('node:assert');
const { matchProduct, resolveVariantId, syncPrintfulMapping, createPrintfulOrder, _resetCatalogCache } = require('../src/lib/printful');

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed += 1; console.log(`ok - ${name}`); });
}

const catalog = [
  { syncProductId: 491447520, name: 'Resilience Hoodie', variants: [
    { id: 101, name: 'Black / S', retailPrice: 49.5 }, { id: 102, name: 'Black / M', retailPrice: 49.5 },
    { id: 103, name: 'Black / 2XL', retailPrice: 52 } ] },
  { syncProductId: 491833815, name: 'Resilience Hoodie', variants: [ // duplicate $40 — excluded
    { id: 201, name: 'Black / M', retailPrice: 40 } ] },
  { syncProductId: 300, name: 'Coping Tee', variants: [
    { id: 301, name: 'Black / M', retailPrice: 32.5 }, { id: 302, name: 'White / M', retailPrice: 32.5 },
    { id: 303, name: 'Black / L', retailPrice: 32.5 } ] },
  { syncProductId: 400, name: 'Splash Radius Twill Bib Apron', variants: [
    { id: 401, name: 'Deep Black', retailPrice: 37 }, { id: 402, name: 'White', retailPrice: 37 } ] },
  { syncProductId: 500, name: 'Resilience Mug', variants: [
    { id: 501, name: '11 oz', retailPrice: 13.11 }, { id: 502, name: '15 oz', retailPrice: 14.13 } ] },
  { syncProductId: 600, name: 'All the Bells and Coffee Stickers', variants: [
    { id: 601, name: '3x4 in', retailPrice: 2.5 }, { id: 602, name: '4x6 in', retailPrice: 3.5 } ] },
  { syncProductId: 700, name: 'Resilience Bucket Hat', variants: [
    { id: 701, name: 'Black / S/M', retailPrice: 29.99 }, { id: 702, name: 'Black / M/L', retailPrice: 29.99 } ] },
  { syncProductId: 800, name: 'I Survived T-Shirt', variants: [
    { id: 801, name: 'Black / M', retailPrice: 27.5 } ] },
];

function fakeDb(products) {
  const store = new Map(products.map((p) => [p.sku, { ...p }]));
  return {
    store,
    collection: () => ({
      find: () => ({ sort: () => ({ toArray: async () => [...store.values()] }) }),
      findOne: async (q) => store.get(q.sku) || null,
      updateOne: async (q, u) => { Object.assign(store.get(q.sku), u.$set); return { matchedCount: 1 }; },
    }),
  };
}

(async () => {
  await check('hoodie maps to $49.50 product, duplicate $40 excluded', () => {
    const m = matchProduct({ sku: 'hoodie-resilience-m', name: 'Resilience Hoodie — M', price: 49.5 }, catalog);
    assert.strictEqual(m.status, 'matched'); assert.strictEqual(m.variantId, 102);
  });
  await check('color not in market name + two colors same size = ambiguous, never guessed', () => {
    const m = matchProduct({ sku: 'coping-tee-m', name: 'Coping Tee — M', price: 32.5 }, catalog);
    assert.strictEqual(m.status, 'ambiguous'); assert.strictEqual(m.candidates.length, 2);
  });
  await check('single color for size = matched', () => {
    const m = matchProduct({ sku: 'coping-tee-l', name: 'Coping Tee — L', price: 32.5 }, catalog);
    assert.strictEqual(m.status, 'matched'); assert.strictEqual(m.variantId, 303);
  });
  await check('color label matches', () => {
    const m = matchProduct({ sku: 'apron-black', name: 'Splash Radius Twill Bib Apron — Deep Black', price: 37 }, catalog);
    assert.strictEqual(m.variantId, 401);
  });
  await check('oz label matches', () => {
    assert.strictEqual(matchProduct({ sku: 'mug-11', name: 'Resilience Mug — 11 oz', price: 13.11 }, catalog).variantId, 501);
  });
  await check('dimension label matches', () => {
    assert.strictEqual(matchProduct({ sku: 'st-3x4', name: 'All the Bells and Coffee Stickers — 3x4 in', price: 2.5 }, catalog).variantId, 601);
  });
  await check('S/M slash size matches', () => {
    assert.strictEqual(matchProduct({ sku: 'hat-sm', name: 'Resilience Bucket Hat — S/M', price: 29.99 }, catalog).variantId, 701);
  });
  await check('no label, one variant = matched', () => {
    assert.strictEqual(matchProduct({ sku: 'i-survived', name: 'I Survived T-Shirt', price: 27.5 }, catalog).variantId, 801);
  });
  await check('unknown product = unmapped', () => {
    assert.strictEqual(matchProduct({ sku: 'x', name: 'Nonexistent Thing — M', price: 9 }, catalog).status, 'unmapped');
  });
  await check('resolve auto-matches and caches in Mongo', async () => {
    const db = fakeDb([{ sku: 'hoodie-resilience-m', name: 'Resilience Hoodie — M', price: 49.5 }]);
    const r = await resolveVariantId({ db, product: db.store.get('hoodie-resilience-m'), apiKey: 'k', catalog });
    assert.strictEqual(r.variantId, 102); assert.strictEqual(r.source, 'auto');
    assert.strictEqual(db.store.get('hoodie-resilience-m').printfulSyncVariantId, 102);
  });
  await check('cached mapping is instant (no catalog needed)', async () => {
    const r = await resolveVariantId({ db: null, product: { sku: 'a', printfulSyncVariantId: 999 }, apiKey: '' });
    assert.strictEqual(r.variantId, 999); assert.strictEqual(r.source, 'cached');
  });
  await check('sync-all report counts + persists, ambiguous listed', async () => {
    _resetCatalogCache();
    const db = fakeDb([
      { sku: 'hoodie-resilience-m', name: 'Resilience Hoodie — M', price: 49.5 },
      { sku: 'coping-tee-m', name: 'Coping Tee — M', price: 32.5 },
      { sku: 'nope', name: 'Nonexistent Thing — M', price: 9 },
    ]);
    const fetchImpl = async (url) => ({
      ok: true,
      json: async () => url.includes('?limit')
        ? { result: catalog.map((p) => ({ id: p.syncProductId, name: p.name })) }
        : { result: (() => { const p = catalog.find((c) => url.endsWith(`/${c.syncProductId}`));
            return { sync_product: { id: p.syncProductId, name: p.name },
              sync_variants: p.variants.map((v) => ({ id: v.id, name: v.name, retail_price: String(v.retailPrice) })) }; })() },
    });
    const report = await syncPrintfulMapping({ db, apiKey: 'k', fetchImpl });
    assert.strictEqual(report.total, 3); assert.strictEqual(report.mapped, 1);
    assert.strictEqual(report.ambiguous.length, 1); assert.strictEqual(report.unmapped.length, 1);
    assert.strictEqual(db.store.get('hoodie-resilience-m').printfulSyncVariantId, 102);
  });
  await check('order-time: unmapped sku auto-matches then orders (stubbed Printful)', async () => {
    _resetCatalogCache();
    const db = fakeDb([{ sku: 'hoodie-resilience-m', name: 'Resilience Hoodie — M', price: 49.5 }]);
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      calls.push(url);
      if (url.includes('/sync/products?')) return { ok: true, json: async () => ({ result: catalog.map((p) => ({ id: p.syncProductId, name: p.name })) }) };
      if (url.includes('/sync/products/')) { const p = catalog.find((c) => url.endsWith(`/${c.syncProductId}`));
        return { ok: true, json: async () => ({ result: { sync_product: { id: p.syncProductId, name: p.name }, sync_variants: p.variants.map((v) => ({ id: v.id, name: v.name, retail_price: String(v.retailPrice) })) } }) }; }
      if (url.endsWith('/orders')) { assert.strictEqual(JSON.parse(opts.body).items[0].sync_variant_id, 102);
        return { ok: true, status: 200, json: async () => ({ result: { id: 4242 } }) }; }
      if (url.endsWith('/confirm')) return { ok: true, json: async () => ({}) };
      return { ok: true, json: async () => ({ result: { status: 'pending' } }) };
    };
    const r = await createPrintfulOrder({ orderId: 'o1', db, fetchImpl, env: { PRINTFUL_API_KEY: 'k' },
      items: [{ sku: 'hoodie-resilience-m', quantity: 1 }],
      recipient: { name: 'A', street: '1', city: 'El Paso', state: 'TX', zip: '79927', email: 'a@b.c' } });
    assert.strictEqual(r.status, 'created'); assert.strictEqual(r.printfulOrderId, '4242');
  });
  await check('order-time: ambiguous sku does NOT order', async () => {
    const db = fakeDb([{ sku: 'coping-tee-m', name: 'Coping Tee — M', price: 32.5 }]);
    const r = await createPrintfulOrder({ orderId: 'o2', db, env: { PRINTFUL_API_KEY: 'k' },
      fetchImpl: async () => { throw new Error('should use cache'); },
      items: [{ sku: 'coping-tee-m', name: 'Coping Tee — M', price: 32.5, quantity: 1 }],
      recipient: { name: 'A', street: '1', city: 'El Paso', state: 'TX', zip: '79927', email: 'a@b.c' } });
    // catalog cache from previous test serves the match attempt
    assert.strictEqual(r.status, 'ambiguous:coping-tee-m'); assert.strictEqual(r.attempted, false);
  });
  await check('product-name prefix in variant + square dimension (Die-cut 4 in = 4x4)', () => {
    const cat = [{ syncProductId: 491415755, name: 'Die-cut stickers', variants: [
      { id: 901, name: 'Die-cut stickers / 4\u2033\u00d74\u2033', retailPrice: 6.5 },
      { id: 902, name: 'Die-cut stickers / 5\u2033\u00d75\u2033', retailPrice: 7 } ] }];
    assert.strictEqual(matchProduct({ sku: 'd4', name: 'Die-cut stickers \u2014 4 in', price: 6.5 }, cat).variantId, 901);
  });
  await check('iPhone model exact beats Plus/Pro supersets', () => {
    const cat = [{ syncProductId: 511814344, name: 'Tough Case for iPhone\u00ae', variants: [
      { id: 911, name: 'Tough Case for iPhone\u00ae / iPhone 14', retailPrice: 25 },
      { id: 912, name: 'Tough Case for iPhone\u00ae / iPhone 14 Plus', retailPrice: 25 },
      { id: 913, name: 'Tough Case for iPhone\u00ae / iPhone 14 Pro Max', retailPrice: 25 } ] }];
    assert.strictEqual(matchProduct({ sku: 'c14', name: 'Tough Case for iPhone\u00ae \u2014 iPhone 14', price: 25 }, cat).variantId, 911);
    assert.strictEqual(matchProduct({ sku: 'c14pm', name: 'Tough Case for iPhone\u00ae \u2014 iPhone 14 Pro Max', price: 25 }, cat).variantId, 913);
  });
  await check('apron Brown exact beats Duck Brown (doubled prefix)', () => {
    const cat = [{ syncProductId: 400, name: 'Splash Radius Twill Bib Apron', variants: [
      { id: 921, name: 'Splash Radius Twill Bib Apron / Splash Radius Twill Bib Apron / Brown', retailPrice: 37 },
      { id: 922, name: 'Splash Radius Twill Bib Apron / Splash Radius Twill Bib Apron / Duck Brown', retailPrice: 37 } ] }];
    assert.strictEqual(matchProduct({ sku: 'ab', name: 'Splash Radius Twill Bib Apron \u2014 Brown', price: 37 }, cat).variantId, 921);
  });
  await check('inch-mark dimension variant (Bells 3x4)', () => {
    const cat = [{ syncProductId: 494858887, name: 'All the Bells and Coffee Stickers', variants: [
      { id: 931, name: 'All the Bells and Coffee Stickers / 3\u2033\u00d74\u2033', retailPrice: 2.5 } ] }];
    assert.strictEqual(matchProduct({ sku: 'b', name: 'All the Bells and Coffee Stickers \u2014 3x4 in', price: 2.5 }, cat).variantId, 931);
  });
  console.log(`\n${passed} checks passed`);
})().catch((err) => { console.error(err); process.exit(1); });
