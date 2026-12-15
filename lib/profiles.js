// Test profiles. Select with -e PROFILE=smoke|load|stress|spike|soak.
// Load, stress, spike and soak use an OPEN model (ramping-arrival-rate): new shopper
// sessions start on schedule whether or not the system keeps up, the way real traffic does.
// A closed model (fixed VUs) would quietly slow its own arrival rate as the system degrades.

const PEAK = Number(__ENV.PEAK_RATE || 2);          // shopper sessions started per second at "1x peak"
const SCALE = Number(__ENV.DURATION_SCALE || 1);    // shrink or stretch every stage (0.1 = 10x faster)
const t = (minutes) => `${Math.max(1, Math.round(minutes * 60 * SCALE))}s`;
const r = (multiple) => Math.max(1, Math.round(PEAK * multiple));

const openModel = (stages, maxVUs = 400) => ({
  executor: 'ramping-arrival-rate',
  startRate: 0,
  timeUnit: '1s',
  preAllocatedVUs: Math.min(maxVUs, r(1) * 40),
  maxVUs,
  stages,
  exec: 'shopperJourney',
});

export const PROFILES = {
  // 1 VU, 3 full journeys: validates the script and environment before any real load.
  smoke: {
    smoke: { executor: 'per-vu-iterations', vus: 1, iterations: 3, maxDuration: '5m', exec: 'shopperJourney' },
  },
  // Ramp to expected peak, hold, then 2x projected peak, hold. Answers "do we meet SLAs at peak?"
  load: {
    load: openModel([
      { target: r(1), duration: t(5) },
      { target: r(1), duration: t(15) },
      { target: r(2), duration: t(5) },
      { target: r(2), duration: t(15) },
      { target: 0, duration: t(3) },
    ]),
  },
  // Step beyond peak until something breaks. Answers "where is the breaking point?"
  stress: {
    stress: openModel([
      { target: r(1), duration: t(3) }, { target: r(1), duration: t(5) },
      { target: r(2), duration: t(3) }, { target: r(2), duration: t(5) },
      { target: r(3), duration: t(3) }, { target: r(3), duration: t(5) },
      { target: r(4), duration: t(3) }, { target: r(4), duration: t(5) },
      { target: 0, duration: t(5) }, // recovery: does it come back cleanly?
    ], 1500),
  },
  // Sudden 10x surge, e.g. a product drop or flash sale email.
  spike: {
    spike: openModel([
      { target: r(1), duration: t(2) },
      { target: r(10), duration: t(0.5) },
      { target: r(10), duration: t(3) },
      { target: r(1), duration: t(0.5) },
      { target: r(1), duration: t(5) },
      { target: 0, duration: t(1) },
    ], 2000),
  },
  // Hours at normal peak to expose leaks, pool exhaustion and disk/log growth.
  soak: {
    soak: openModel([
      { target: r(1), duration: t(10) },
      { target: r(1), duration: t(8 * 60) },
      { target: 0, duration: t(5) },
    ]),
  },
};
