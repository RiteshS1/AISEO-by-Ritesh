const DEFAULT_PATH = '/dashboard';
const BASE = 'http://internal.invalid';

/** Returns `value` only if it is a path on this site; otherwise the dashboard. */
export function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/')) return DEFAULT_PATH;
  try {
    const url = new URL(value, BASE);
    const path = `${url.pathname}${url.search}${url.hash}`;
    // Dot segments can normalise to `//host`, which browsers treat as another origin.
    if (url.origin !== BASE || path.startsWith('//')) return DEFAULT_PATH;
    return path;
  } catch {
    return DEFAULT_PATH;
  }
}
