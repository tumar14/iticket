import { FareError } from './fare.js';

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const FARE_STATUS = { NO_FARE_RULE: 422, WRONG_DIRECTION: 422, UNKNOWN_STOP: 422, SAME_STOP: 422, UNDERPAID: 422 };

export function errorHandler(err, _req, res, _next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.code, message: err.message });
  }
  if (err instanceof FareError) {
    return res.status(FARE_STATUS[err.code] ?? 400).json({ error: err.code, message: err.message });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'BAD_JSON', message: 'Request body is not valid JSON' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'TOO_LARGE', message: 'That file is too large' });
  }
  console.error(err);
  res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong' });
}
