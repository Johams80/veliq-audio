/** Tiny guarded localStorage helpers (storage can be absent or throw in some contexts). */
const PREFIX = `veliq:v1:`;

/** Only touch Web Storage in a window context (Node's experimental global localStorage warns when unconfigured). */
function storage(): Storage | undefined {
  return typeof window === 'undefined' ? undefined : window.localStorage;
}

export function loadPersisted<T>(key: string, fallback: T): T {
  try {
    const raw = storage()?.getItem(PREFIX + key);
    return raw ? ({ ...fallback, ...(JSON.parse(raw) as Partial<T>) } as T) : fallback;
  } catch {
    return fallback;
  }
}

export function savePersisted(key: string, value: unknown): void {
  try {
    storage()?.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage unavailable: preferences stay in memory for this session */
  }
}
