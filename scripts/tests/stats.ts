// Statistics tracker: BUG-16 moved the MAIN-world bridge to the private
// transferred MessagePort ONLY. The old window `message` fallback was
// page-writable before bootstrap finished, and its 10k-per-category budget then
// throttled trusted port traffic. Every delivery below therefore goes through
// the port fixture (never `window.postMessage`); trusted traffic must arrive
// uncapped, capped/forged window traffic must be ignored, fractional counts are
// floored, and the HOOK_STATUS forward must handle a rejected send.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

export const name = 'stats tracker (private port)';

const ORIGIN = 'https://ws-stats.test';
/**
 * One synchronous MessagePort end. `postMessage` delivers to the other end's
 * `onmessage` exactly as the browser's structured clone would (the fixture
 * shares object references, which is enough for plain data assertions).
 * @returns {{onmessage: Function|null, postMessage: Function, close: Function}}
 */
function makePort () {
  const port: any = {
    onmessage: null,
    postMessage: null,
    close () { this.onmessage = null; }
  };
  return port;
}

/**
 * Build a fresh ISOLATED-shaped realm with the tracker loaded.
 * @param {{ROOT: string}} h - Host harness (for the source path).
 * @param {object} [options] - Realm knobs.
 * @param {Function} [options.respond] - What sendMessage returns; defaults to an
 *   already-resolved promise. A never-settling promise models a worker that is
 *   still busy, which is the state the GAP-45 double-post happened in.
 * @returns {{deliver: Function, deliverWindow: Function, openBridge: Function,
 *   teardown: Function, flushed: Array<object>, sent: Array<object>,
 *   flush: Function, windowMessageListeners: Array<Function>}} Realm handle.
 */
function loadTracker (h, options?) {
  const respond = (options && options.respond) || (() => Promise.resolve());
  const listeners = Object.create(null);
  const windowMessageListeners: Array<Function> = [];
  const flushed = [];
  // Every message the tracker posts, whatever its type: the HOOK_STATUS bridge
  // forwards a different message than UPDATE_STATS, and what it forwards is the
  // whole point of PROP-10.
  const sent = [];
  const window: any = {
    addEventListener (type, fn) {
      if (type === 'message') windowMessageListeners.push(fn);
      (listeners[type] = listeners[type] || []).push(fn);
    },
    postMessage () {}
  };
  window.window = window;
  // The bridge pair currently installed by openMainBridge(). `local` is the
  // closure-held ISOLATED end, `remote` is the MAIN-world end the fixture posts
  // the way page_world_injector.js does.
  let bridge: { local: any, remote: any } | null = null;
  const sandbox: any = {
    window,
    location: { origin: ORIGIN, href: ORIGIN + '/' },
    chrome: {
      runtime: {
        // Recorded, not answered: the payload IS the observable.
        sendMessage (message) {
          sent.push(message);
          if (message && message.type === 'UPDATE_STATS') flushed.push(message.data);
          return respond(message);
        },
        lastError: null
      }
    },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout () { return 1; },
    clearTimeout () {},
    Math, Object, Array, Number, String, JSON, Promise, Error,
    MessageChannel: function () {
      const local = makePort();
      const remote = makePort();
      local.postMessage = (data) => { if (remote.onmessage) remote.onmessage({ data }); };
      remote.postMessage = (data) => { if (local.onmessage) local.onmessage({ data }); };
      bridge = { local, remote };
      this.port1 = local;
      this.port2 = remote;
    }
  };
  sandbox.globalThis = sandbox;
  createContext(sandbox);
  runInContext(readFileSync(join(h.ROOT, 'build', 'content/stats_tracker.js'), 'utf8'), sandbox, {
    filename: 'stats_tracker.js'
  });
  const openBridge = function () {
    runInContext(
      "globalThis.ssStatsTracker.openMainBridge({ type: 'SS_CONFIG', protocol: 1, config: {}, seed: 1 })",
      sandbox);
    return bridge;
  };
  // Most assertions model a healthy frame: the private bridge exists from the
  // start, exactly as bootstrap opens it before the handshake.
  if (!(options && options.bridge === false)) openBridge();
  return {
    flushed,
    sent,
    windowMessageListeners,
    openBridge,
    /**
     * Deliver one message on the PRIVATE port, the way the MAIN world does.
     * @param {object} data - The `event.data` payload.
     */
    deliver (data) {
      if (!bridge) throw new Error('fixture: openBridge() was not called');
      bridge.remote.postMessage(data);
    },
    /**
     * Deliver a page-forged `window.postMessage` to any message listeners the
     * tracker registered. With BUG-16 there must be none.
     * @param {object} data - The `event.data` payload.
     */
    deliverWindow (data) {
      const event = { data, source: window, origin: ORIGIN };
      (listeners.message || []).slice().forEach((fn) => fn(event));
    },
    /** Force a flush now. @returns {void} */
    flush () { runInContext('globalThis.ssStatsTracker.flush()', sandbox); },
    /**
     * Fire the teardown events a real navigation fires, back to back.
     * @returns {void}
     */
    teardown () {
      ['pagehide', 'beforeunload'].forEach((type) => {
        (listeners[type] || []).forEach((fn) => fn({ type }));
      });
    }
  };
}

/**
 * Run the statistics-tracker assertions.
 * @param {{assert: Function, section: Function, ROOT: string}} h - Host harness.
 * @returns {Promise<void>} Resolves once every assertion has run.
 */
export async function run (h) {
  h.section(name);

  // --- BUG-16: trusted port traffic is never capped -----------------------
  const single = loadTracker(h);
  for (let i = 0; i < 500; i++) {
    single.deliver({ type: 'SS_STAT', protocol: 1, category: 'canvasReads' });
  }
  single.flush();
  const singleTotal = single.flushed.length === 0
    ? 0
    : single.flushed.reduce((sum, data) => sum + (data.canvasReads || 0), 0);
  h.assert('BUG-16: every trusted port message is counted',
    singleTotal === 500,
    'the tracker folded ' + singleTotal + ' of 500 trusted messages');

  // The old per-window budget silently truncated heavy legitimate reads once
  // the private port existed. The port is trusted, so there is no ceiling.
  const amplified = loadTracker(h);
  for (let i = 0; i < 20000; i++) {
    amplified.deliver({ type: 'SS_STAT', protocol: 1, category: 'webglCalls' });
  }
  amplified.flush();
  const amplifiedTotal = amplified.flushed.length === 0
    ? 0
    : amplified.flushed.reduce((sum, data) => sum + (data.webglCalls || 0), 0);
  h.assert('BUG-16: heavy trusted port traffic is not truncated',
    amplifiedTotal === 20000,
    '20,000 trusted webgl reads were reported as ' + amplifiedTotal);

  // --- the batched shape is trusted too ------------------------------------
  const batched = loadTracker(h);
  batched.deliver({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 10000 } });
  batched.deliver({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 10000 } });
  batched.flush();
  const batchedTotal = batched.flushed.length === 0
    ? 0
    : batched.flushed.reduce((sum, data) => sum + (data.canvasReads || 0), 0);
  h.assert('BUG-16: two large trusted batches add up exactly',
    batchedTotal === 20000,
    'two 10000-count batches added ' + batchedTotal);

  // --- fractions are floored, not rounded or leaked -----------------------
  const fractional = loadTracker(h);
  fractional.deliver({
    type: 'SS_STAT', protocol: 1,
    counts: { canvasReads: 2.9, webglCalls: 0.5, audioCalls: 3 }
  });
  fractional.flush();
  const fractionalBatch = fractional.flushed[fractional.flushed.length - 1] || {};
  h.assert('BUG-16: fractional counts are floored',
    fractionalBatch.canvasReads === 2 && fractionalBatch.webglCalls === 0 &&
    fractionalBatch.audioCalls === 3,
    JSON.stringify(fractionalBatch));

  // --- BUG-16: no page-writable window stats path, before or after bridge --
  const unbridged = loadTracker(h, { bridge: false });
  unbridged.deliverWindow({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 50000 } });
  unbridged.deliverWindow({ type: 'SS_STAT', protocol: 1, category: 'webglCalls' });
  unbridged.deliverWindow({
    type: 'HOOK_STATUS', protocol: 1, failed: 18, total: 18, failedSurfaces: ['webgl']
  });
  unbridged.flush();
  h.assert('BUG-16: a forged window SS_STAT before the bridge is inert',
    unbridged.flushed.length === 0 &&
    unbridged.sent.filter((message) => message && message.type === 'HOOK_STATUS').length === 0,
    JSON.stringify(unbridged.sent));
  h.assert('BUG-16: the tracker registers no window message listener at all',
    unbridged.windowMessageListeners.length === 0,
    'registered listeners: ' + unbridged.windowMessageListeners.length);
  unbridged.openBridge();
  unbridged.deliverWindow({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 50000 } });
  unbridged.deliver({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 5 } });
  unbridged.flush();
  const unbridgedTotal = unbridged.flushed.reduce(
    (sum, data) => sum + (data.canvasReads || 0), 0);
  h.assert('BUG-16: window traffic stays inert after the bridge exists; the port still counts',
    unbridgedTotal === 5,
    'forged/trusted deliveries produced ' + unbridgedTotal);

  // A pagehide flush must not re-open any forged-count window. With the window
  // path gone there is no budget to reset, and trusted traffic remains exact.
  const teardownForgery = loadTracker(h);
  teardownForgery.deliver({ type: 'SS_STAT', protocol: 1, counts: { fontReads: 15000 } });
  teardownForgery.flush();
  await new Promise((done) => setTimeout(done, 0));
  teardownForgery.deliverWindow({ type: 'SS_STAT', protocol: 1, counts: { fontReads: 10000 } });
  teardownForgery.teardown();
  teardownForgery.flush();
  teardownForgery.deliver({ type: 'SS_STAT', protocol: 1, counts: { fontReads: 7 } });
  teardownForgery.flush();
  await new Promise((done) => setTimeout(done, 0));
  const forgeryTotal = teardownForgery.flushed.reduce(
    (sum, data) => sum + (data.fontReads || 0), 0);
  h.assert('BUG-16: pagehide cannot reset a budget to admit a forged count',
    forgeryTotal === 15007,
    'trusted reads plus pagehide forgery produced ' + forgeryTotal);

  // --- an unknown category is ignored, not invented ------------------------
  const unknown = loadTracker(h);
  unknown.deliver({ type: 'SS_STAT', protocol: 1, category: 'notARealCounter' });
  unknown.deliver({ type: 'SS_STAT', protocol: 1, counts: { notARealCounter: 5 } });
  unknown.flush();
  h.assert('GAP-10: an unknown category is never added to the payload',
    unknown.flushed.length === 0,
    'the tracker flushed an unknown category: ' + JSON.stringify(unknown.flushed));

  // --- GAP-45: one batch, one message --------------------------------------
  // A normal teardown fires `pagehide` AND `beforeunload`, and each listener
  // flushed. While the worker had not answered yet the counters were still
  // non-zero, so the second event posted the same batch again and every counter
  // the popup shows read 2x. The guard is the batch identity (a mutation
  // sequence), not a "busy" flag, so a read that lands during the send is still
  // delivered - that is the second assertion below.
  let releaseSend = null;
  const pending = loadTracker(h, {
    respond: () => new Promise((resolve) => { releaseSend = resolve; })
  });
  pending.deliver({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 4 } });
  pending.teardown();
  h.assert('GAP-45: one pending batch is posted once, not once per teardown event',
    pending.flushed.length === 1,
    'two teardown events posted ' + pending.flushed.length + ' UPDATE_STATS messages');
  // The send settles, the counters are cleared, and a fresh read must still be
  // able to flush: the guard may not starve the channel.
  releaseSend();
  await new Promise((done) => setTimeout(done, 0));
  pending.deliver({ type: 'SS_STAT', protocol: 1, counts: { webglCalls: 1 } });
  pending.flush();
  h.assert('GAP-45: a read that lands after the batch settles is still delivered',
    pending.flushed.length === 2 && pending.flushed[1].webglCalls === 1,
    'the channel stayed closed: ' + JSON.stringify(pending.flushed));

  // A rejected send must keep the counters AND re-open the channel, otherwise
  // GAP-45 would trade a double count for a dropped batch.
  let rejectSend = null;
  const failing = loadTracker(h, {
    respond: () => new Promise((_resolve, reject) => { rejectSend = reject; })
  });
  failing.deliver({ type: 'SS_STAT', protocol: 1, counts: { audioCalls: 2 } });
  failing.teardown();
  h.assert('GAP-45: a failed worker still receives the batch only once per teardown',
    failing.flushed.length === 1,
    'the tracker posted ' + failing.flushed.length + ' UPDATE_STATS messages');
  rejectSend(new Error('worker is restarting'));
  await new Promise((done) => setTimeout(done, 0));
  failing.flush();
  h.assert('GAP-45: a rejected send is retried by the next flush',
    failing.flushed.length === 2 && failing.flushed[1].audioCalls === 2,
    'the counters were dropped after a rejection: ' + JSON.stringify(failing.flushed));

  // --- PROP-09: a read that lands while the batch is in flight --------------
  // A flush posts what it has and clears when the worker answers. The clear used
  // to run only if the counter still EQUALLED the batch it sent, so a read that
  // arrived during the send (localStats 4 -> flush -> +1 -> answer) failed that
  // test, was never subtracted, and the next flush posted all 5 again: 5 reads
  // counted as 9. The clear subtracts now.
  let releaseOverlap = null;
  const overlap = loadTracker(h, {
    respond: () => new Promise((resolve) => { releaseOverlap = resolve; })
  });
  overlap.deliver({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 4 } });
  overlap.flush();          // posts 4; the worker has not answered yet
  overlap.deliver({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 1 } });
  releaseOverlap();
  await new Promise((done) => setTimeout(done, 0));
  overlap.flush();
  const overlapTotal = overlap.flushed.reduce((sum, data) => sum + (data.canvasReads || 0), 0);
  h.assert('PROP-09: a read that lands while a batch is in flight is not counted twice',
    overlapTotal === 5,
    'five reads were reported as ' + overlapTotal + ': ' + JSON.stringify(overlap.flushed));

  // The subtraction must not eat a batch that a LATER read re-raised either: a
  // second overlap after the first one settled still has to add up.
  let releaseSecondOverlap = null;
  const twice = loadTracker(h, {
    respond: () => new Promise((resolve) => { releaseSecondOverlap = resolve; })
  });
  twice.deliver({ type: 'SS_STAT', protocol: 1, counts: { webglCalls: 3 } });
  twice.flush();
  twice.deliver({ type: 'SS_STAT', protocol: 1, counts: { webglCalls: 2 } });
  releaseSecondOverlap();
  await new Promise((done) => setTimeout(done, 0));
  twice.deliver({ type: 'SS_STAT', protocol: 1, counts: { webglCalls: 2 } });
  twice.flush();
  const twiceTotal = twice.flushed.reduce((sum, data) => sum + (data.webglCalls || 0), 0);
  h.assert('PROP-09: the subtraction carries across two overlapping flushes',
    twiceTotal === 7,
    'seven calls were reported as ' + twiceTotal + ': ' + JSON.stringify(twice.flushed));

  // --- R3-17: a flush that starts BEFORE the previous send settles ----------
  // PROP-09 covers a flush that starts after the first batch settled. The other
  // half of the race is a second flush while the first is still on the wire:
  // `pendingSeq !== mutationSeq` (the new read bumped it) and `clearCounters`
  // has not run, so the batch was built from a `localStats` that still held the
  // counts already delivered - the worker added them twice. Every in-flight
  // delta is subtracted when the next batch is built now.
  let releaseRace = null;
  const race = loadTracker(h, {
    respond: () => new Promise((resolve) => { releaseRace = resolve; })
  });
  race.deliver({ type: 'SS_STAT', protocol: 1, counts: { fontReads: 3 } });
  race.flush();               // batch A (3) is on the wire and unsettled
  race.deliver({ type: 'SS_STAT', protocol: 1, counts: { fontReads: 1 } });
  race.flush();               // batch B must carry the 1 new read, not 4
  releaseRace();
  await new Promise((done) => setTimeout(done, 0));
  const raceTotal = race.flushed.reduce((sum, data) => sum + (data.fontReads || 0), 0);
  h.assert('R3-17: an overlapping flush posts only the reads the first batch did not carry',
    race.flushed.length === 2 && race.flushed[1].fontReads === 1 && raceTotal === 4,
    'four reads were reported as ' + raceTotal + ': ' + JSON.stringify(race.flushed));

  // --- PROP-10: the HOOK_STATUS bridge forwards names, not a report --------
  // The channel is page-writable (`event.source === window` and
  // `event.origin === location.origin` are both satisfied by page script), so the
  // old forward of the page's own `failed`/`total` let
  // `postMessage({type:'HOOK_STATUS', protocol:1, failed:18, total:18})` raise the
  // badge and `{failed:0}` erase a genuine MAIN-world failure. Only surface names
  // cross the bridge now, and the worker merges them as an additive union.
  const bridge = loadTracker(h);
  bridge.deliver({
    type: 'HOOK_STATUS', protocol: 1, failed: 18, total: 18,
    failedSurfaces: ['webgl', 'fonts'], surfaces: ['canvas', 'webgl']
  });
  const forwarded = bridge.sent.filter((message) => message && message.type === 'HOOK_STATUS');
  h.assert('PROP-10: the forwarded report carries surface names only, not the page’s counts',
    forwarded.length === 1 &&
    forwarded[0].protocol === 1 && forwarded[0].pageDerived === true &&
    Array.isArray(forwarded[0].failedSurfaces) &&
    forwarded[0].failedSurfaces.join(',') === 'webgl,fonts' &&
    !('failed' in forwarded[0]) && !('total' in forwarded[0]) && !('surfaces' in forwarded[0]),
    JSON.stringify(forwarded));

  // Junk, prototype names and over-long labels never leave this world: the worker
  // would sanitise them anyway, but forwarding them is asking for a second bug.
  const junkBridge = loadTracker(h);
  junkBridge.deliver({
    type: 'HOOK_STATUS', protocol: 1, failed: 4, total: 4,
    failedSurfaces: ['WEBGL', '__proto__', 'constructor', 'x'.repeat(40), 7, 'ss-audio', 'audio']
  });
  const junkForward = junkBridge.sent.filter((message) => message && message.type === 'HOOK_STATUS');
  h.assert('PROP-10: a sanitised label list is all that crosses the bridge',
    junkForward.length === 1 && junkForward[0].failedSurfaces.join(',') === 'audio',
    JSON.stringify(junkForward));

  // A report with nothing defensible in it is not forwarded at all, so a page
  // cannot post an empty list to look like a clean install.
  const emptyBridge = loadTracker(h);
  emptyBridge.deliver({ type: 'HOOK_STATUS', protocol: 1, failed: 0, total: 18, failedSurfaces: [] });
  emptyBridge.deliver({ type: 'HOOK_STATUS', protocol: 1, failed: 0, total: 18 });
  emptyBridge.deliver({ type: 'HOOK_STATUS', protocol: 1, failed: 0, total: 18, failedSurfaces: ['!!!'] });
  h.assert('PROP-10: a report with no usable surface name is not forwarded',
    emptyBridge.sent.filter((message) => message && message.type === 'HOOK_STATUS').length === 0,
    JSON.stringify(emptyBridge.sent));

  // The list is bounded, so a hostile page cannot grow the forwarded payload
  // without end.
  const floodBridge = loadTracker(h);
  const manyLabels = [];
  for (let i = 0; i < 60; i++) manyLabels.push('surface-' + i);
  floodBridge.deliver({ type: 'HOOK_STATUS', protocol: 1, failed: 60, total: 60, failedSurfaces: manyLabels });
  const floodForward = floodBridge.sent.filter((message) => message && message.type === 'HOOK_STATUS');
  h.assert('PROP-10: the forwarded label list is capped',
    floodForward.length === 1 && floodForward[0].failedSurfaces.length === 32,
    String(floodForward[0] && floodForward[0].failedSurfaces.length));

  // And the counters are untouched by a report: a HOOK_STATUS is not a read.
  h.assert('PROP-10: a hook report is never counted as a read',
    bridge.flushed.length === 0,
    JSON.stringify(bridge.flushed));

  // BUG-16: the HOOK_STATUS forward used to discard sendMessage's return value,
  // so a worker that had gone away produced an unhandled rejection in the
  // content-script context. The rejection handler must be attached.
  let hookRejectionHandled = false;
  const rejectingBridge = loadTracker(h, {
    respond: () => ({
      catch (handler) {
        hookRejectionHandled = typeof handler === 'function';
        return Promise.resolve();
      }
    })
  });
  rejectingBridge.deliver({
    type: 'HOOK_STATUS', protocol: 1, failedSurfaces: ['webgl']
  });
  h.assert('BUG-16: the HOOK_STATUS forward attaches a rejection handler',
    hookRejectionHandled &&
    rejectingBridge.sent.filter((message) => message && message.type === 'HOOK_STATUS').length === 1,
    'sendMessage returned a rejecting promise with no catch handler');
}
