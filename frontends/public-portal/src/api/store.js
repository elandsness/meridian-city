import client from './client.js'

/**
 * Store, driven entirely by industry config -- there is no store backend.
 *
 *   industry.store.products  the catalog (id, name, price_cents, image_key)
 *   industry.store.entity    the entity type an order is (default "cart"):
 *                            its states/transitions ARE the order lifecycle
 *
 * The cart lives in the browser (localStorage, per user) until checkout, which
 * creates one order entity with the line items + totals and fires its
 * "Checkout" user action -- so a payment-declined failure and every later
 * fulfillment step come from the entity config, not from this code.
 */

export const DEFAULT_ORDER_ENTITY = 'cart'
export const CHECKOUT_ACTION = 'Checkout'

export function storeConfig(cfg) {
  const s = cfg?.store || {}
  return {
    title: s.title || 'Store',
    tagline: s.tagline || '',
    entity: s.entity || DEFAULT_ORDER_ENTITY,
    ownerField: cfg?.entities?.[s.entity || DEFAULT_ORDER_ENTITY]?.generator?.ownerField,
    products: Array.isArray(s.products) ? s.products : [],
  }
}

// ---- cart (browser-local) -------------------------------------------------

const cartKey = (ownerId) => `store.cart.${ownerId || 'anon'}`

export function loadCart(ownerId) {
  try {
    const items = JSON.parse(localStorage.getItem(cartKey(ownerId)) || '[]')
    return Array.isArray(items) ? items : []
  } catch {
    return []
  }
}

export function saveCart(ownerId, items) {
  localStorage.setItem(cartKey(ownerId), JSON.stringify(items))
  return items
}

export function addItem(items, product) {
  const existing = items.find((it) => it.product_id === product.id)
  if (existing) {
    return items.map((it) => (it.product_id === product.id ? { ...it, quantity: it.quantity + 1 } : it))
  }
  return [
    ...items,
    { product_id: product.id, product_name: product.name, unit_price_cents: product.price_cents, quantity: 1 },
  ]
}

export function removeItem(items, productId) {
  return items.filter((it) => it.product_id !== productId)
}

export function cartTotals(items) {
  return items.reduce(
    (acc, it) => ({
      item_count: acc.item_count + it.quantity,
      total_cents: acc.total_cents + it.unit_price_cents * it.quantity,
    }),
    { item_count: 0, total_cents: 0 },
  )
}

// ---- orders (entity engine) -------------------------------------------------

/** Creates the order entity from the cart, then checks it out. Returns the order. */
export async function checkout({ entity, ownerField, ownerId, items }) {
  const body = { owner_id: ownerId, items, ...cartTotals(items) }
  if (ownerField) body[ownerField] = ownerId
  const created = await client.post(`/api/v1/entities/${entity}`, body).then((r) => r.data)
  return client
    .post(`/api/v1/entities/${entity}/${created.id}/actions/${CHECKOUT_ACTION}`)
    .then((r) => r.data)
}

export function getOrders({ entity, ownerId }) {
  return client
    .get(`/api/v1/entities/${entity}`, { params: { owner_id: ownerId } })
    .then((r) => (Array.isArray(r.data) ? r.data : r.data?.items ?? []))
}
