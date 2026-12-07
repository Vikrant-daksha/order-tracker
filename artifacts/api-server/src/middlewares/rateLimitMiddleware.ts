import { Request, Response, NextFunction } from "express";

export interface RateLimitOptions {
  windowMs?: number; // Time window in milliseconds (default: 60,000 ms = 1 minute)
  max?: number;      // Max allowed requests per window (default: 20)
  message?: string;  // Error message returned on 429
}

/**
 * Creates an in-memory rate limiting middleware per client IP.
 * - Enforces a maximum number of requests per sliding time window.
 * - Sets standard RateLimit headers (RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After).
 * - Periodically purges stale IP entries to prevent memory leaks.
 */
export function createRateLimiter(options?: RateLimitOptions) {
  const windowMs = options?.windowMs ?? 60 * 1000;
  const max = options?.max ?? 20;
  const message =
    options?.message ?? "Too many requests. Please try again in a minute.";

  const store = new Map<string, { count: number; resetTime: number }>();
  let requestsSinceSweep = 0;

  // Sweep expired entries lazily inside requests (Cloudflare Workers forbids global setInterval)
  const purgeExpired = (now: number) => {
    for (const [ip, entry] of store.entries()) {
      if (now > entry.resetTime) {
        store.delete(ip);
      }
    }
  };

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    requestsSinceSweep++;
    if (requestsSinceSweep >= 100 || store.size > 1000) {
      requestsSinceSweep = 0;
      purgeExpired(now);
    }

    // Resolve client IP (respecting proxies like Cloudflare / Vercel / Nginx)
    const cfIp = req.headers["cf-connecting-ip"];
    const forwarded = req.headers["x-forwarded-for"];
    const ip =
      (typeof cfIp === "string" ? cfIp.trim() : undefined) ||
      (typeof forwarded === "string"
        ? forwarded.split(",")[0].trim()
        : undefined) ||
      req.ip ||
      req.socket?.remoteAddress ||
      "unknown-ip";

    let record = store.get(ip);

    if (!record || now > record.resetTime) {
      // Start a new window
      record = { count: 1, resetTime: now + windowMs };
      store.set(ip, record);
    } else {
      record.count++;
    }

    const remaining = Math.max(0, max - record.count);
    const resetInSeconds = Math.ceil((record.resetTime - now) / 1000);

    // Standard rate limit response headers
    res.setHeader("RateLimit-Limit", max);
    res.setHeader("RateLimit-Remaining", remaining);
    res.setHeader("RateLimit-Reset", resetInSeconds);

    if (record.count > max) {
      res.setHeader("Retry-After", resetInSeconds);
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds: resetInSeconds,
      });
    }

    return next();
  };
}

/** Pre-configured 20 req/min rate limiter for sensitive authentication endpoints */
export const authRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: "Too many attempts from this IP. Please try again after a minute.",
});

