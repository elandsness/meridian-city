import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import {
  storeConfig, loadCart, saveCart, addItem, removeItem, cartTotals, checkout,
} from '../api/store.js'
import { useAuth } from '../context/AuthContext.jsx'
import { useConfig } from '../config/ConfigContext'
import Card from '../ui/Card.jsx'
import Button from '../ui/Button.jsx'
import { formatCents } from '../lib/format.js'
import { startAction, addActionProperties, endAction, reportError } from '../lib/rum.js'
import ProductImage from '../components/ProductImage.jsx'

export default function Store() {
  const { user } = useAuth()
  const ownerId = user?.id
  const cfg = useConfig()
  const store = storeConfig(cfg)
  const orderStates = cfg?.entities?.[store.entity]?.states || {}
  const qc = useQueryClient()
  const navigate = useNavigate()

  const [items, setItemsState] = useState(() => loadCart(ownerId))
  const [declined, setDeclined] = useState(null)
  const setItems = (next) => setItemsState(saveCart(ownerId, next))

  const add = (product) => {
    const h = startAction('store.add_to_cart')
    addActionProperties(h, { 'product.id': product.id })
    setItems(addItem(items, product))
    endAction(h)
  }

  const checkoutMut = useMutation({
    mutationFn: () => {
      const h = startAction('store.checkout')
      return checkout({ entity: store.entity, ownerField: store.ownerField, ownerId, items })
        .then((order) => {
          addActionProperties(h, { 'order.id': order?.id, 'order.state': order?.state })
          return order
        })
        .finally(() => endAction(h))
    },
    onError: reportError,
    onSuccess: (order) => {
      qc.invalidateQueries({ queryKey: ['orders', store.entity, ownerId] })
      // An exception transition (e.g. payment declined) lands on an isError
      // state: keep the cart so the user can retry, and say so.
      const stateDef = orderStates[order?.state]
      if (stateDef?.isError) {
        setDeclined(stateDef.label || order.state)
        return
      }
      setItems([])
      navigate('/store/orders')
    },
  })

  const { total_cents } = cartTotals(items)

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{store.title}</h1>
        {store.tagline && <p className="text-slate-500 text-sm mt-1">{store.tagline}</p>}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Products */}
        <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-4">
          {store.products.length === 0 && (
            <p className="text-slate-500">No products are configured for this store.</p>
          )}
          {store.products.map((p) => (
            <Card key={p.id} bodyClassName="!p-4">
              <div className="h-20 rounded-lg bg-slate-50 flex items-center justify-center mb-3">
                <ProductImage imageKey={p.image_key} />
              </div>
              <div className="font-medium text-slate-900">{p.name}</div>
              {p.description && <div className="text-xs text-slate-500 mt-0.5">{p.description}</div>}
              <div className="text-sm text-slate-500 mb-3 mt-1">{formatCents(p.price_cents)}</div>
              <Button variant="outline" size="sm" className="w-full" onClick={() => add(p)}>
                Add to cart
              </Button>
            </Card>
          ))}
        </div>

        {/* Cart */}
        <Card title="Your cart" className="h-fit">
          {items.length === 0 ? (
            <p className="text-sm text-slate-500 py-4 text-center">Your cart is empty.</p>
          ) : (
            <>
              <div className="-mt-1">
                {items.map((it) => (
                  <div key={it.product_id} className="flex items-center gap-3 py-2.5 border-b border-slate-100 last:border-0">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm text-slate-900 truncate">{it.product_name}</div>
                      <div className="text-xs text-slate-500">Qty {it.quantity}</div>
                    </div>
                    <span className="text-sm text-slate-700">{formatCents(it.unit_price_cents * it.quantity)}</span>
                    <button
                      onClick={() => setItems(removeItem(items, it.product_id))}
                      className="text-slate-400 hover:text-red-600 text-sm"
                      aria-label={`Remove ${it.product_name}`}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between pt-3 pb-3">
                <span className="text-sm text-slate-500">Subtotal</span>
                <span className="text-xl font-semibold">{formatCents(total_cents)}</span>
              </div>
              {declined && (
                <p className="text-sm text-red-600 text-center pb-3">{declined}. Please try again.</p>
              )}
              <Button
                variant="accent"
                className="w-full"
                onClick={() => { setDeclined(null); checkoutMut.mutate() }}
                disabled={checkoutMut.isPending || !ownerId}
              >
                {checkoutMut.isPending ? 'Placing order…' : 'Buy now'}
              </Button>
              <p className="text-xs text-slate-400 text-center mt-2">One click — no card, no address.</p>
            </>
          )}
        </Card>
      </div>
    </div>
  )
}
