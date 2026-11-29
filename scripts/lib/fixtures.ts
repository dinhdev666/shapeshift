// Shared fixtures for the unit suites.
//
// These are the inputs the suites agree on by construction: the PRNG seed every
// realm is built with, and the host profiles the persona tables are asserted
// against. They live here rather than being restated per suite so a deliberate
// change to a pinned vector is one edit in one place instead of six edits that
// can silently disagree.

/**
 * The seed every suite builds its realms with.
 *
 * A fixed constant, not a random one: a suite that draws a fresh seed cannot
 * distinguish a real regression from a draw that happened to land badly.
 */
export const SEED = 20260214;

/**
 * Host profiles, in the persona module's convention: minutes EAST of UTC on the
 * two fixed sample instants (mid-January, mid-July 2024).
 *
 * Written out instead of measured so the suites assert the same thing on every
 * machine - a host whose tz database differs must not change the expectation.
 */
export const HOSTS = {
  berlin: { cores: 4, dpr: 2, screenW: 1920, screenH: 1080, zone: 'Europe/Berlin', offsetA: 60, offsetB: 120 },
  newYork: { cores: 12, dpr: 2, screenW: 2560, screenH: 1440, zone: 'America/New_York', offsetA: -300, offsetB: -240 },
  utc: { cores: 8, dpr: 1, screenW: 1920, screenH: 1080, zone: 'UTC', offsetA: 0, offsetB: 0 },
  kolkata: { cores: 8, dpr: 1, screenW: 1366, screenH: 768, zone: 'Asia/Kolkata', offsetA: 330, offsetB: 330 },
  sydney: { cores: 6, dpr: 2, screenW: 1512, screenH: 982, zone: 'Australia/Sydney', offsetA: 660, offsetB: 600 }
};