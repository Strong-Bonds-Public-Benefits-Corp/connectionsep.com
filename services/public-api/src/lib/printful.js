'use strict';

/* printful.js — create the Printful fulfillment order for a paid
 * site order (Tony, Dec 6, 2026).
 *
 * POST https://api.printful.com/store/orders with Bearer
 * PRINTFUL_API_KEY (token "Website orders", scoped to the
 * Coffee & Connections Square Storefront, created Dec 6, 2026,
 * expires Dec 5, 2028).
 *
 * Mapping: site SKU -> Printful sync variant id, from
 * PRINTFUL_VARIANT_MAP (a JSON object in Render env, e.g.
 * {"hat-distressed-out": 12345678, "hoodie-resilience-l": ...}).
 * A product with no mapping is NOT ordered — the whole attempt
 * is skipped and the caller records 'unmapped:<sku>' so the
 * seller email says to fulfill it manually. Nothing is ever
 * silently dropped, and a Printful failure never fails the site
 * order: the order stays paid and the admin list shows the
 * Printful outcome.
 *
 * The site order id goes in external_id so the Printful order
 * links back to the site order. Recipient comes from the order's
 * shippingAddress + buyer email.
 */
async function createPrintfulOrder({ orderId, items, recipient }) {
  const apiKey = (process.env.PRINTFUL_API_KEY || '').trim();
  if (!apiKey) {
    return { attempted: false, status: 'not_configured' };
  }
  let variantMap = {};
  try {
    variantMap = JSON.parse(process.env.PRINTFUL_VARIANT_MAP || '{}');
  } catch (_err) {
    return { attempted: false, status: 'bad_map' };
  }
  const printfulItems = [];
  for (const item of items) {
    const variantId = variantMap[item.sku];
    if (!variantId) {
      return { attempted: false, status: `unmapped:${item.sku}` };
    }
    printfulItems.push({ sync_variant_id: variantId, quantity: item.quantity });
  }
  try {
    const res = await fetch('https://api.printful.com/store/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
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
    if (!res.ok) {
      return { attempted: true, status: `failed:http_${res.status}` };
    }
    return {
      attempted: true,
      status: 'created',
      printfulOrderId: String((data && data.result && data.result.id) || ''),
    };
  } catch (_err) {
    return { attempted: true, status: 'failed:network_error' };
  }
}

module.exports = { createPrintfulOrder };
