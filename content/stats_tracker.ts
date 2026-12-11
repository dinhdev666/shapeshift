// Statistics tracker for content scripts
// Batches statistics updates and sends them to the background script

(function () {
  'use strict';

  // Local counters (batched before sending)
  const localStats = {
    canvasReads: 0,
    webglCalls: 0,
    audioCalls: 0,
    navigatorReads: 0,
    webrtcCalls: 0,
    screenReads: 0,
    fontReads: 0,
    timezoneReads: 0,
    sensorReads: 0,
    mediaCodecReads: 0,
    drmReads: 0,
    geolocationReads: 0,
    touchReads: 0
  };

  let flushTimeout = null;
  // GAP-45: `pagehide` and `beforeunload` both fire on a normal teardown and each
  // one called flushStats(), so a pending batch was posted twice and every
  // counter the popup shows read exactly 2x. The guard is the batch IDENTITY, not
  // a "busy" flag: `mutationSeq` moves every time a counter changes, and a flush
  // only skips when nothing has changed since the batch it already posted
  // (`pendingSeq`). That way a second teardown event re-posts nothing, while a
  // real read that lands while the first send is still in flight is still
  // delivered. `pendingSeq` is cleared when the send settles (success OR
  // failure), so a rejected send is retried by the next flush unchanged.
  let mutationSeq = 0;
  let pendingSeq = -1;
  // R3-17: the batches that are on the wire and have not settled yet. A flush
  // subtracts their counts from the batch it builds, so an overlapping flush
  // cannot re-post (and the worker cannot double-count) a delivery that is still
  // in flight. Usually empty; an entry lives only for one round trip.
  const inFlightBatches = new Set();
  // P2: 2 s per tab meant 20 open tabs sent 10 messages/s, each waking the
  // service worker for a storage read-modify-write. 15 s keeps the counters
  // useful while cutting the wakeups by ~7x; beforeunload still flushes.
  const FLUSH_INTERVAL = 15000;

  // A6: upper bound on the counts one SS_STAT window message may add to one
  // category. The message channel is page-writable (any page script can post the
  // same shape), so without a cap one message could pin a counter at 1e15 and the
  // popup would display it forever. A legitimate flush covers 500 ms of reads,
  // which for the fastest hook (a canvas read) stays orders of magnitude below
  // this ceiling.
  const MAX_COUNTS_PER_MESSAGE = 10000;

  // SHAPE-16: the cap above is per MESSAGE, and nothing bounded the number of
  // messages - the comment claimed a "per-flush" maximum that the code never
  // applied. `window.postMessage({type:'SS_STAT', counts:{canvasReads:10000}})`
  // in a loop still fabricated millions of reads per flush window. Spend the
  // budget per window instead: every category may add at most
  // MAX_COUNTS_PER_MESSAGE between two flushes, whatever the message rate.
  // A real 500 ms MAIN batch is three orders of magnitude below it.
  const windowSpent = Object.create(null);

  function clampToWindowBudget (category, n) {
    const spent = windowSpent[category] || 0;
    const remaining = Math.max(0, MAX_COUNTS_PER_MESSAGE - spent);
    const grant = Math.min(n, remaining);
    windowSpent[category] = spent + grant;
    return grant;
  }

  // PROP-10: the label shape the worker's own sanitiser accepts
  // (SURFACE_LABEL_RE in background/service-worker.js), applied on this side
  // first so an arbitrary string a page typed into a forged HOOK_STATUS payload
  // never crosses the message boundary at all.
  const HOOK_LABEL_RE = /^(?:ss-)?[a-z][a-z0-9-]{0,23}$/;
  const MAX_HOOK_LABELS = 32;
  // Same blocklist the worker keeps (SURFACE_LABEL_BLOCKED): these fit the label
  // pattern, and the worker refuses them by name rather than trusting them to be
  // inert once joined into a string the Options page renders. Refusing them here
  // as well means a forged report never even leaves this world.
  const HOOK_LABEL_BLOCKED = ['__proto__', 'constructor', 'prototype', 'hasownproperty'];

  function sanitizeHookLabels (value) {
    if (!Array.isArray(value)) return [];
    const labels = [];
    for (let i = 0; i < value.length && labels.length < MAX_HOOK_LABELS; i++) {
      const raw = value[i];
      if (typeof raw !== 'string' || !HOOK_LABEL_RE.test(raw)) continue;
      const label = raw.replace(/^ss-/, '');
      if (HOOK_LABEL_BLOCKED.indexOf(label) !== -1) continue;
      if (labels.indexOf(label) !== -1) continue;
      labels.push(label);
    }
    return labels;
  }

  // Increment a statistic counter.
  // P1: `localStats.hasOwnProperty(...)` breaks when the object has no
  // prototype (or when a page shadows the method); the call form is the one
  // that is safe on every object.
  function increment(category) {
    if (Object.prototype.hasOwnProperty.call(localStats, category)) {
      localStats[category]++;
      // GAP-45: new data - a flush that already posted the previous batch must
      // not skip this one.
      mutationSeq++;
      scheduleFlush();
    }
  }

  // Schedule a flush of statistics to background
  function scheduleFlush() {
    if (flushTimeout) return; // Already scheduled

    flushTimeout = setTimeout(() => {
      flushStats();
      flushTimeout = null;
    }, FLUSH_INTERVAL);
  }

  // Flush statistics to background script
  function flushStats() {
    // P2: a pending timer used to survive the flush, so a page that flushed
    // on pagehide/unload still left a 15 s timeout scheduled against a dead
    // context. Cancel it here - this is the single place a flush happens.
    if (flushTimeout) {
      clearTimeout(flushTimeout);
      flushTimeout = null;
    }

    // SHAPE-16: a flush opens a new budget window. Reset even when there is
    // nothing to send - an idle window must not carry a spend into the next one.
    for (const key in windowSpent) delete windowSpent[key];

    // Check if there are any updates to send
    const hasUpdates = Object.values(localStats).some(count => count > 0);
    if (!hasUpdates) return;

    // GAP-45: the batch already in flight IS this batch - the second teardown
    // event has nothing new to add. Re-posting it is what doubled every counter.
    if (pendingSeq === mutationSeq) return;

    // R3-17: every batch that is on the wire but has not settled yet.
    // `pendingSeq` records only THAT a batch was posted, never which counts it
    // carried - so a flush that started before the previous send settled
    // re-posted counters that were already delivered and the worker added them
    // twice (GAP-45 covers only the identical-batch case). The next batch is
    // built as what is left after every in-flight delta, which keeps the
    // subtract-on-settle rule below idempotent for overlapping flushes too.
    const statsToSend = { ...localStats };
    if (inFlightBatches.size > 0) {
      inFlightBatches.forEach((batch) => {
        Object.keys(batch).forEach((key) => {
          statsToSend[key] = Math.max(0, (statsToSend[key] || 0) - batch[key]);
        });
      });
      // Everything outstanding was already counted: nothing left to post.
      if (!Object.keys(statsToSend).some((key) => statsToSend[key] > 0)) return;
    }
    // PROP-09: a read that lands while this batch is in flight bumps the
    // counter, so `localStats[key] === statsToSend[key]` was FALSE and the
    // already-delivered count survived into the next batch: 4 -> flush(4) ->
    // one read (5) -> flush(5) counted 9 for 5 reads, and the inflation grew
    // with how busy the page was. Subtract what was delivered instead of
    // testing equality - that is idempotent with respect to the counters (the
    // overlapping read stays in `localStats` and is posted exactly once) and it
    // keeps the retry-on-reject path intact, because nothing is subtracted
    // unless the send actually settled.
    const clearCounters = () => {
      Object.keys(statsToSend).forEach(key => {
        localStats[key] = Math.max(0, localStats[key] - statsToSend[key]);
      });
    };
    // The send settled (delivered, rejected or threw): the next flush may post
    // this same batch again. Cleared on the failure paths too, so a dead channel
    // retries on the next flush instead of dropping the counters.
    const releaseBatch = () => {
      pendingSeq = -1;
    };

    // Send to background
    pendingSeq = mutationSeq;
    let batchTracked = false;
    try {
      const sent = chrome.runtime.sendMessage({
        type: 'UPDATE_STATS',
        data: statsToSend
      });
      if (sent && typeof sent.then === 'function') {
        // R3-17: tracked from the moment it is on the wire until it settles.
        inFlightBatches.add(statsToSend);
        batchTracked = true;
        sent.then(() => { clearCounters(); inFlightBatches.delete(statsToSend); releaseBatch(); }).catch(error => {
          // Keep the counters so the next flush retries them.
          inFlightBatches.delete(statsToSend);
          releaseBatch();
          if (globalThis.ssConfig?.debug) {
            console.warn('[shapeshift][stats] Failed to send stats:', error);
          }
        });
      } else {
        // Callback-style API with no promise: assume delivery.
        clearCounters();
        releaseBatch();
      }
    } catch (error) {
      // Keep the counters; the extension context may just be reloading.
      if (batchTracked) inFlightBatches.delete(statsToSend);
      releaseBatch();
      if (globalThis.ssConfig?.debug) {
        console.warn('[shapeshift][stats] Failed to send stats:', error);
      }
    }
  }

  // Flush on page unload. P2: `beforeunload` is unreliable on mobile and is
  // skipped entirely in the back/forward cache path, so the last batch of
  // counters was routinely dropped. `pagehide` fires in every teardown path
  // (including bfcache) and is the event spec recommends for exactly this.
  window.addEventListener('beforeunload', () => {
    flushStats();
  });
  window.addEventListener('pagehide', () => {
    flushStats();
  });

  // P2 (§7.1): the MAIN world cannot call ssStatsTracker directly - it is a
  // different world with its own global object - so page_world_injector.js
  // reports its reads as SS_STAT messages. Fold them into the same
  // counters the ISOLATED hooks use, so a canvas read performed by a page
  // script that only ever touches the MAIN-world patched prototype is still
  // counted. Only the fixed category label crosses the boundary, and it is
  // validated against localStats before it is applied.
  //
  // IMP-16: the fold itself is unchanged; what changed is the WIRE. The MAIN
  // world now sends on a transferred `MessagePort` (see openMainBridge below),
  // whose other end is this closure - so no page `message` listener can read a
  // count, a seed or the list of failed surfaces any more. The window
  // `message` listener is kept ONLY as the fallback for a realm where no port
  // could be established, and it is disarmed the moment one is: that ordering
  // is what closes the page-writable variant of this channel too (PROP-10 /
  // SHAPE-16 hardening still applies, because a page can always post).
  function foldMainMessage (data) {
    // FEAT-03: a registered listener sees every MAIN→ISOLATED message first and
    // may CLAIM one by returning true, in which case the fold below is skipped.
    // The private port was one-way in practice (SS_STAT and HOOK_STATUS both
    // travel MAIN→ISOLATED), and the self-test needs the other direction: it
    // has to ask the page world for the values a page actually reads. The
    // listener list is empty in every realm that never registers one, so the
    // existing fold is untouched; a listener that throws must not cost the
    // counters, so its failure is swallowed and the fold continues.
    for (let i = 0; i < mainMessageListeners.length; i++) {
      try {
        if (mainMessageListeners[i](data) === true) return;
      } catch (_) { /* a broken listener must not drop a statistics batch */ }
    }
    // GAP-89: a frozen prototype silently disables a whole surface in the MAIN
    // world while the popup still reports the site as protected. The MAIN world
    // has no chrome.runtime of its own, so it reports through the same private
    // bridge the SS_STAT channel uses, and the worker's reportHookStatus
    // already merges the `failedSurfaces` list. This is a different message
    // type on purpose: SS_STAT carries counters, HOOK_STATUS carries a report,
    // and conflating them would make a counter look like an install report.
    if (data && data.type === 'HOOK_STATUS' && data.protocol === 1) {
      // GAP-89: a frozen prototype silently disables a whole surface in the MAIN
      // world while the popup still reports the site as protected. The MAIN world
      // has no chrome.runtime of its own, so the report crosses the same private
      // bridge the SS_STAT channel uses and is forwarded here to the worker,
      // whose reportHookStatus merges the `failedSurfaces` list.
      //
      // PROP-10: the comment that used to sit here claimed "a page cannot
      // inflate the failure count" - false while the bridge was a window
      // message. Both guards (`event.source === window`, `event.origin ===
      // location.origin`) were satisfied by page script, and the old forward
      // passed the page's own `failed`/`total` straight through, so
      // `postMessage({type:'HOOK_STATUS', protocol:1, failed:18, total:18})`
      // raised the badge and `{failed:0}` erased a genuine MAIN-world failure.
      // Nothing here can authenticate a same-origin post, so the payload is no
      // longer forwarded as a report at all: only the surface NAMES cross,
      // sanitised and deduped, and the worker merges them as an ADDITIVE union
      // whose count it derives from the names it admits. The page can therefore
      // never clear or numerically inflate a count; it can at worst claim a
      // named surface failed, which the worker records as one more visible
      // failure and never as a wash.
      const labels = sanitizeHookLabels(data.failedSurfaces);
      if (labels.length === 0) return;
      try {
        chrome.runtime.sendMessage({
          type: 'HOOK_STATUS',
          protocol: 1,
          // The worker's discriminator: `protocol: 1` means the payload came
          // through the MAIN-world bridge rather than the ISOLATED install
          // report in content_main.js, which sends no protocol and stays
          // authoritative. IMP-16 changed the wire (a private port, not a
          // window message) but not this contract.
          pageDerived: true,
          failedSurfaces: labels,
          top: window === window.top,
          origin: location.origin
        });
      } catch (error) {
        if (globalThis.ssConfig?.debug) {
          console.warn('[shapeshift][stats] Failed to forward HOOK_STATUS:', error);
        }
      }
      return;
    }
    if (!data || data.type !== 'SS_STAT' || data.protocol !== 1) return;
    if (data.counts) {
      // Batched format from the MAIN world: page_world_injector.js accumulates
      // counts in a Map and flushes them every 500 ms. Fold each category in
      // directly to avoid N increment() calls on a hot path.
      Object.keys(data.counts).forEach(function (category) {
        if (Object.prototype.hasOwnProperty.call(localStats, category)) {
          const n = Number(data.counts[category]);
          // A6: while this was a window message both guards (`event.source ===
          // window` and `event.origin === location.origin`) were satisfied by
          // page script, so the channel was not a security boundary.
          // Unbounded values let any page post { canvasReads: 1e15 } and
          // permanently inflate the counters the popup and the About pane
          // display. Clamp every message to a plausible per-flush maximum
          // instead.
          // SHAPE-16: one message is capped at MAX_COUNTS_PER_MESSAGE, but the
          // window is capped too - a page that posts the same batch 50 times
          // used to add 50x the ceiling.
          if (Number.isFinite(n) && n > 0) {
            localStats[category] += clampToWindowBudget(category, n);
            // GAP-45: the folded batch is new data for the next flush.
            mutationSeq++;
          }
        }
      });
      scheduleFlush();
    } else if (typeof data.category === 'string') {
      // GAP-10: the single-category shape was the same launderable channel
      // without even the per-message clamp - `postMessage({type:'SS_STAT',
      // protocol:1, category:'canvasReads'})` in a loop inflated a number the
      // popup and the About pane display, and no producer in the tree emits the
      // shape (page_world_injector.js always posts `counts`). Route it through
      // the same window budget instead of the unbounded increment().
      if (Object.prototype.hasOwnProperty.call(localStats, data.category)) {
        // One message grants at most one read, and only while the window budget
        // lasts - then the normal increment path applies it.
        if (clampToWindowBudget(data.category, 1) > 0) increment(data.category);
      }
    }
  }

  // IMP-16: this world's end of the private MAIN bridge. `null` until
  // openMainBridge() runs, and never a `globalThis` member, so the page cannot
  // name it - only the accessor published on ssStatsTracker can hand out the far
  // end, and it hands it to content/bootstrap.js exactly once.
  let mainPort = null;

  // FEAT-03: the listeners `onMainMessage` registers, and the request side of
  // the same private channel. Both are deliberately tiny and additive: no
  // message that existed before this change is affected, and a realm that never
  // calls `onMainMessage` folds every message exactly as it did.
  const mainMessageListeners = [];

  /**
   * Claim MAIN→ISOLATED messages on the private bridge.
   *
   * A listener is called with each folded payload and may return `true` to claim
   * it (the statistics fold is then skipped). Returns an unsubscribe function,
   * so a diagnostic that runs once does not accumulate listeners.
   * @param {(data: unknown) => boolean|void} listener - The claimant.
   * @returns {() => void} Removes the listener.
   */
  function onMainMessage (listener) {
    if (typeof listener !== 'function') return function () { /* nothing registered */ };
    mainMessageListeners.push(listener);
    return function () {
      const at = mainMessageListeners.indexOf(listener);
      if (at !== -1) mainMessageListeners.splice(at, 1);
    };
  }

  /**
   * Post a request to the MAIN world on the SAME private port the counters use.
   *
   * The port carries a request in the other direction only for the self-test's
   * `MAIN_SAMPLE`; the page holds no end of it, so nothing here is page-visible.
   * Returns false where no port exists yet (a challenge frame, an
   * opaque-origin document before its retry lands) or where the port is closed,
   * so the caller can answer "unavailable" instead of hanging.
   * @param {unknown} message - The request payload.
   * @returns {boolean} Whether the port accepted it.
   */
  function postToMain (message) {
    try {
      if (!mainPort) return false;
      mainPort.postMessage(message);
      return true;
    } catch (_) {
      // A detached port (an opaque-frame retry replaced the bridge) throws.
      return false;
    }
  }

  /**
   * Open the private MAIN bridge and return the end meant for the page world.
   *
   * content/bootstrap.ts calls this at document_start and TRANSFERS the returned
   * port in the `SS_INIT_PAGE_HOOKS` handshake. A transferred port is the only
   * channel between the two worlds the page holds no end of: it cannot read the
   * config, the seed, the counters or the failed-surface list, and it cannot post
   * into it either.
   *
   * Every call installs a FRESH bridge and disarms the window fallback for good.
   * That is what the opaque-frame retry needs: a transferred port is dead on the
   * sender, so the retry must re-arm this end instead of re-posting a neutered
   * one. Returns `null` where `MessageChannel` does not exist.
   *
   * The payload is posted on THIS end, because a channel delivers to the far
   * end: posting on the returned port would hand the config back to this world.
   * The message queues until the transferred end has a listener, which is what
   * lets the handshake follow this call and still be heard.
   * @param {unknown} payload - The `SS_CONFIG` message for the MAIN world.
   * @returns {MessagePort|null} The MAIN world's end of the bridge.
   */
  function openMainBridge (payload) {
    if (typeof MessageChannel === 'undefined') return null;
    const channel = new MessageChannel();
    mainPort = channel.port1;
    mainPort.onmessage = (event) => {
      foldMainMessage(event.data);
    };
    mainPort.postMessage(payload);
    return channel.port2;
  }

  // IP-38: an opaque-origin document (`about:blank`, `srcdoc`, a sandboxed
  // frame) reports `location.origin === 'null'` while a message posted to
  // itself arrives with the origin it INHERITED, so the strict comparison below
  // dropped every MAIN-world batch in exactly the frames where
  // page_world_injector.js widens its own handshake. Only the SINGLE inherited
  // origin counts - `ancestorOrigins[0]`, the one content/bootstrap.ts
  // `resolveScope()` returns - never the whole ancestor chain, and the
  // `event.source !== window` guard above still requires this window.
  function isOwnOrigin (origin) {
    if (origin === location.origin) return true;
    try {
      if (location.origin === 'null' || !location.origin) {
        const inherited = location.ancestorOrigins;
        return !!(inherited && inherited.length > 0 && inherited[0] === origin);
      }
    } catch (_) { /* no ancestorOrigins: strict comparison only */ }
    return false;
  }

  window.addEventListener('message', function (event) {
    // IMP-16: once the private port exists it is the ONLY ingress. A window
    // message after that point is page traffic, not MAIN-world traffic.
    if (mainPort) return;
    if (event.source !== window) return;
    if (!isOwnOrigin(event.origin)) return;
    foldMainMessage(event.data);
  });

  // Export to global scope
  globalThis.ssStatsTracker = {
    increment,
    flush: flushStats,
    openMainBridge,
    // FEAT-03: the request/reply pair the self-test uses on the same private
    // bridge (see onMainMessage / postToMain above).
    onMainMessage,
    postToMain
  } as typeof globalThis.ssStatsTracker;
})();
