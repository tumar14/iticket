import { HttpError } from './errors.js';

const bad = (field, why) => new HttpError(400, 'BAD_INPUT', `${field}: ${why}`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function id(value, field) {
  const n = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n <= 0) throw bad(field, 'must be a positive whole number');
  return n;
}

export function optionalId(value, field) {
  return value == null ? null : id(value, field);
}

export function cents(value, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000) throw bad(field, 'must be whole cents');
  return value;
}

export function uuid(value, field) {
  if (typeof value !== 'string' || !UUID.test(value)) throw bad(field, 'must be a UUID');
  return value.toLowerCase();
}

export function text(value, field, { max = 100, required = false } = {}) {
  if (value == null || value === '') {
    if (required) throw bad(field, 'is required');
    return null;
  }
  if (typeof value !== 'string' || value.length > max) throw bad(field, `must be text up to ${max} characters`);
  return value.trim();
}

export function oneOf(value, field, allowed) {
  if (!allowed.includes(value)) throw bad(field, `must be one of ${allowed.join(', ')}`);
  return value;
}

export function body(req) {
  if (req.body == null || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new HttpError(400, 'BAD_INPUT', 'JSON object body required');
  }
  return req.body;
}
