import http from 'k6/http';
import { check, fail } from 'k6';
import { parseHTML } from 'k6/html';
import { BASE_URL } from './config.js';

// Accumulates server time for the current iteration (think time excluded).
let iterationServerMs = 0;
export const resetIterationTimer = () => { iterationServerMs = 0; };
export const iterationTimer = () => iterationServerMs;

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
// Business outcomes that are not system failures, so they do not count toward http_req_failed.
const OK_OR_CONFLICT = http.expectedStatuses({ min: 200, max: 299 }, 409);
const OK_OR_DECLINED = http.expectedStatuses({ min: 200, max: 299 }, 402);

function authHeaders(session, extra = {}) {
  return { headers: { ...JSON_HEADERS, Authorization: `Bearer ${session.token}`, ...extra } };
}

// Every request gets a stable `name` tag so dynamic IDs do not explode metric cardinality.
function req(method, path, body, params = {}, name) {
  const res = http.request(method, `${BASE_URL}${path}`, body === null ? null : JSON.stringify(body), {
    ...params,
    tags: { name: name || `${method} ${path}`, ...(params.tags || {}) },
  });
  iterationServerMs += res.timings.duration;
  return res;
}

const safeJson = (res, selector) => {
  try { return selector === undefined ? res.json() : res.json(selector); } catch (_) { return undefined; }
};

// ---------- Storefront (anonymous) ----------
export function loadHomePage() {
  const page = req('GET', '/', null, {}, 'GET /');
  check(page, { 'home: status 200': (r) => r.status === 200 });

  // Browsers fire these in parallel; http.batch reproduces that concurrency.
  const responses = http.batch([
    ['GET', `${BASE_URL}/api/categories`, null, { tags: { name: 'GET /api/categories' } }],
    ['GET', `${BASE_URL}/api/products/featured`, null, { tags: { name: 'GET /api/products/featured' } }],
    ['GET', `${BASE_URL}/api/promotions`, null, { tags: { name: 'GET /api/promotions' } }],
  ]);
  responses.forEach((r) => { iterationServerMs += r.timings.duration; });
  check(responses, { 'home: all widgets 200': (rs) => rs.every((r) => r.status === 200) });
  return safeJson(responses[0], 'categories') || [];
}

// ---------- Authentication ----------
export function login(user) {
  // 1. Load the login page and extract the CSRF token (correlation from HTML).
  const page = req('GET', '/login', null, {}, 'GET /login');
  const csrf = parseHTML(page.body).find('input[name=csrf_token]').attr('value');
  check(page, { 'login page: 200': (r) => r.status === 200, 'login page: csrf token found': () => !!csrf });

  // 2. Submit credentials with the token.
  const res = req('POST', '/api/auth/login', { email: user.email, password: user.password },
    { headers: { ...JSON_HEADERS, 'X-CSRF-Token': csrf } }, 'POST /api/auth/login');
  const token = safeJson(res, 'accessToken');
  const ok = check(res, {
    'login: status 200': (r) => r.status === 200,
    'login: access token returned': () => typeof token === 'string' && token.length > 20,
  });
  if (!ok) fail(`login failed for ${user.email}: ${res.status} ${res.body}`); // ends this iteration only
  return { token, email: user.email, loginMs: page.timings.duration + res.timings.duration };
}

export function logout(session) {
  const res = req('POST', '/api/auth/logout', null, authHeaders(session), 'POST /api/auth/logout');
  check(res, { 'logout: 204': (r) => r.status === 204 });
}

// ---------- Browse ----------
export function browseCategory(category, page = 1) {
  const res = req('GET', `/api/products?category=${category}&page=${page}`, null, {}, 'GET /api/products?category');
  check(res, { 'category: 200': (r) => r.status === 200, 'category: has products': (r) => (safeJson(r, 'products') || []).length > 0 });
  return safeJson(res, 'products') || [];
}

export function search(term) {
  const res = req('GET', `/api/search?q=${encodeURIComponent(term)}`, null, {}, 'GET /api/search');
  check(res, { 'search: 200': (r) => r.status === 200 });
  return safeJson(res, 'products') || [];
}

export function viewProduct(productId) {
  const res = req('GET', `/api/products/${productId}`, null, {}, 'GET /api/products/{id}');
  check(res, { 'product: 200': (r) => r.status === 200, 'product: has variants': (r) => (safeJson(r, 'variants') || []).length > 0 });
  return safeJson(res);
}

// ---------- Cart ----------
export function createCart(session) {
  const res = req('POST', '/api/cart', {}, authHeaders(session), 'POST /api/cart');
  const cartId = safeJson(res, 'cartId');
  if (!check(res, { 'cart: created 201': (r) => r.status === 201, 'cart: id returned': () => !!cartId })) {
    fail(`cart create failed: ${res.status}`);
  }
  return cartId;
}

// Returns true if added, false on an expected out-of-stock conflict.
export function addToCart(session, cartId, sku, quantity) {
  const res = req('POST', `/api/cart/${cartId}/items`, { sku, quantity },
    { ...authHeaders(session), responseCallback: OK_OR_CONFLICT }, 'POST /api/cart/{id}/items');
  check(res, { 'add to cart: 200 or 409 out of stock': (r) => r.status === 200 || r.status === 409 });
  return res.status === 200;
}

export function viewCart(session, cartId) {
  const res = req('GET', `/api/cart/${cartId}`, null, authHeaders(session), 'GET /api/cart/{id}');
  check(res, { 'view cart: 200': (r) => r.status === 200, 'view cart: totals present': (r) => safeJson(r, 'totals.total') !== undefined });
  return safeJson(res);
}

export function applyCoupon(session, cartId, code) {
  const res = req('POST', `/api/cart/${cartId}/coupon`, { code }, authHeaders(session), 'POST /api/cart/{id}/coupon');
  check(res, { 'coupon: applied': (r) => r.status === 200 && safeJson(r, 'totals.discount') > 0 });
}

// ---------- Checkout ----------
export function submitAddress(session, cartId, address) {
  const res = req('POST', `/api/checkout/${cartId}/address`, address, authHeaders(session), 'POST /api/checkout/{id}/address');
  check(res, { 'address: 200': (r) => r.status === 200, 'address: shipping options returned': (r) => (safeJson(r, 'shippingOptions') || []).length > 0 });
  return safeJson(res, 'shippingOptions') || [];
}

export function chooseShipping(session, cartId, methodId) {
  const res = req('POST', `/api/checkout/${cartId}/shipping-method`, { id: methodId }, authHeaders(session), 'POST /api/checkout/{id}/shipping-method');
  check(res, { 'shipping: 200': (r) => r.status === 200 });
  return safeJson(res, 'totals');
}

export function createPaymentIntent(session, cartId) {
  const res = req('POST', `/api/checkout/${cartId}/payment-intent`, {}, authHeaders(session), 'POST /api/checkout/{id}/payment-intent');
  const intent = safeJson(res);
  check(res, { 'payment intent: 201': (r) => r.status === 201, 'payment intent: id returned': () => !!(intent && intent.paymentIntentId) });
  return intent;
}

// Idempotency-Key makes a retried confirm safe: the server returns the same order instead of charging twice.
export function confirmOrder(session, cartId, paymentIntentId, cardToken, idempotencyKey) {
  const res = req('POST', `/api/checkout/${cartId}/confirm`, { paymentIntentId, cardToken },
    { ...authHeaders(session, { 'Idempotency-Key': idempotencyKey }), responseCallback: OK_OR_DECLINED },
    'POST /api/checkout/{id}/confirm');
  check(res, { 'confirm: 201 created or 402 declined': (r) => r.status === 201 || r.status === 402 });
  return { status: res.status, order: res.status === 201 ? safeJson(res) : null };
}

export function getOrder(session, orderId) {
  const res = req('GET', `/api/orders/${orderId}`, null, authHeaders(session), 'GET /api/orders/{id}');
  check(res, { 'order: 200': (r) => r.status === 200, 'order: confirmed': (r) => safeJson(r, 'status') === 'confirmed' });
  return safeJson(res);
}
