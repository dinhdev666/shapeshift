// ShapeShift - the AudioBuffer/AudioContext fake the GAP-08 suites share.
//
// `scripts/tests/audio.ts` (the ISOLATED hook) and
// `scripts/tests/hooks-detection.ts` (the MAIN-world mirror) both have to prove
// the same native contract: the IDL arities are 1 / 2 / 2 and the natives
// VALIDATE, so `getChannelData()` with no argument and a destination that is not
// a Float32Array both throw TypeError. A stub that accepted either would make the
// hook's own error contract untestable, so the two copies had to stay identical -
// only the initial samples differ, which is why they are a parameter.
//
// The GAP-08 ASSERTIONS stay in the suites: audio.ts pins the strict form
// (`(caught(...) || {}).name === 'TypeError'`) and hooks-detection.ts pins the
// reported-value form, and unifying those would weaken one of them.

/**
 * Build an AudioBuffer constructor whose two channels start as copies of
 * `samples`.
 * @param {ArrayLike<number>} samples - Initial channel contents.
 * @returns {Function} AudioBuffer stub with the native arities and TypeErrors.
 */
export function makeAudioBufferCtor (samples) {
  function AudioBuffer () {
    this.__data = [new Float32Array(samples), new Float32Array(samples.length)];
  }
  // Native arities and native validation: the hook has to preserve both, so the
  // stubs have to model both.
  AudioBuffer.prototype.getChannelData = function (channel) {
    if (arguments.length === 0) throw new TypeError('getChannelData: 1 argument required');
    return this.__data[channel || 0];
  };
  AudioBuffer.prototype.copyFromChannel = function (destination, channelNumber, startInChannel) {
    if (arguments.length < 2) throw new TypeError('copyFromChannel: 2 arguments required');
    if (!(destination instanceof Float32Array)) {
      throw new TypeError('copyFromChannel: destination is not a Float32Array');
    }
    const source = this.__data[channelNumber || 0];
    const start = startInChannel | 0;
    const count = Math.min(destination.length, source.length - start);
    for (let i = 0; i < count; i++) destination[i] = source[start + i];
  };
  AudioBuffer.prototype.copyToChannel = function (source, channelNumber, startInChannel) {
    if (arguments.length < 2) throw new TypeError('copyToChannel: 2 arguments required');
    this.__data[channelNumber || 0].set(source, startInChannel | 0);
  };
  return AudioBuffer;
}

/**
 * Build an AudioContext constructor whose `createBuffer` hands back a zeroed
 * two-channel buffer.
 * @returns {Function} AudioContext stub.
 */
export function makeAudioContextCtor () {
  const AudioBuffer = makeAudioBufferCtor([]);
  function AudioContext () {}
  AudioContext.prototype.createBuffer = function (_channels, length) {
    const buffer = new AudioBuffer();
    buffer.__data = [new Float32Array(length), new Float32Array(length)];
    return buffer;
  };
  return AudioContext;
}

/**
 * Run `fn` and report the throw instead of propagating it.
 * @param {Function} fn - Call to probe.
 * @returns {object|null} The thrown error, or null when `fn` returned.
 */
export function caught (fn) {
  try { fn(); return null; } catch (e) { return e; }
}