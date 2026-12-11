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

  const sandbox: Record<string, any> = {
    AudioBuffer, AudioContext,
    console: { log: () => {}, error: () => {}, warn: () => {} },
    Math, Object, Array, Number, String, JSON, Error, TypeError, Float32Array,
    Infinity, NaN, setTimeout, clearTimeout, queueMicrotask
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  return sandbox;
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
}
