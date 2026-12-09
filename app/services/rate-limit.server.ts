interface Bucket {
  timestamps: number[];
}

const buckets = new Map<string, Bucket>();
let lastCleanupAt = 0;

/**
 * Simple in-memory sliding-window rate limiter for storefront verification endpoints.
 */
export function checkRateLimit(
  key: string,
  limit = 30,
  windowMs = 60_000,
  now = Date.now(),
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  if (now - lastCleanupAt > windowMs) {
    lastCleanupAt = now;
    for (const [k, bucket] of buckets.entries()) {
      const fresh = bucket.timestamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) {
        buckets.delete(k);
      } else {
        bucket.timestamps = fresh;
      }
    }
  }

  const bucket = buckets.get(key) ?? { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs);

  if (bucket.timestamps.length >= limit) {
    const oldest = bucket.timestamps[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - now) / 1000),
    );
    buckets.set(key, bucket);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  bucket.timestamps.push(now);
  buckets.set(key, bucket);
  return {
    allowed: true,
    remaining: Math.max(0, limit - bucket.timestamps.length),
    retryAfterSeconds: 0,
  };
}

export function getClientIp(request: Request): string {
  const shopify = request.headers.get("x-shopify-client-ip")?.trim();
  if (shopify) return shopify;
  const fly = request.headers.get("fly-client-ip")?.trim();
  if (fly) return fly;
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (cloudflare) return cloudflare;
  return "unknown";
}

export function resetRateLimitBuckets(): void {
  buckets.clear();
  lastCleanupAt = 0;
}
