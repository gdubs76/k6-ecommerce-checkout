// Mock e-commerce API for practicing the k6 checkout flow.
// No dependencies: `node mock-server/server.js` (PORT defaults to 3333).
// Simulates latency, auth, CSRF, stock conflicts and payment declines so the
// k6 script exercises real correlation and error handling.
'use strict';
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = +process.env.PORT || 3333;
const LATENCY_MS = +process.env.LATENCY_MS || 40;      // base latency
const DECLINE_RATE = +process.env.DECLINE_RATE || 0.01; // payment declines
const OOS_RATE = +process.env.OOS_RATE || 0.02;         // add-to-cart stock conflicts

const id = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (base) => base * (0.5 + Math.random()) + (Math.random() < 0.02 ? base * 8 : 0);

// ---------- catalog ----------
const categories = ['shoes', 'jackets', 'bags', 'accessories', 'outdoor'];
const products = Array.from({ length: 120 }, (_, i) => {
  const cat = categories[i % categories.length];
  const price = Math.round((15 + ((i * 37) % 240)) * 100) / 100;
  return {
    id: 'p' + (1000 + i),
    name: `${cat[0].toUpperCase() + cat.slice(1)} item ${i + 1}`,
    category: cat,
    price,
    rating: Math.round((3 + ((i * 7) % 20) / 10) * 10) / 10,
    variants: ['S', 'M', 'L'].map((s) => ({ sku: `SKU-${1000 + i}-${s}`, size: s, stock: (i * 13 + s.charCodeAt(0)) % 9 === 0 ? 0 : 25 })),
  };
});
const bySku = new Map();
products.forEach((p) => p.variants.forEach((v) => bySku.set(v.sku, { product: p, variant: v })));

// ---------- state ----------
const csrfTokens = new Map(); // token -> expiry
const sessions = new Map();   // accessToken -> { email, exp }
const carts = new Map();
const orders = new Map();
const idempotency = new Map();
const COUPONS = { SAVE10: 0.1, WELCOME15: 0.15 };

// ---------- helpers ----------
function send(res, status, body, headers = {}) {
  const isStr = typeof body === 'string';
  res.writeHead(status, { 'Content-Type': isStr ? 'text/html; charset=utf-8' : 'application/json', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}
async function readJson(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  if (!data) return {};
  try { return JSON.parse(data); } catch { return null; }
}
function auth(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : null;
  const s = tok && sessions.get(tok);
  if (!s || s.exp < Date.now()) return null;
  return { token: tok, ...s };
}
function totals(cart) {
  const subtotal = cart.items.reduce((a, it) => a + it.price * it.qty, 0);
  const discount = cart.coupon ? subtotal * COUPONS[cart.coupon] : 0;
  const shipping = cart.shippingMethod ? cart.shippingMethod.price : 0;
  const tax = (subtotal - discount) * 0.07;
  const r = (n) => Math.round(n * 100) / 100;
  return { subtotal: r(subtotal), discount: r(discount), shipping: r(shipping), tax: r(tax), total: r(subtotal - discount + shipping + tax) };
}
function ownedCart(req, res, cartId, user) {
  const cart = carts.get(cartId);
  if (!cart || cart.owner !== user.email) { send(res, 404, { error: 'cart_not_found' }); return null; }
  if (cart.status !== 'open') { send(res, 409, { error: 'cart_closed' }); return null; }
  return cart;
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const m = req.method;
  let parts;
  try {
    await sleep(jitter(LATENCY_MS));

    if (m === 'GET' && path === '/health') return send(res, 200, { status: 'ok' });

    if (m === 'GET' && path === '/') {
      return send(res, 200, `<!doctype html><html><head><title>Demo Store</title></head><body><h1>Demo Store</h1><a href="/login">Sign in</a></body></html>`);
    }
    if (m === 'GET' && path === '/login') {
      const csrf = crypto.randomBytes(16).toString('hex');
      csrfTokens.set(csrf, Date.now() + 10 * 60 * 1000);
      return send(res, 200, `<!doctype html><html><body><form id="login" method="post" action="/api/auth/login"><input type="hidden" name="csrf_token" value="${csrf}"><input name="email"><input name="password" type="password"></form></body></html>`);
    }
    if (m === 'GET' && path === '/api/categories') return send(res, 200, { categories });
    if (m === 'GET' && path === '/api/products/featured') return send(res, 200, { products: products.slice(0, 8).map(({ variants, ...p }) => p) });
    if (m === 'GET' && path === '/api/promotions') return send(res, 200, { banners: [{ id: 'winter', coupon: 'SAVE10' }] });

    if (m === 'POST' && path === '/api/auth/login') {
      const body = await readJson(req);
      if (!body) return send(res, 400, { error: 'invalid_json' });
      const csrf = req.headers['x-csrf-token'];
      if (!csrf || !csrfTokens.has(csrf)) return send(res, 403, { error: 'csrf_invalid' });
      csrfTokens.delete(csrf);
      if (!/^[^@]+@[^@]+$/.test(body.email || '') || body.password !== 'Passw0rd!') return send(res, 401, { error: 'invalid_credentials' });
      await sleep(jitter(LATENCY_MS * 2)); // password hashing cost
      const accessToken = crypto.randomBytes(24).toString('hex');
      sessions.set(accessToken, { email: body.email, exp: Date.now() + 30 * 60 * 1000 });
      return send(res, 200, { accessToken, tokenType: 'Bearer', expiresIn: 1800, user: { email: body.email } });
    }
    if (m === 'POST' && path === '/api/auth/logout') {
      const u = auth(req); if (!u) return send(res, 401, { error: 'unauthorized' });
      sessions.delete(u.token); return send(res, 204, '');
    }

    if (m === 'GET' && path === '/api/products') {
      const cat = url.searchParams.get('category');
      const page = Math.max(1, +url.searchParams.get('page') || 1);
      const list = products.filter((p) => !cat || p.category === cat);
      const size = 12;
      return send(res, 200, { page, pageSize: size, total: list.length, products: list.slice((page - 1) * size, page * size).map(({ variants, ...p }) => p) });
    }
    if (m === 'GET' && path === '/api/search') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      await sleep(jitter(LATENCY_MS)); // search is slower
      const hits = products.filter((p) => p.name.toLowerCase().includes(q) || p.category.includes(q)).slice(0, 20);
      return send(res, 200, { q, count: hits.length, products: hits.map(({ variants, ...p }) => p) });
    }
    if (m === 'GET' && (parts = path.match(/^\/api\/products\/(p\d+)$/))) {
      const p = products.find((x) => x.id === parts[1]);
      return p ? send(res, 200, p) : send(res, 404, { error: 'product_not_found' });
    }

    // ----- authenticated below -----
    const user = auth(req);
    if (path.startsWith('/api/') && !user) return send(res, 401, { error: 'unauthorized' });

    if (m === 'POST' && path === '/api/cart') {
      const cart = { id: id('cart'), owner: user.email, items: [], coupon: null, status: 'open' };
      carts.set(cart.id, cart);
      return send(res, 201, { cartId: cart.id });
    }
    if ((parts = path.match(/^\/api\/cart\/(cart_[a-f0-9]+)$/)) && m === 'GET') {
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      return send(res, 200, { cartId: cart.id, items: cart.items, coupon: cart.coupon, totals: totals(cart) });
    }
    if ((parts = path.match(/^\/api\/cart\/(cart_[a-f0-9]+)\/items$/)) && m === 'POST') {
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      const body = await readJson(req);
      const hit = body && bySku.get(body.sku);
      if (!hit) return send(res, 400, { error: 'unknown_sku' });
      const qty = Math.max(1, Math.min(5, +body.quantity || 1));
      if (hit.variant.stock === 0 || Math.random() < OOS_RATE) return send(res, 409, { error: 'out_of_stock', sku: body.sku });
      const existing = cart.items.find((i) => i.sku === body.sku);
      if (existing) existing.qty += qty; else cart.items.push({ sku: body.sku, productId: hit.product.id, price: hit.product.price, qty });
      return send(res, 200, { cartId: cart.id, itemCount: cart.items.reduce((a, i) => a + i.qty, 0), totals: totals(cart) });
    }
    if ((parts = path.match(/^\/api\/cart\/(cart_[a-f0-9]+)\/coupon$/)) && m === 'POST') {
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      const body = await readJson(req);
      if (!body || !COUPONS[body.code]) return send(res, 422, { error: 'invalid_coupon' });
      cart.coupon = body.code;
      return send(res, 200, { coupon: cart.coupon, totals: totals(cart) });
    }
    if ((parts = path.match(/^\/api\/checkout\/(cart_[a-f0-9]+)\/address$/)) && m === 'POST') {
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      const body = await readJson(req);
      if (!body || !body.postalCode || !body.line1) return send(res, 422, { error: 'invalid_address' });
      if (!cart.items.length) return send(res, 409, { error: 'cart_empty' });
      cart.address = body;
      return send(res, 200, { shippingOptions: [{ id: 'std', label: 'Standard', price: 5.99, days: 5 }, { id: 'exp', label: 'Express', price: 14.99, days: 2 }] });
    }
    if ((parts = path.match(/^\/api\/checkout\/(cart_[a-f0-9]+)\/shipping-method$/)) && m === 'POST') {
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      const body = await readJson(req);
      const opts = { std: { id: 'std', price: 5.99 }, exp: { id: 'exp', price: 14.99 } };
      if (!body || !opts[body.id]) return send(res, 422, { error: 'invalid_shipping_method' });
      cart.shippingMethod = opts[body.id];
      return send(res, 200, { totals: totals(cart) });
    }
    if ((parts = path.match(/^\/api\/checkout\/(cart_[a-f0-9]+)\/payment-intent$/)) && m === 'POST') {
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      if (!cart.address || !cart.shippingMethod) return send(res, 409, { error: 'checkout_incomplete' });
      await sleep(jitter(LATENCY_MS * 3)); // payment gateway round trip
      cart.paymentIntent = id('pi');
      return send(res, 201, { paymentIntentId: cart.paymentIntent, clientSecret: cart.paymentIntent + '_secret', amount: totals(cart).total, currency: 'USD' });
    }
    if ((parts = path.match(/^\/api\/checkout\/(cart_[a-f0-9]+)\/confirm$/)) && m === 'POST') {
      const key = req.headers['idempotency-key'];
      if (!key) return send(res, 400, { error: 'idempotency_key_required' });
      if (idempotency.has(key)) return send(res, 200, idempotency.get(key));
      const cart = ownedCart(req, res, parts[1], user); if (!cart) return;
      const body = await readJson(req);
      if (!body || body.paymentIntentId !== cart.paymentIntent) return send(res, 409, { error: 'payment_intent_mismatch' });
      await sleep(jitter(LATENCY_MS * 5)); // order write + payment capture
      if (body.cardToken === 'tok_decline' || Math.random() < DECLINE_RATE) return send(res, 402, { error: 'card_declined' });
      const order = { orderId: id('ord'), status: 'confirmed', email: user.email, totals: totals(cart), items: cart.items, createdAt: new Date().toISOString() };
      orders.set(order.orderId, order);
      cart.status = 'ordered';
      const resp = { orderId: order.orderId, status: order.status, total: order.totals.total };
      idempotency.set(key, resp);
      return send(res, 201, resp);
    }
    if ((parts = path.match(/^\/api\/orders\/(ord_[a-f0-9]+)$/)) && m === 'GET') {
      const o = orders.get(parts[1]);
      if (!o || o.email !== user.email) return send(res, 404, { error: 'order_not_found' });
      return send(res, 200, o);
    }
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    send(res, 500, { error: 'internal', message: String(e) });
  }
});

server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log(`Mock store listening on http://localhost:${PORT}`));
