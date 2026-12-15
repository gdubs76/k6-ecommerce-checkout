# k6 e-commerce checkout journey

A complete k6 performance test of an online store's shopper journey, from the home page through login, browsing, cart, checkout and logout. It ships with a small mock store so you can run it right away, then point it at a real staging site.

Built by Horizon. Your next launch will be load-tested. By us, or by your customers.

## The journey

Each virtual shopper runs these steps, with realistic think time between them:

| Group | What happens | Endpoints |
|---|---|---|
| 01 Home page | Load home page, then featured products, categories and promotions in parallel (like a browser) | `GET /`, `GET /api/products/featured`, `GET /api/categories`, `GET /api/promotions` |
| 02 Login | Load the login page, extract the CSRF token from the HTML, log in, keep the bearer token | `GET /login`, `POST /api/auth/login` |
| 03 Browse and search | Browse a category page; 60% of shoppers also search | `GET /api/products?category=&page=`, `GET /api/search?q=` |
| 04 Add to cart | Create a cart, open 1 to 3 product pages, pick an in-stock variant, add it | `POST /api/cart`, `GET /api/products/{id}`, `POST /api/cart/{id}/items` |
| 05 Review cart | View the cart; 30% apply a coupon; 25% abandon here (modeled, counted) | `GET /api/cart/{id}`, `POST /api/cart/{id}/coupon` |
| 06 Checkout | Shipping address, shipping method, payment intent, confirm order (with an Idempotency-Key), view the order | `POST /api/checkout/{id}/address`, `.../shipping-method`, `.../payment-intent`, `.../confirm`, `GET /api/orders/{id}` |
| 07 Logout | End the session | `POST /api/auth/logout` |

Real-world details the script handles:

- Correlation: the CSRF token, access token, cart ID, product and variant IDs, shipping option and payment intent ID are all taken from earlier responses.
- Expected failures are not errors: an out-of-stock 409 and a card decline 402 are treated as valid business outcomes. They are tracked as their own metrics, not as HTTP failures.
- URL grouping: every request has a stable `name` tag, such as `GET /api/products/{id}`. Thresholds and dashboards then group by endpoint instead of by thousands of unique URLs.
- Unique test users: each virtual user gets its own account from `data/users.csv`, so sessions and carts don't collide.
- Open workload model: load, stress, spike and soak start new shoppers on a schedule, whether or not the site keeps up, the way real traffic does.

## Folder structure

```
k6-ecommerce-checkout/
  tests/checkout-journey.js   main script: options, thresholds, journey, report
  lib/api.js                  one function per store endpoint, with checks
  lib/config.js               base URL, profile, behavior rates (all env vars)
  lib/data.js                 test users, search terms, coupons, addresses
  lib/metrics.js              business metrics (orders, revenue, abandonment)
  lib/profiles.js             smoke, load, stress, spike, soak workloads
  data/users.csv              100 test accounts
  mock-server/server.js       dependency-free mock store (Node 18+)
  reports/                    JSON and Markdown summaries land here
  .github/workflows/k6-smoke.yml   CI smoke test on every pull request
```

## Quick start

Requirements: [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) v0.50 or later, and Node 18+ for the mock store.

```bash
# Terminal 1: start the mock store on http://localhost:3333
node mock-server/server.js

# Terminal 2: smoke test (1 user, 3 full journeys, every step exercised)
k6 run tests/checkout-journey.js
```

Mock store options: `PORT` (3333), `LATENCY_MS` (40), `DECLINE_RATE` (0.01), `OOS_RATE` (0.02). Test password for every user is `Passw0rd!`. Coupons: `SAVE10`, `WELCOME15`. The card token `tok_decline` always declines.

## Test profiles

Pick one with `-e PROFILE=...`. Stage lengths are shown at `DURATION_SCALE=1`.

| Profile | Shape | Question it answers |
|---|---|---|
| `smoke` | 1 user, 3 journeys | Does the script and environment work? Run before anything else. |
| `load` | Ramp to peak, hold 15 min, ramp to 2x, hold 15 min (about 43 min) | Do we meet our targets at expected and 2x peak? |
| `stress` | Steps of 1x, 2x, 3x, 4x peak, then recovery (about 40 min) | Where is the breaking point, and does it recover? |
| `spike` | Sudden 10x surge for 3 min, then back to normal | Can we survive a flash sale or a viral moment? |
| `soak` | Peak for hours | Are there memory leaks, connection pool exhaustion or growing queues? |

```bash
k6 run -e PROFILE=load   -e PEAK_RATE=5 tests/checkout-journey.js
k6 run -e PROFILE=stress -e PEAK_RATE=5 tests/checkout-journey.js
k6 run -e PROFILE=spike  -e PEAK_RATE=5 tests/checkout-journey.js
k6 run -e PROFILE=soak   -e PEAK_RATE=3 tests/checkout-journey.js

# Quick rehearsal: shrink every stage to 5% of its length
k6 run -e PROFILE=load -e DURATION_SCALE=0.05 -e PEAK_RATE=5 tests/checkout-journey.js
```

`PEAK_RATE` is shopper sessions started per second at 1x peak. To size it from analytics: peak-hour sessions divided by 3,600. For example, 18,000 sessions in the busiest hour is `PEAK_RATE=5`.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `BASE_URL` | `http://localhost:3333` | Site under test |
| `PROFILE` | `smoke` | `smoke`, `load`, `stress`, `spike`, `soak` |
| `PEAK_RATE` | `2` | Sessions per second at 1x peak |
| `DURATION_SCALE` | `1` | Multiplies every stage duration |
| `SEARCH_RATE` | `0.6` | Share of shoppers who search |
| `COUPON_RATE` | `0.3` (smoke: `1`) | Share of carts that apply a coupon |
| `CART_ABANDON_RATE` | `0.25` (smoke: `0`) | Share of carts abandoned before checkout |
| `MAX_ITEMS` | `3` | Most products added per cart |
| `EXPRESS_RATE` | `0.2` | Share choosing express shipping |
| `THINK_MIN` / `THINK_MAX` | `1` / `4` | Think time range in seconds between steps |
| `CARD_TOKEN` | `tok_visa_test` | Payment test token |

Match the behavior rates to the client's real funnel from their analytics (search usage, coupon usage, cart abandonment). That turns the test from a generic load test into a model of their actual traffic.

## Pass/fail thresholds

The run fails (non-zero exit code, so CI fails too) if any of these are missed:

| Metric | Threshold |
|---|---|
| Unexpected HTTP errors | under 1% |
| All requests | p95 under 800 ms, p99 under 2 s |
| Product page | p95 under 400 ms |
| Search | p95 under 700 ms |
| Login | p95 under 800 ms |
| Add to cart | p95 under 500 ms |
| Payment intent | p95 under 1.2 s |
| Confirm order | p95 under 1.5 s |
| All checks | over 99% pass |
| Checkout success | over 97% of checkout attempts become orders |
| Checkout journey (address to order, server time) | p95 under 4 s |
| Stress safety stop | aborts early if errors pass 25% for over 1 minute |

Agree on these numbers with the client before testing, and write them into the Statement of Work as the acceptance criteria.

## Custom business metrics

| Metric | Type | Meaning |
|---|---|---|
| `orders_placed` | Counter | Orders confirmed |
| `order_revenue_usd` | Counter | Total test order value |
| `checkout_success` | Rate | Checkout attempts that became orders |
| `carts_abandoned` | Counter | Modeled abandonment |
| `add_to_cart_out_of_stock` | Counter | 409 stock conflicts |
| `payment_declined` | Counter | 402 card declines |
| `journey_login_ms`, `journey_checkout_ms`, `journey_total_ms` | Trend | Server time per journey stage, think time excluded |

After each run, `reports/summary-<profile>.json` (full data) and `reports/summary-<profile>.md` (a client-ready table) are written.

## Pointing it at a real store

1. Get written authorization first. Test only environments named in a signed Rules of Engagement document. Agree on the test window, maximum load, an emergency stop contact, and which third parties are in scope (payment gateway, CDN, WAF, email).
2. Use staging, or production with care. Use the payment provider's test mode and test cards only. Never use real cards. Tell the client's WAF or bot protection team, or allowlist the load generator IPs. The script sends the user agent `k6-loadtest/horizon` so test traffic is easy to filter in logs.
3. Map the endpoints. Record the real flow in browser DevTools (or export a HAR file) and update the paths and request bodies in `lib/api.js`. Each endpoint is one small function, so changes stay in one place.
4. Fix the correlation. Find where the real site returns its CSRF token, session cookie or JWT, cart ID and checkout token, and update the extraction code. k6 keeps cookies per user automatically.
5. Seed the test data. Create test accounts (replace `data/users.csv`), make sure products have deep stock, and agree on how test orders will be cleaned up, for example a `loadtest+` email prefix the client can filter and void.
6. Calibrate. Set `PEAK_RATE` and the behavior rates from analytics. Run `smoke`, then `load` at low scale, then the full plan.

Platform notes:
- Shopify: checkout runs on Shopify's infrastructure, and load testing it needs Shopify's approval. Focus on the storefront, the Storefront API and custom apps.
- Magento / Adobe Commerce: test both the REST checkout (`/rest/V1/carts/mine/...`) and full-page cache misses on category pages.
- WooCommerce: watch `admin-ajax.php` and `?wc-ajax=` calls. Cart fragments are a common bottleneck.
- Headless (commercetools, BigCommerce, custom): the API shape here maps closely. Mainly the paths and the auth method change.

## Results dashboards (optional)

```bash
# Grafana Cloud k6 (stream results while running locally)
k6 cloud login --token <your-token>
k6 run --out cloud tests/checkout-journey.js

# InfluxDB + Grafana (self-hosted)
k6 run --out influxdb=http://localhost:8086/k6 tests/checkout-journey.js

# Built-in live web dashboard, plus an HTML report when the run ends
K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_EXPORT=reports/dashboard.html k6 run tests/checkout-journey.js
```

## Sample results (mock store)

Load profile at 5% duration, `PEAK_RATE=5`, about 2 minutes:

| Metric | Value |
|---|---|
| Orders placed | 650 |
| Checkout success rate | 99.09% |
| Carts abandoned (modeled) | 213 |
| HTTP error rate | 0.00% |
| Requests per second | 126.6 |
| p95 all requests | 212 ms |
| p95 checkout (address to order) | 1,357 ms |
| Result | Passed all thresholds |

Spike profile at 10% duration, `PEAK_RATE=3` (surge to 30 new shoppers per second):

| Metric | Value |
|---|---|
| Orders placed | 555 |
| Checkout success rate | 98.93% |
| HTTP error rate | 0.00% |
| Requests per second | 190.6 |
| p95 all requests | 218 ms |
| p95 checkout (address to order) | 957 ms |
| Result | Passed all thresholds |

These numbers come from a local mock and say nothing about a real store. They only prove the script, thresholds and reporting work from end to end.
