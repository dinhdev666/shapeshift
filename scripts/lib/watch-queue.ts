// ShapeShift - the serialized rebuild queue behind `pnpm run dev`.
//
// The watcher used to spawn one `scripts/build.ts` per debounced event with no
// record of a build already running. Two edits a few hundred milliseconds
// apart overlapped: the second build deleted and rewrote `build/`/`dist/` while
// the first was still reading or copying them, and either result could be the
// last one on disk. The queue here (BUG-46) owns the one child at a time:
// events arriving during a build set `dirty`, and the build is started again
// once the current one settles.
//
// It is a pure scheduler with no filesystem or child-process imports, so the
// ordering can be unit-tested without spawning a build.

/** Runtime directories the dev watcher rebuilds on a change (BUG-46: includes ui). */
export const RUNTIME_WATCH_DIRS = [
  'core',
  'content',
  'background',
  'popup',
  'options',
  'ui',
  'images',
  '_locales'
];

/**
 * Create a debounced, single-flight rebuild queue.
 * @param {() => Promise<unknown>} runBuild - one build, resolving when it ends.
 * @param {{ debounceMs?: number, onSettled?: (result: { ok: boolean, value?: unknown, error?: any }) => void }} [options]
 * @returns {{ schedule: () => void, close: () => void, readonly state: { running: boolean, dirty: boolean, closed: boolean } }}
 */
export function createRebuildQueue (
  runBuild: () => Promise<unknown>,
  options: { debounceMs?: number, onSettled?: (result: { ok: boolean, value?: unknown, error?: any }) => void } = {}
) {
  const debounceMs = typeof options.debounceMs === 'number' ? options.debounceMs : 300;
  const onSettled = typeof options.onSettled === 'function' ? options.onSettled : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let dirty = false;
  let closed = false;

  function clearTimer () {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function arm () {
    clearTimer();
    timer = setTimeout(pump, debounceMs);
  }

  function pump () {
    timer = null;
    if (closed || running || !dirty) return;
    dirty = false;
    running = true;
    Promise.resolve()
      .then(runBuild)
      .then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error })
      )
      .then((result) => {
        running = false;
        if (onSettled) onSettled(result);
        if (!closed && dirty) arm();
      });
  }

  function schedule () {
    if (closed) return;
    dirty = true;
    // While a child is running there is nothing to debounce: the completion
    // handler sees `dirty` and arms exactly one follow-up build.
    if (!running) arm();
  }

  function close () {
    closed = true;
    dirty = false;
    clearTimer();
  }

  return {
    schedule,
    close,
    get state () {
      return { running, dirty, closed };
    }
  };
}
