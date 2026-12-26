export type {};
// ShapeShift - shared local rotation fallback.
//
// B04/I01: the popup and Options page used to carry separate copies of the
// dead-worker fallback. Both removed salts and reloaded tabs without advancing
// the salt generation, so a tab restored from bfcache could keep the old seed,
// and per-origin keys were simply deleted (falling back to a stale derived
// salt). This helper writes fresh salts, bumps the generation and advances the
// rotation metadata. It is only used when the background channel is truly dead.

async function rotationSaltKeys (): Promise<string[]> {
  const data = await chrome.storage.local.get(null);
  const keys: string[] = ['ss_salt'];
  Object.keys(data || {}).forEach(function (key) {
    if (key.indexOf('ss_salt:') === 0 && keys.indexOf(key) === -1) keys.push(key);
  });
  return keys;
}

function rotationNewSaltHex (): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

async function applyLocalRotationState (): Promise<void> {
  const data = await chrome.storage.local.get(null);
  const keys = await rotationSaltKeys();
  const writes: Record<string, unknown> = {};
  keys.forEach(function (key) { writes[key] = rotationNewSaltHex(); });
  const currentGeneration = Number(data && data.ss_salt_generation);
  writes.ss_salt_generation = (Number.isFinite(currentGeneration) && currentGeneration > 0 ? Math.floor(currentGeneration) : 0) + 1;
  const currentInfo: Record<string, any> = data && data.ss_rotation_info && typeof data.ss_rotation_info === 'object' && !Array.isArray(data.ss_rotation_info)
    ? Object.assign({}, data.ss_rotation_info)
    : {};
  currentInfo.lastRotation = new Date().toISOString();
  currentInfo.rotationCount = (Number(currentInfo.rotationCount) || 0) + 1;
  writes.ss_rotation_info = currentInfo;
  await chrome.storage.local.set(writes);
}

// Reload http(s) tabs with bounded parallelism. Callers pass the same filtered
// list they used before; reload failures are counted as not reloaded.
async function reloadTabsBounded (tabs: Array<Record<string, any>>, limit = 6): Promise<number> {
  let index = 0;
  let reloaded = 0;
  async function lane (): Promise<void> {
    while (index < tabs.length) {
      const tab = tabs[index++];
      if (!tab || !/^https?:/i.test(tab.url || '')) continue;
      if (await (globalThis as any).reloadTab(tab.id)) reloaded++;
    }
  }
  const lanes: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, tabs.length); i++) lanes.push(lane());
  await Promise.all(lanes);
  return reloaded;
}
