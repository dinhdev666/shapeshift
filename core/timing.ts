// Timing utilities to prevent timing attack detection.
// Adds random micro-delays and execution path variations to make
// hook operations timing-resistant.
(function () {
  let prng: (() => number) | null = null;
  // Timing jitter is OFF by default (P1 2.14). It is invoked from every hooked
  // getter (123 call sites), so leaving it on made each property read do extra
  // work for a signal a site can average out anyway. Opt in through Options.
  let jitterEnabled: boolean = false;
  // The configured magnitude, in milliseconds. Options renders `timingJitter`
  // as a 0-20 slider and the schema default is the NUMBER 0.
  let jitterMs: number = 0;

  // Initialize with PRNG after bootstrap.
  //
  // CORE-14: `config` is the config the CALLER resolved for this frame. Reading
  // globalThis.ssConfig here silently ignored every per-site override, because
  // bootstrap.js merges ss_site_settings[origin].noiseOverrides into a local
  // object (persona, canvasNoiseStrength, timingJitter, ...) and never writes it
  // back to the global - so `timingJitter` was the one override that never
  // applied while the Options page showed it as saved.
  function initTimingUtils(prngFunction: () => number, config?: Record<string, unknown>): void {
    prng = prngFunction;
    const source: Record<string, unknown> = (config && typeof config === 'object') ? config : (globalThis.ssConfig || {});
    // P1 (feature completely dead): the schema default is a number
    // (`timingJitter: 0`, rendered as a 0-20 slider) while the old check used
    // `=== true`, so the slider could never turn the feature on - every value
    // except the boolean `true` was read as "off". Accept either a boolean
    // `true` from a hand-edited config or a positive number from the slider,
    // and remember the magnitude so the delay is not a hard-coded 5 ms.
    //
    // PROP-21: ssNormalizeConfig now maps the boolean to the same 5/0 before
    // validation ever sees it, so a normalised config always arrives numeric.
    // The boolean branch stays because this is the resolved MAGNITUDE for
    // whatever config the caller handed over - a caller that skipped
    // normalisation must still get workable jitter rather than a silent 0.
    const raw = source.timingJitter;
    const ms = raw === true ? 5 : Number(raw);
    jitterMs = Number.isFinite(ms) ? Math.min(20, Math.max(0, ms)) : 0;
    jitterEnabled = jitterMs > 0;
  }

  // The resolved magnitude, so a test (and Diagnostics) can assert which config
  // actually reached the jitter path instead of guessing from a delay.
  function jitterMagnitude(): number {
    return jitterEnabled ? jitterMs : 0;
  }

  // Synchronous jitter for hot synchronous code paths.
  // Deliberately does NOT busy-wait on the clock: blocking the main thread for
  // up to 2 ms on every getter read is a larger timing signal (and a jank
  // source) than the jitter it was meant to hide.
  //
  // IP-08: the draw was `prng() * 32` regardless of the configured magnitude, so
  // `timingJitter: 1` and `timingJitter: 20` produced the SAME distribution of
  // work - the slider changed a number the hot path never read. The iteration
  // ceiling now scales with the magnitude (1 + 16 per ms, so 17 at 1 ms and 321
  // at 20 ms). Exactly one PRNG draw is consumed either way, so the seeded stream
  // every later surface reads is untouched: only the amount of work moves.
  function randomDelaySync(): number | undefined {
    if (!prng || !jitterEnabled) return;
    const iterations = Math.floor(prng() * (1 + jitterMs * 16));
    let dummy = 0;
    for (let i = 0; i < iterations; i++) {
      dummy += i & 1;
    }
    return dummy;
  }

  // Add random execution path jitter
  function executionJitter(): number | undefined {
    if (!prng || !jitterEnabled) return;
    // IP-08: same scaling, a smaller factor - this path runs a `Math.sqrt` per
    // iteration, so it needs fewer of them to cover the same magnitude.
    const iterations = Math.floor(prng() * (1 + jitterMs * 4));
    let dummy = 0;
    for (let i = 0; i < iterations; i++) {
      dummy += Math.sqrt(i + 1);
    }
    return dummy; // Return to prevent optimization
  }

  // Expose globally for hook modules
  globalThis.ssTimingUtils = {
    init: initTimingUtils,
    magnitude: jitterMagnitude,
    randomDelaySync,
    executionJitter
  };
})();
