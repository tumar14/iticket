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

// A list of distinct ids, for example the conductors of a bus. Missing means none.
export function idList(value, field, { max }) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) throw bad(field, `must be a list of up to ${max} ids`);
  const ids = value.map((x, i) => id(x, `${field}[${i}]`));
  if (new Set(ids).size !== ids.length) throw bad(field, 'must not repeat a person');
  return ids;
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

// A calendar date (YYYY-MM-DD), not in the future and not older than maxDaysAgo.
export function pastDate(value, field, maxDaysAgo = 90) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw bad(field, 'must be a date like 2026-12-03');
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw bad(field, 'is not a real date');
  const now = Date.now();
  if (d.getTime() > now + 86_400_000) throw bad(field, 'cannot be in the future');
  if (d.getTime() < now - maxDaysAgo * 86_400_000) throw bad(field, `cannot be more than ${maxDaysAgo} days ago`);
  return value;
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

export function optionalYear(value, field) {
  if (value == null || value === '') return null;
  return int(value, field, { min: 1950, max: new Date().getUTCFullYear() + 1 });
}

// Seat plan: [{ row, col, seatNumber? }]. seatNumber names an existing seat; without it the seat is new.
export function seatGrid(value, field, { rows, cols, seats }) {
  if (!Array.isArray(value) || value.length < 1 || value.length > seats) throw bad(field, `provide 1 to ${seats} seats`);
  const taken = new Set();
  const numbers = new Set();
  return value.map((s, i) => {
    const row = int(s?.row, `${field}[${i}].row`, { min: 1, max: rows });
    const col = int(s?.col, `${field}[${i}].col`, { min: 1, max: cols });
    if (taken.has(`${row},${col}`)) throw bad(field, `two seats share row ${row}, column ${col}`);
    taken.add(`${row},${col}`);
    let seatNumber = null;
    if (s.seatNumber != null) {
      seatNumber = int(s.seatNumber, `${field}[${i}].seatNumber`, { min: 1, max: 1_000_000 });
      if (numbers.has(seatNumber)) throw bad(field, `seat ${seatNumber} appears twice`);
      numbers.add(seatNumber);
    }
    return { row, col, seatNumber };
  });
}
