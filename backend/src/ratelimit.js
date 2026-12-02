import { HttpError } from './errors.js';

// Fixed-window limiter per client IP. In-memory, so it is per process.
export function rateLimit(max, windowMs) {
  const hits = new Map();
  const sweep = setInterval(() => hits.clear(), windowMs);
  sweep.unref();
  return (req, _res, next) => {
    const key = req.ip;
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    next(n > max ? new HttpError(429, 'RATE_LIMITED', 'Too many requests, slow down') : undefined);
  };
}
