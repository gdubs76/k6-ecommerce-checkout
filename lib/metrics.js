import { Counter, Rate, Trend } from 'k6/metrics';

// Business-level metrics: these are what you report to stakeholders.
export const ordersPlaced = new Counter('orders_placed');
export const revenue = new Counter('order_revenue_usd');
export const checkoutSuccess = new Rate('checkout_success');      // of sessions that attempted checkout
export const cartAbandoned = new Counter('carts_abandoned');      // modeled abandonment, not errors
export const outOfStock = new Counter('add_to_cart_out_of_stock');
export const paymentDeclined = new Counter('payment_declined');

// End-to-end timings across several requests.
export const loginDuration = new Trend('journey_login_ms', true);
export const checkoutDuration = new Trend('journey_checkout_ms', true); // address -> order confirmed
export const journeyDuration = new Trend('journey_total_ms', true);    // login -> logout, excluding think time
