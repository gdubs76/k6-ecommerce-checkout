// E-commerce shopper journey: home -> login -> browse/search -> product -> cart -> checkout -> order -> logout
//
//   Smoke:  k6 run tests/checkout-journey.js
//   Load:   k6 run -e PROFILE=load -e BASE_URL=https://staging.example.com tests/checkout-journey.js
//   Stress: k6 run -e PROFILE=stress -e PEAK_RATE=5 tests/checkout-journey.js
//
// Only run against systems you are authorized to test (see Rules of Engagement).
import { group, sleep } from 'k6';
import http from 'k6/http';
import exec from 'k6/execution';
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.1.0/index.js';

import { BASE_URL, PROFILE, BEHAVIOR, TEST_CARD_TOKEN } from '../lib/config.js';
import { PROFILES } from '../lib/profiles.js';
import { userForVU, addressFor, SEARCH_TERMS, COUPONS, pick, chance, between } from '../lib/data.js';
import * as api from '../lib/api.js';
import * as m from '../lib/metrics.js';

if (!PROFILES[PROFILE]) throw new Error(`Unknown PROFILE "${PROFILE}". Use one of: ${Object.keys(PROFILES).join(', ')}`);

export const options = {
  scenarios: PROFILES[PROFILE],
  // SLOs as pass/fail gates. A breached threshold makes k6 exit non-zero (CI fails the build).
  thresholds: {
    http_req_failed: ['rate<0.01'],                         // under 1% unexpected errors
    http_req_duration: ['p(95)<800', 'p(99)<2000'],         // all requests
    'http_req_duration{name:GET /api/products/{id}}': ['p(95)<400'],
    'http_req_duration{name:GET /api/search}': ['p(95)<700'],
    'http_req_duration{name:POST /api/auth/login}': ['p(95)<800'],
    'http_req_duration{name:POST /api/cart/{id}/items}': ['p(95)<500'],
    'http_req_duration{name:POST /api/checkout/{id}/payment-intent}': ['p(95)<1200'],
    'http_req_duration{name:POST /api/checkout/{id}/confirm}': ['p(95)<1500'],
    checks: ['rate>0.99'],
    checkout_success: ['rate>0.97'],                        // allows ~1% declines + stock conflicts
    journey_checkout_ms: ['p(95)<4000'],                    // address -> order confirmed, server time
    // Abort a stress or spike run early if the system is clearly down (saves the client's environment).
    'http_req_failed{scenario:stress}': [{ threshold: 'rate<0.25', abortOnFail: true, delayAbortEval: '1m' }],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  userAgent: 'k6-loadtest/horizon (+contact: perf-team)', // identifies test traffic in logs and WAF rules
  discardResponseBodies: false,
  tags: { test: 'ecommerce-checkout', profile: PROFILE },
};

const think = () => sleep(between(BEHAVIOR.thinkTimeMin, BEHAVIOR.thinkTimeMax));

// Runs once before the test: stop early if the target is not reachable.
export function setup() {
  const res = http.get(`${BASE_URL}/health`, { tags: { name: 'setup health' } });
  if (res.status !== 200) throw new Error(`Target ${BASE_URL} is not healthy (status ${res.status}). Aborting.`);
  return { startedAt: new Date().toISOString() };
}

export function shopperJourney() {
  api.resetIterationTimer();
  const user = userForVU();
  let session;
  let cartId;
  let productsSeen = [];

  group('01 Home page', () => {
    const categories = api.loadHomePage();
    productsSeen = api.browseCategory(pick(categories.length ? categories : ['shoes']));
  });
  think();

  group('02 Login', () => {
    session = api.login(user);
    m.loginDuration.add(session.loginMs);
  });
  think();

  group('03 Browse and search', () => {
    if (chance(BEHAVIOR.searchRate)) {
      const hits = api.search(pick(SEARCH_TERMS));
      if (hits.length) productsSeen = hits;
    } else {
      const page = api.browseCategory(pick(['shoes', 'jackets', 'bags', 'accessories', 'outdoor']), 1 + Math.floor(Math.random() * 2));
      if (page.length) productsSeen = page;
    }
  });
  think();

  group('04 Add to cart', () => {
    cartId = api.createCart(session);
    const itemsWanted = 1 + Math.floor(Math.random() * BEHAVIOR.maxItems);
    let added = 0;
    for (let i = 0; i < itemsWanted + 2 && added < itemsWanted && productsSeen.length; i++) {
      const product = api.viewProduct(pick(productsSeen).id);
      if (!product) continue;
      const variant = pick(product.variants.filter((v) => v.stock > 0)) || product.variants[0];
      if (api.addToCart(session, cartId, variant.sku, 1 + Math.floor(Math.random() * 2))) added++;
      else m.outOfStock.add(1);
      think();
    }
    if (added === 0) cartId = null; // nothing in stock: realistic dead end, not a script error
  });

  if (!cartId) { api.logout(session); return; }

  const cart = group('05 Review cart', () => {
    const c = api.viewCart(session, cartId);
    if (chance(BEHAVIOR.couponRate)) api.applyCoupon(session, cartId, pick(COUPONS));
    return c;
  });
  think();

  // Workload model: some shoppers leave with a full cart.
  if (chance(BEHAVIOR.cartAbandonRate)) {
    m.cartAbandoned.add(1);
    api.logout(session);
    m.journeyDuration.add(api.iterationTimer());
    return;
  }

  group('06 Checkout', () => {
    const before = api.iterationTimer();
    const options = api.submitAddress(session, cartId, addressFor(user));
    think();
    const method = chance(BEHAVIOR.expressShippingRate) ? 'exp' : 'std';
    api.chooseShipping(session, cartId, (options.find((o) => o.id === method) || options[0] || { id: 'std' }).id);
    think();

    const intent = api.createPaymentIntent(session, cartId);
    if (!intent || !intent.paymentIntentId) { m.checkoutSuccess.add(false); return; }

    const key = `k6-${exec.vu.idInTest}-${exec.scenario.iterationInTest}-${cartId}`;
    const result = api.confirmOrder(session, cartId, intent.paymentIntentId, TEST_CARD_TOKEN, key);
    m.checkoutDuration.add(api.iterationTimer() - before);

    if (result.status === 201) {
      m.checkoutSuccess.add(true);
      m.ordersPlaced.add(1);
      m.revenue.add(result.order.total);
      api.getOrder(session, result.order.orderId);
    } else {
      m.checkoutSuccess.add(false);
      if (result.status === 402) m.paymentDeclined.add(1);
    }
  });
  think();

  group('07 Logout', () => api.logout(session));
  m.journeyDuration.add(api.iterationTimer());
}

// End-of-test outputs: console summary, machine-readable JSON, and a short Markdown report.
const money = (n) => n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function handleSummary(data) {
  const v = (name, stat) => (data.metrics[name] && data.metrics[name].values[stat]) ?? 0;
  const failed = Object.entries(data.metrics)
    .filter(([, mm]) => mm.thresholds && Object.values(mm.thresholds).some((t) => !t.ok))
    .map(([k]) => k);
  const md = [
    `# k6 checkout test: ${PROFILE}`,
    '',
    `Target: ${BASE_URL}`,
    `Result: ${failed.length ? 'FAILED thresholds: ' + failed.join(', ') : 'PASSED all thresholds'}`,
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Orders placed | ${v('orders_placed', 'count')} |`,
    `| Revenue (test) | $${money(v('order_revenue_usd', 'count'))} |`,
    `| Checkout success rate | ${(v('checkout_success', 'rate') * 100).toFixed(2)}% |`,
    `| Carts abandoned (modeled) | ${v('carts_abandoned', 'count')} |`,
    `| HTTP error rate | ${(v('http_req_failed', 'rate') * 100).toFixed(2)}% |`,
    `| Requests per second | ${v('http_reqs', 'rate').toFixed(1)} |`,
    `| p95 all requests | ${v('http_req_duration', 'p(95)').toFixed(0)} ms |`,
    `| p95 checkout (address to order) | ${v('journey_checkout_ms', 'p(95)').toFixed(0)} ms |`,
    `| p95 login | ${v('journey_login_ms', 'p(95)').toFixed(0)} ms |`,
    '',
  ].join('\n');
  return {
    stdout: textSummary(data, { indent: ' ', enableColors: true }),
    [`reports/summary-${PROFILE}.json`]: JSON.stringify(data, null, 2),
    [`reports/summary-${PROFILE}.md`]: md,
  };
}
