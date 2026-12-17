/**
 * Best-effort, per-instance fixed-window limiter. State is in memory, so it
 * resets on cold starts and is not shared between instances. It stops casual
 * scripting; a hard limit belongs in the platform firewall.
 */
type Window = { count: number; resetAt: number };

const windows = new Map<string, Window>();
const MAX_TRACKED_KEYS = 10_000;

function clientIp(request: Request): string {
  return (
    request.headers.get('x-real-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

/** Returns seconds until retry if the caller is over the limit, otherwise null. */
export function rateLimit(
  request: Request,
  scope: string,
  limit: number,
  windowMs: number
): number | null {
  const now = Date.now();
  if (windows.size >= MAX_TRACKED_KEYS) {
    for (const [key, w] of windows) if (w.resetAt <= now) windows.delete(key);
    if (windows.size >= MAX_TRACKED_KEYS) windows.clear();
  }

  const key = `${scope}:${clientIp(request)}`;
  const current = windows.get(key);
  if (!current || current.resetAt <= now) {
    windows.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  if (current.count >= limit) return Math.ceil((current.resetAt - now) / 1000);
  current.count += 1;
  return null;
}

export function tooManyRequests(retryAfterSeconds: number): Response {
  return Response.json(
    { error: 'Too many requests. Please try again in a few minutes.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
  );
}
