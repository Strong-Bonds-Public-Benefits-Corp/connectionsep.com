'use strict';

/* printful.js — create the Printful fulfillment order for a paid
 * site order (Tony, Dec 6, 2026).
 *
 * The store is a Square-integrated store (Printful store id
 * 19035663, type "square"), so the /store/* endpoints do NOT
 * apply — GET /store/products returns 400 for it (verified
 * Dec 6, 2026). The working surface is the classic v1 API:
 *   POST https://api.printful.com/orders
 *   POST https://api.printful.com/orders/{id}/confirm
 *   GET  https://api.printful.com/orders/{id}
 * with Bearer PRINTFUL_API_KEY (token "Website orders", created
 * Dec 6, 2026, expires Dec 5, 2028). Variant ids come from
 * GET /sync/products (also verified Dec 6, 2026).
 *
 * Mapping: site SKU -> Printful sync variant id, from
 * PRINTFUL_VARIANT_MAP (a JSON object in Render env). The
 * mapped set (Dec 6, 2026) is the $49.50 Resilience Hoodie
 * sync product 491447520 — NOT the duplicate $40.00 hoodie
 * product 491833815, which has the same blank/sizes at a
 * different price and is left unmapped on purpose.
 *
 * A product with no mapping is NOT ordered — the whole attempt
 * is skipped and the caller records 'unmapped:<sku>' so the
 * seller email says to fulfill it manually. Nothing is ever
 * silently dropped, and a Printful failure never fails the site
 * order: the order stays paid and the admin list shows the
 * Printful outcome.
 *
 * v1 creates orders as drafts, so after creating we confirm
 * the order and then read its live status back: 'created'
 * means Printful has it (pending fulfillment); 'created_draft'
 * means it was created but still needs confirming in Printful;
 * anything else is recorded verbatim.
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
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  try {
    const res = await fetch('https://api.printful.com/orders', {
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
    const printfulOrderId = data && data.result && data.result.id
      ? String(data.result.id)
      : '';
    if (!res.ok || !printfulOrderId) {
      return { attempted: true, status: `failed:http_${res.status}` };
    }
    // Confirm it (v1 creates drafts), then read the live status.
    await fetch(`https://api.printful.com/orders/${printfulOrderId}/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
    }).catch(() => null);
    const check = await fetch(`https://api.printful.com/orders/${printfulOrderId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json()).catch(() => null);
    const liveStatus = check && check.result && check.result.status;
    if (liveStatus === 'draft') {
      return { attempted: true, status: 'created_draft', printfulOrderId };
    }
    if (liveStatus && liveStatus !== 'pending') {
      return { attempted: true, status: `created_${liveStatus}`, printfulOrderId };
    }
    return { attempted: true, status: 'created', printfulOrderId };
  } catch (_err) {
    return { attempted: true, status: 'failed:network_error' };
  }
}

module.exports = { createPrintfulOrder };
