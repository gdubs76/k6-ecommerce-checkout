// Central settings. Override any value with -e NAME=value on the k6 command line.
export const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3333').replace(/\/$/, '');
export const PROFILE = __ENV.PROFILE || 'smoke';

// Shopper behavior (the workload model). Tune these from production analytics.
// Smoke runs force every step (coupon applied, no abandonment) so the whole flow is verified.
const SMOKE = PROFILE === 'smoke';
export const BEHAVIOR = {
  searchRate: num('SEARCH_RATE', 0.6),          // share of sessions that use search
  couponRate: num('COUPON_RATE', SMOKE ? 1 : 0.3),          // share of checkouts that apply a coupon
  cartAbandonRate: num('CART_ABANDON_RATE', SMOKE ? 0 : 0.25), // share of carts that never check out
  maxItems: num('MAX_ITEMS', 3),                // 1..maxItems items per cart
  expressShippingRate: num('EXPRESS_RATE', 0.2),
  thinkTimeMin: num('THINK_MIN', 1),            // seconds between page actions
  thinkTimeMax: num('THINK_MAX', 4),
};

// Never use real card data. Gateway test tokens only.
export const TEST_CARD_TOKEN = __ENV.CARD_TOKEN || 'tok_visa_test';

function num(name, fallback) {
  const v = __ENV[name];
  return v === undefined || v === '' ? fallback : Number(v);
}
