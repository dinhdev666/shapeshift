// ISOLATED audio hook: the noise AND the native argument contract.
//
// GAP-08: `hooks_audio.js` wrapped the three AudioBuffer methods with three
// declared parameters each, while the IDL declares 1 / 2 / 2 (`startInChannel`
// has a default, so it does not count), and it accepted calls the native
// rejects - `getChannelData()` returned channel 0 where the native throws
// TypeError, and `copyFromChannel({length: 1}, 0)` "succeeded" where the native
// throws. Arity and one try/catch probe therefore separated the two worlds.
//
// The noise itself is pinned here too: two reads of one buffer must agree, and
// copyFromChannel must answer exactly what getChannelData answers.
import { createContext, runInContext } from 'node:vm';
import { loadHookSupport } from '../lib/hook-support.ts';
import { caught, makeAudioBufferCtor, makeAudioContextCtor } from '../lib/audio-fixture.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'audio hook (ISOLATED)';

const CHANNEL = [0.5, -0.25, 0.125, 0.75, -0.5, 0.375, 0.0625, -0.125];

function buildRealm () {
  const AudioBuffer = makeAudioBufferCtor(CHANNEL);
  const AudioContext = makeAudioContextCtor();
  // FEAT-02: a native-shaped AnalyserNode fixture whose four readers fill the
  // caller's array with known values, so the hook's noise/clamp is observable.
  function AnalyserNode () {}
  AnalyserNode.prototype.getFloatFrequencyData = function (array) {
    for (let i = 0; i < array.length; i++) array[i] = -60 + i * 0.5;
  };
  AnalyserNode.prototype.getByteFrequencyData = function (array) {
    for (let i = 0; i < array.length; i++) array[i] = (i * 7) % 256;
  };
  AnalyserNode.prototype.getFloatTimeDomainData = function (array) {
    for (let i = 0; i < array.length; i++) array[i] = 0.5;
  };
  AnalyserNode.prototype.getByteTimeDomainData = function (array) {
    const samples = [0, 1, 127, 128, 254, 255, 128, 64];
    for (let i = 0; i < array.length; i++) array[i] = samples[i % samples.length];
  };

  const sandbox: Record<string, any> = {
    AudioBuffer, AudioContext, AnalyserNode,
    console: { log: () => {}, error: () => {}, warn: () => {} },
    Math, Object, Array, Number, String, JSON, Error, TypeError, Float32Array,
    Infinity, NaN, setTimeout, clearTimeout, queueMicrotask
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  return sandbox;
}

// Host-side copies of the two mixing primitives so the golden vectors below are
// computed from the published algorithm instead of from the hook's own output.
function fnvInit () { return 2166136261 >>> 0; }
function fnvUpdate (state, key) {
  let s = state >>> 0;
  const str = String(key);
  for (let i = 0; i < str.length; i++) {
    s ^= str.charCodeAt(i);
    s = Math.imul(s, 16777619) >>> 0;
  }
  return s >>> 0;
}
function lowbias32 (value) {
  let x = value | 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return (x ^ (x >>> 16)) >>> 0;
}
function noiseTable (prefix, scale) {
  const state = fnvUpdate(fnvInit(), prefix);
  const table = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    table[i] = ((fnvUpdate(state, i + ':') / 4294967296) - 0.5) * scale;
  }
  return table;
}
function channelTable (seed, channel, scale) {
  const state = fnvUpdate(fnvInit(), seed + ':audio:ch:' + channel + ':');
  const table = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    table[i] = ((fnvUpdate(state, i + '') / 4294967296) - 0.5) * scale;
  }
  return table;
}

/**
 * Run the audio assertions.
 * @param {{assert: Function, section: Function, ROOT: string}} h - Host harness.
 * @returns {void}
 */
export function run (h) {
  h.section(name);

  const sandbox = buildRealm();
  createContext(sandbox);
  runInContext('globalThis.ssHookInstallers = [];', sandbox);
  runInContext('globalThis.ssStealth = { isPatched: function () { return false; }, ' +
    'markPatched: function () {} };', sandbox);
  runInContext('globalThis.ssStatsTracker = { increment: function () {} };', sandbox);
  // FNV-1a, identical to core/hash.js, so the per-index noise is live rather
  // than the `noise()` fallback.
  runInContext('globalThis.ssFnvInit = function () { return 2166136261 >>> 0; };', sandbox);
  runInContext('globalThis.ssFnvUpdate = function (state, key) { var s = state >>> 0; ' +
    'var str = String(key); for (var i = 0; i < str.length; i++) { s ^= str.charCodeAt(i); ' +
    's = Math.imul(s, 16777619) >>> 0; } return s >>> 0; };', sandbox);
  loadHookSupport(sandbox);
  runInContext(h.read('content/hooks_audio.js'), sandbox, {
    filename: 'hooks_audio.js'
  });
  h.assert('GAP-08: hooks_audio registers exactly one installer',
    runInContext('globalThis.ssHookInstallers.length', sandbox) === 1,
    'installers=' + runInContext('globalThis.ssHookInstallers.length', sandbox));

  runInContext(
    'globalThis.ssHookInstallers[0]({ seed: ' + SEED + ', config: {' +
    ' debug: false, enableAudioProtection: true, audioNoiseStrength: 1e-7 },' +
    ' noise: function () { return 0; } })',
    sandbox
  );

  const proto = runInContext('AudioBuffer.prototype', sandbox);
  const makeBuffer = () => runInContext('new AudioBuffer()', sandbox);
  const RealmFloat32 = runInContext('Float32Array', sandbox);

  // --- arity + the native error contract -----------------------------------
  h.assert('GAP-08: the ISOLATED wrappers keep the native arity',
    proto.getChannelData.length === 1 &&
    proto.copyFromChannel.length === 2 &&
    proto.copyToChannel.length === 2,
    'arities were ' + [proto.getChannelData.length, proto.copyFromChannel.length,
      proto.copyToChannel.length].join('/') + ' instead of 1/2/2');
  const buffer = makeBuffer();
  h.assert('GAP-08: getChannelData() without a channel throws like the native',
    (caught(() => buffer.getChannelData()) || {}).name === 'TypeError',
    'the zero-argument call was accepted');
  h.assert('GAP-08: a non-Float32Array destination throws like the native',
    (caught(() => buffer.copyFromChannel({ length: 1 }, 0)) || {}).name === 'TypeError',
    'copyFromChannel({length:1}, 0) was accepted');
  h.assert('GAP-08: a missing channel argument throws like the native',
    (caught(() => buffer.copyFromChannel(new RealmFloat32(1))) || {}).name === 'TypeError',
    'copyFromChannel(dest) was accepted');

  // --- the noise ------------------------------------------------------------
  const view = buffer.getChannelData(0);
  const raw = buffer.__data[0];
  h.assert('GAP-08: getChannelData answers noised samples',
    view[1] !== raw[1] && Math.abs(view[1] - raw[1]) < 1e-5,
    'view[1]=' + view[1] + ' raw[1]=' + raw[1]);
  const second = buffer.getChannelData(0);
  h.assert('GAP-08: two reads of one buffer agree',
    view.every((value, i) => Math.abs(value - second[i]) < 1e-12),
    'the noise drifted between reads');

  const copied = new RealmFloat32(raw.length);
  buffer.copyFromChannel(copied, 0);
  h.assert('GAP-08: copyFromChannel answers the same noised samples',
    copied.every((value, i) => Math.abs(value - view[i]) < 1e-6),
    'copyFromChannel disagreed with getChannelData');
  const withStart = new RealmFloat32(2);
  buffer.copyFromChannel(withStart, 0, 3);
  h.assert('GAP-08: the optional start offset still works at arity 2',
    Math.abs(withStart[0] - view[3]) < 1e-6 && Math.abs(withStart[1] - view[4]) < 1e-6,
    'withStart=' + withStart[0] + ',' + withStart[1] + ' vs view[3..4]=' + view[3] + ',' + view[4]);

  // A write must reach the real buffer, and the written range must read back
  // exactly what was written (native write-then-read behaviour).
  const write = new RealmFloat32([0.9, -0.9]);
  buffer.copyToChannel(write, 1, 2);
  h.assert('GAP-08: copyToChannel still writes through to the live buffer',
    Math.abs(buffer.__data[1][2] - 0.9) < 1e-6 && Math.abs(buffer.__data[1][3] + 0.9) < 1e-6,
    'the live buffer holds ' + buffer.__data[1][2] + ',' + buffer.__data[1][3]);

  // --- BUG-01: a written sample reads back EXACTLY what was written --------
  // The accepted `copyToChannel` call used to be a bare pass-through to the
  // native, so the per-index `written` bookkeeping the read path consults was
  // never touched: `buf.copyToChannel([0.5], 0); buf.getChannelData(0)[0]`
  // answered `0.5 + noise`. No real browser fails write-then-read - it is a
  // one-line extension detector - and the two worlds disagreed about the same
  // buffer, because the MAIN copy routes the write through its tracked view.
  {
    const writeBuffer = makeBuffer();
    const liveWrite = writeBuffer.__data[0];
    const rawNeighbour = liveWrite[1];
    writeBuffer.copyToChannel(new RealmFloat32([0.5]), 0);
    h.assert('BUG-01: copyToChannel still writes through to the live buffer',
      liveWrite[0] === 0.5,
      'the live buffer holds ' + liveWrite[0] + ' instead of 0.5');
    h.assert('BUG-01: a copied sample reads back exactly what was copied',
      writeBuffer.getChannelData(0)[0] === 0.5,
      'getChannelData(0)[0] answered ' + writeBuffer.getChannelData(0)[0]);
    h.assert('BUG-01: the buffer snapshot agrees with the element read',
      new RealmFloat32(writeBuffer.getChannelData(0).buffer)[0] === 0.5,
      '.buffer[0] answered ' + new RealmFloat32(writeBuffer.getChannelData(0).buffer)[0]);
    h.assert('BUG-01: an index outside the copied range is still noised',
      writeBuffer.getChannelData(0)[1] !== liveWrite[1],
      'index 1 was written too: ' + writeBuffer.getChannelData(0)[1] + ' === ' + liveWrite[1]);
    h.assert('BUG-01: the untouched neighbour is noised, not zeroed',
      Math.abs(writeBuffer.getChannelData(0)[1] - rawNeighbour) < 1e-5,
      'getChannelData(0)[1]=' + writeBuffer.getChannelData(0)[1] + ' raw=' + rawNeighbour);
    // The optional start offset has to travel through the same tracked write.
    const offsetBuffer = makeBuffer();
    offsetBuffer.copyToChannel(new RealmFloat32([0.25, -0.25]), 0, 3);
    h.assert('BUG-01: the optional offset still routes through the tracked write',
      offsetBuffer.__data[0][3] === 0.25 && offsetBuffer.getChannelData(0)[3] === 0.25 &&
      offsetBuffer.getChannelData(0)[4] === -0.25 &&
      Math.abs(offsetBuffer.getChannelData(0)[2] - offsetBuffer.__data[0][2]) > 0,
      'view[3..4]=' + offsetBuffer.getChannelData(0)[3] + ',' +
      offsetBuffer.getChannelData(0)[4] + ' live[3..4]=' +
      offsetBuffer.__data[0][3] + ',' + offsetBuffer.__data[0][4]);
  }

  // --- PROP-17: getChannelData hands back the LIVE array --------------------
  // The wrapper used to build a fresh Float32Array and return that, so the
  // documented way of filling an AudioBuffer (`buf.getChannelData(0).set(...)`,
  // `arr[i] = v`) silently wrote into a throw-away copy, and
  // `buf.getChannelData(0) === buf.getChannelData(0)` - true natively - was
  // false: a one-line oracle. The live array is kept and perturbed on READ, the
  // same way page_world_injector.js does it in the MAIN world (B3).
  const first = buffer.getChannelData(0);
  const again = buffer.getChannelData(0);
  h.assert('PROP-17: two reads of one channel answer the same object',
    first === again,
    'getChannelData(0) returned two different objects');
  h.assert('PROP-17: the live array keeps the native shape',
    Object.prototype.toString.call(first) === '[object Float32Array]' &&
    first instanceof RealmFloat32 && first.length === raw.length,
    'length=' + first.length + ' tag=' + Object.prototype.toString.call(first));

  const live = buffer.__data[0];
  first[3] = 0.25;
  h.assert('PROP-17: an element write reaches the real buffer',
    Math.abs(live[3] - 0.25) < 1e-7,
    'the live buffer holds ' + live[3]);
  h.assert('PROP-17: a written sample reads back unchanged',
    Math.abs(first[3] - 0.25) < 1e-7,
    'the written sample read back as ' + first[3]);

  const written = new RealmFloat32([0.1, 0.2, 0.375]);
  first.set(written, 5);
  h.assert('PROP-17: set() writes through to the real buffer',
    Math.abs(live[5] - 0.1) < 1e-7 && Math.abs(live[6] - 0.2) < 1e-7 && Math.abs(live[7] - 0.375) < 1e-7,
    'live[5..7]=' + [live[5], live[6], live[7]].join(','));
  h.assert('PROP-17: a set() range reads back unchanged too',
    Math.abs(first[5] - 0.1) < 1e-7 && Math.abs(first[6] - 0.2) < 1e-7 && Math.abs(first[7] - 0.375) < 1e-7,
    'view[5..7]=' + [first[5], first[6], first[7]].join(','));

  // Everything that is not an element read still answers the SAME noised samples
  // as the element reads, so a snapshot-based method cannot disagree with a
  // direct index.
  const viaSnapshot: any[] = Array.from(first);
  h.assert('PROP-17: the array-shaped reads agree with the element reads',
    viaSnapshot.every((value, i) => Math.abs(value - first[i]) < 1e-12),
    'Array.from() disagreed with the index reads');
  h.assert('PROP-17: an unwritten sample is still noised',
    Math.abs(viaSnapshot[1] - raw[1]) > 0 && Math.abs(first[2] - raw[2]) > 0,
    'the samples came back un-noised');
  h.assert('PROP-17: copyFromChannel still routes through the same object',
    (() => {
      const dest = new RealmFloat32(2);
      buffer.copyFromChannel(dest, 0, 1);
      return Math.abs(dest[0] - first[1]) < 1e-12 && Math.abs(dest[1] - first[2]) < 1e-12;
    })(),
    'copyFromChannel disagreed with getChannelData');

  // ======================================================================
  // BUG-21 / BUG-22 - channel identity, float32 reads, write tracking
  // ======================================================================
  const strength = 1e-7;
  const table0 = channelTable(SEED, 0, strength);
  const expectedSample = (raw, channel, i) => Math.fround(raw + channelTableCache(channel)[lowbias32(i) & 0xff]);
  const channelTableCache = (() => {
    const cache = new Map();
    return (channel) => {
      if (!cache.has(channel)) cache.set(channel, channelTable(SEED, channel, strength));
      return cache.get(channel);
    };
  })();
  h.assert('BUG-22: the golden channel table matches an independent lowbias32 mix',
    table0[lowbias32(1) & 0xff] === channelTable(SEED, 0, strength)[lowbias32(1) & 0xff]);

  {
    const fresh = makeBuffer();
    const view0 = fresh.getChannelData(0);
    const raw0 = fresh.__data[0];
    h.assert('BUG-22: an untouched read is rounded to float32 like a real Float32Array',
      view0[1] === Math.fround(view0[1]) && view0[1] === expectedSample(raw0[1], 0, 1) &&
      view0[3] === expectedSample(raw0[3], 0, 3),
      'view[1]=' + view0[1] + ' expected=' + expectedSample(raw0[1], 0, 1));
    h.assert('BUG-21: string, numeric and fractional channel keys share one proxy',
      fresh.getChannelData('0') === view0 && fresh.getChannelData(1.5) === fresh.getChannelData(1) &&
      fresh.getChannelData(-0) === view0,
      'getChannelData("0") was a different object');
    h.assert('BUG-22: the view keeps the real constructor and the native values/iterator identity',
      view0.constructor === RealmFloat32 && view0[Symbol.iterator] === view0.values &&
      view0.values === view0.values,
      'constructor=' + view0.constructor + ' valuesSame=' +
      (view0[Symbol.iterator] === view0.values));
    fresh.getChannelData('0')[0] = 0.5;
    h.assert('BUG-21: a write through the string channel key reaches the numeric view',
      fresh.getChannelData(0)[0] === 0.5 && raw0[0] === 0.5,
      'view0[0]=' + fresh.getChannelData(0)[0]);
  }

  {
    // copyWithin(0,0,0) is a no-op: it must reveal no raw samples and leave the
    // noised view byte-identical.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    const raw = buf.__data[0];
    const before = Array.from(view);
    view.copyWithin(0, 0, 0);
    h.assert('BUG-21: a no-op copyWithin reveals no raw samples',
      before.every((value, i) => view[i] === value) &&
      Array.from(view).every((value, i) => value === expectedSample(raw[i], 0, i)),
      'a no-op copyWithin changed the view or exposed raw samples');
  }

  {
    // reverse commits the permuted NOISED samples, not the raw backing store.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    const raw = buf.__data[0];
    const rawBefore = Array.from(raw);
    const before = Array.from(view);
    const returned = view.reverse();
    h.assert('BUG-21: reverse returns the view and exposes the reversed noised samples',
      returned === view && view.length === before.length &&
      view.every((value, i) => value === before[before.length - 1 - i]) &&
      view[0] === before[before.length - 1] && raw[0] === before[before.length - 1],
      'view=' + Array.from(view).join(',') + ' before=' + before.join(','));
    h.assert('BUG-21: reverse never exposes the untouched raw samples',
      rawBefore.some((value, i) => value !== rawBefore[rawBefore.length - 1 - i]) &&
      Array.from(raw).every((value, i) => value === before[before.length - 1 - i]),
      'the backing store still held raw samples after reverse');
  }

  {
    // sort's comparator must see noised values and the result must be sorted.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    const rawBefore: number[] = Array.from(buf.__data[0] as ArrayLike<number>);
    const before: number[] = Array.from(view as ArrayLike<number>);
    const seen: number[] = [];
    const returned = view.sort((a, b) => { seen.push(a, b); return a - b; });
    const sorted = before.slice().sort((a, b) => a - b);
    h.assert('BUG-21: sort operates on noised samples and commits the sorted result',
      returned === view && Array.from(view as ArrayLike<number>).every((value, i) => value === Math.fround(sorted[i])) &&
      seen.every((value) => before.some((x) => x === value)),
      'view=' + Array.from(view as ArrayLike<number>).join(',') + ' expected=' + sorted.join(','));
    h.assert('BUG-21: sort never hands the raw samples to its comparator',
      seen.length > 0 && seen.every((value) => before.includes(value)) &&
      seen.some((value) => !rawBefore.includes(value)),
      'comparator values matched the raw backing store');
  }

  {
    // fill with negative relative bounds marks exactly the native range.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    const raw = buf.__data[0];
    const length = view.length;
    view.fill(0.75, -2);
    h.assert('BUG-21: negative fill bounds write and mark the last two samples',
      view[length - 2] === 0.75 && view[length - 1] === 0.75 &&
      raw[length - 2] === 0.75 && raw[length - 1] === 0.75,
      'tail=' + view[length - 2] + ',' + view[length - 1]);
    h.assert('BUG-21: samples outside a negative fill range stay noised, not raw',
      view[0] === expectedSample(raw[0], 0, 0) && view[0] !== raw[0] &&
      view[length - 3] === expectedSample(raw[length - 3], 0, length - 3),
      'view[0]=' + view[0] + ' raw[0]=' + raw[0]);
    view.fill(0.5, -4, -2);
    h.assert('BUG-21: a fill range with both bounds negative marks only that window',
      view[length - 4] === 0.5 && view[length - 3] === 0.5 &&
      view[length - 2] === 0.75 && view[0] === expectedSample(raw[0], 0, 0),
      'window=' + view.slice(length - 4, length - 1).join(','));
  }

  {
    // copyWithin copies noised source values into the destination range only.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    const raw = buf.__data[0];
    const before = Array.from(view);
    view.copyWithin(1, 0, 3);
    h.assert('BUG-21: copyWithin commits noised source values to the destination only',
      view[1] === before[0] && view[2] === before[1] && view[3] === before[2] &&
      view[0] === before[0] && view[4] === before[4],
      'view=' + Array.from(view).join(',') + ' before=' + before.join(','));
    h.assert('BUG-21: copyWithin leaves untouched samples noised, never raw',
      view[4] === expectedSample(raw[4], 0, 4) && view[5] === expectedSample(raw[5], 0, 5),
      'view[4]=' + view[4] + ' expected=' + expectedSample(raw[4], 0, 4));
  }

  {
    // Cross-realm Float32Array views and native unsigned bounds in both copy
    // directions.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    const raw = buf.__data[0];
    const other = createContext({});
    const crossDest = runInContext('new Float32Array(3)', other);
    buf.copyFromChannel(crossDest, 0, 1);
    h.assert('BUG-21: copyFromChannel accepts a cross-realm Float32Array view',
      crossDest[0] === view[1] && crossDest[1] === view[2] && crossDest[2] === view[3],
      'cross=' + Array.from(crossDest).join(',') + ' view=' + view.slice(1, 4).join(','));
    const negDest = runInContext('new Float32Array([9, 9])', other);
    let negThrew = null;
    try { buf.copyFromChannel(negDest, 0, -1); } catch (e) { negThrew = e && e.name; }
    h.assert('BUG-21: a negative copyFromChannel offset copies nothing and does not throw',
      negThrew === null && negDest[0] === 9 && negDest[1] === 9,
      'threw=' + negThrew + ' dest=' + Array.from(negDest).join(','));
    const pastDest = new RealmFloat32([8, 8]);
    buf.copyFromChannel(pastDest, 0, 999);
    h.assert('BUG-21: a start past the end of the channel copies nothing',
      pastDest[0] === 8 && pastDest[1] === 8,
      'dest=' + Array.from(pastDest).join(','));

    const crossSource = runInContext('new Float32Array([0.1, 0.2])', other);
    buf.copyToChannel(crossSource, 0, 2);
    h.assert('BUG-21: copyToChannel accepts a cross-realm source and writes through',
      raw[2] === Math.fround(0.1) && raw[3] === Math.fround(0.2) &&
      view[2] === Math.fround(0.1) && view[3] === Math.fround(0.2),
      'raw[2..3]=' + raw[2] + ',' + raw[3]);
    let longThrew = null;
    try { buf.copyToChannel(new RealmFloat32([0.3, 0.4, 0.5, 0.6]), 0, 6); } catch (e) { longThrew = e && e.name; }
    h.assert('BUG-21: a long source at a late offset is truncated instead of throwing RangeError',
      longThrew === null && raw[6] === Math.fround(0.3) && raw[7] === Math.fround(0.4) &&
      view[6] === Math.fround(0.3) && view[7] === Math.fround(0.4),
      'threw=' + longThrew + ' raw[6..7]=' + raw[6] + ',' + raw[7]);
    let farThrew = null;
    try { buf.copyToChannel(new RealmFloat32([0.9]), 0, 100); } catch (e) { farThrew = e && e.name; }
    let negWriteThrew = null;
    try { buf.copyToChannel(new RealmFloat32([0.9]), 0, -1); } catch (e) { negWriteThrew = e && e.name; }
    h.assert('BUG-21: copyToChannel past the end or at a negative offset is a no-op success',
      farThrew === null && negWriteThrew === null && raw[0] !== 0.9,
      'far=' + farThrew + ' negative=' + negWriteThrew);
  }

  {
    // Object.defineProperty writes are tracked like element writes.
    const buf = makeBuffer();
    const view = buf.getChannelData(0);
    Object.defineProperty(view, 2, { value: 0.625, writable: true, enumerable: true, configurable: true });
    h.assert('BUG-21: a defined element value reads back exactly and neighbours stay noised',
      view[2] === 0.625 && view[1] === expectedSample(buf.__data[0][1], 0, 1),
      'view[2]=' + view[2] + ' view[1]=' + view[1]);
  }

  // ======================================================================
  // FEAT-02 - analyser frequency and time-domain noise, golden vectors
  // ======================================================================
  {
    const analyser = runInContext('new AnalyserNode()', sandbox);
    const floatFreq = new RealmFloat32(12);
    const byteFreq = new RealmFloat32(12);
    const floatTime = new RealmFloat32(12);
    const byteTime = new RealmFloat32(12);
    runInContext('globalThis.__audioCounts = []; globalThis.ssStatsTracker = ' +
      '{ increment: function (name) { globalThis.__audioCounts.push(name); } };', sandbox);
    analyser.getFloatFrequencyData(floatFreq);
    analyser.getByteFrequencyData(byteFreq);
    analyser.getFloatTimeDomainData(floatTime);
    analyser.getByteTimeDomainData(byteTime);
    const counts = runInContext('globalThis.__audioCounts.slice()', sandbox);
    h.assert('FEAT-02: every analyser read bumps audioCalls',
      counts.filter((name) => name === 'audioCalls').length === 4,
      JSON.stringify(counts));

    const fFreqTable = noiseTable(SEED + ':audio:float:', strength);
    const fByteTable = noiseTable(SEED + ':audio:byte:', 1.5);
    const tFloatTable = noiseTable(SEED + ':audio:timefloat:', strength);
    const tByteTable = noiseTable(SEED + ':audio:timebyte:', 1.5);
    const expectFFreq = Array.from({ length: 12 }, (_, i) =>
      Math.fround(-60 + i * 0.5 + fFreqTable[lowbias32(i) & 0xff]));
    const expectByteFreq = Array.from({ length: 12 }, (_, i) => {
      const step = Math.round(fByteTable[lowbias32(i) & 0xff]);
      const next = ((i * 7) % 256) + step;
      return Math.fround(next < 0 ? 0 : (next > 255 ? 255 : next));
    });
    const expectFloatTime = Array.from({ length: 12 }, (_, i) => {
      const next = 0.5 + tFloatTable[lowbias32(i) & 0xff];
      return Math.fround(next > 1 ? 1 : (next < -1 ? -1 : next));
    });
    const byteSamples = [0, 1, 127, 128, 254, 255, 128, 64];
    const expectByteTime = Array.from({ length: 12 }, (_, i) => {
      const next = byteSamples[i % 8] + Math.round(tByteTable[lowbias32(i) & 0xff]);
      return Math.fround(next < 0 ? 0 : (next > 255 ? 255 : next));
    });
    h.assert('FEAT-02: frequency-domain float/byte analyser vectors match the shared tables',
      Array.from(floatFreq as ArrayLike<number>).every((v, i) => v === expectFFreq[i]) &&
      Array.from(byteFreq as ArrayLike<number>).every((v, i) => v === expectByteFreq[i]),
      'float=' + Array.from(floatFreq as ArrayLike<number>).join(',') + ' byte=' + Array.from(byteFreq as ArrayLike<number>).join(','));
    h.assert('FEAT-02: time-domain float/byte analyser vectors match the shared tables',
      Array.from(floatTime as ArrayLike<number>).every((v, i) => v === expectFloatTime[i]) &&
      Array.from(byteTime as ArrayLike<number>).every((v, i) => v === expectByteTime[i]),
      'float=' + Array.from(floatTime as ArrayLike<number>).join(',') + ' byte=' + Array.from(byteTime as ArrayLike<number>).join(','));
    h.assert('FEAT-02: time-domain outputs stay inside the native float and byte ranges',
      Array.from(floatTime as ArrayLike<number>).every((v) => v >= -1 && v <= 1 && v === Math.fround(v)) &&
      Array.from(byteTime as ArrayLike<number>).every((v) => v >= 0 && v <= 255 && Math.floor(v) === v),
      'float=' + Array.from(floatTime as ArrayLike<number>).join(',') + ' byte=' + Array.from(byteTime as ArrayLike<number>).join(','));

    // Clamp edges: a float time sample at 1 stays <= 1 and a byte at 255 stays <= 255.
    const edgeFloat = new RealmFloat32(8);
    for (let i = 0; i < 8; i++) edgeFloat[i] = 1;
    const edgeByte = new RealmFloat32(8);
    for (let i = 0; i < 8; i++) edgeByte[i] = 255;
    analyser.getFloatTimeDomainData(edgeFloat);
    analyser.getByteTimeDomainData(edgeByte);
    h.assert('FEAT-02: time-domain noise clamps at the native bounds',
      Array.from(edgeFloat as ArrayLike<number>).every((v) => v >= -1 && v <= 1) &&
      Array.from(edgeByte as ArrayLike<number>).every((v) => v >= 0 && v <= 255),
      'float=' + Array.from(edgeFloat as ArrayLike<number>).join(',') + ' byte=' + Array.from(edgeByte as ArrayLike<number>).join(','));

    const shape = runInContext(`(function () {
      var p = AnalyserNode.prototype;
      return {
        floatTimeName: p.getFloatTimeDomainData.name,
        floatTimeLength: p.getFloatTimeDomainData.length,
        byteTimeName: p.getByteTimeDomainData.name,
        byteTimeLength: p.getByteTimeDomainData.length,
        floatTimeStable: p.getFloatTimeDomainData === p.getFloatTimeDomainData
      };
    })()`, sandbox);
    h.assert('FEAT-02: the analyser wrappers keep native names, arity and identity',
      shape.floatTimeName === 'getFloatTimeDomainData' && shape.floatTimeLength === 1 &&
      shape.byteTimeName === 'getByteTimeDomainData' && shape.byteTimeLength === 1 &&
      shape.floatTimeStable === true,
      JSON.stringify(shape));
  }

}
