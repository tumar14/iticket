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

export function int(value, field, { min, max }) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw bad(field, `must be a whole number from ${min} to ${max}`);
  return value;
}

export function number(value, field, { min, max }) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw bad(field, `must be a number from ${min} to ${max}`);
  return value;
}

export function optionalNumber(value, field, range) {
  return value == null ? null : number(value, field, range);
}

export function optionalDate(value, field) {
  if (value == null) return null;
  const d = typeof value === 'string' ? new Date(value) : null;
  if (!d || Number.isNaN(d.getTime())) throw bad(field, 'must be an ISO date-time');
  return d;
}

export function password(value, field) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 200) throw bad(field, 'must be 10 to 200 characters');
  return value;
}

export function optionalEmail(value, field) {
  const t = text(value, field, { max: 200 });
  if (t != null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) throw bad(field, 'must be an email address');
  return t;
}

export function body(req) {
  if (req.body == null || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new HttpError(400, 'BAD_INPUT', 'JSON object body required');
  }
  return req.body;
}
