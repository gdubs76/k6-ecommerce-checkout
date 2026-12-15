import { SharedArray } from 'k6/data';
import exec from 'k6/execution';

// SharedArray loads the CSV once and shares it read-only across all VUs (low memory).
export const users = new SharedArray('users', () => {
  const [header, ...rows] = open('../data/users.csv').trim().split(/\r?\n/);
  const cols = header.split(',');
  return rows.map((line) => Object.fromEntries(line.split(',').map((v, i) => [cols[i], v])));
});

// Each VU gets its own account so carts and sessions never collide.
export function userForVU() {
  return users[(exec.vu.idInTest - 1) % users.length];
}

export const SEARCH_TERMS = ['shoes', 'jacket', 'bag', 'outdoor', 'item 1', 'accessories', 'item 4'];
export const COUPONS = ['SAVE10', 'WELCOME15'];

export function addressFor(user) {
  return {
    name: 'Load Test Shopper',
    line1: `${100 + (exec.vu.idInTest % 900)} Test Street`,
    city: 'Testville',
    state: user.state,
    postalCode: user.postal_code,
    country: 'US',
  };
}

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
export const chance = (p) => Math.random() < p;
export const between = (min, max) => min + Math.random() * (max - min);
