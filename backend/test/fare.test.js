import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteFare, freeSeatIds, computeChange, FareError } from '../src/fare.js';

// Illustrative test data only: not verified official fares or distances.
const stops = [
  { stopId: 1, sequence: 1, distanceFromStartM: 0 },       // Mbabane
  { stopId: 2, sequence: 2, distanceFromStartM: 35000 },   // Manzini
  { stopId: 3, sequence: 3, distanceFromStartM: 40000 },   // Matsapha
  { stopId: 4, sequence: 4, distanceFromStartM: 80000 },   // Bhunya
  { stopId: 5, sequence: 5, distanceFromStartM: 120000 },  // Nhlangano
];
const d = (s) => new Date(s);
const fareRules = [
  { id: 10, stopAId: 1, stopBId: 2, amountCents: 2500, effectiveFrom: d('2026-01-01'), effectiveTo: null },
  { id: 11, stopAId: 1, stopBId: 5, amountCents: 10000, effectiveFrom: d('2026-01-01'), effectiveTo: d('2026-06-01') },
  { id: 12, stopAId: 1, stopBId: 5, amountCents: 11000, effectiveFrom: d('2026-06-01'), effectiveTo: null },
  { id: 13, stopAId: 2, stopBId: 5, amountCents: 7500, effectiveFrom: d('2026-01-01'), effectiveTo: null },
];
const at = d('2026-12-02');

const quote = (over) => quoteFare({ stops, direction: 'outbound', fareRules, at, boardStopId: 1, alightStopId: 2, ...over });

test('quote uses the fare table, not distance', () => {
  const q = quote({ alightStopId: 5 });
  assert.equal(q.amountCents, 11000);
  assert.equal(q.fareRuleId, 12);
  assert.equal(q.distanceM, 120000);
  assert.deepEqual([q.boardPos, q.alightPos], [0, 4]);
});

test('rule in force at the given time is chosen', () => {
  assert.equal(quote({ alightStopId: 5, at: d('2026-03-01') }).amountCents, 10000);
});

test('inbound trip uses the same rule and reversed positions', () => {
  const q = quote({ direction: 'inbound', boardStopId: 5, alightStopId: 2 });
  assert.equal(q.amountCents, 7500);
  assert.deepEqual([q.boardPos, q.alightPos], [0, 3]);
  assert.equal(q.distanceM, 85000);
});

test('rejects same stop, unknown stop, wrong direction and missing fare', () => {
  assert.throws(() => quote({ alightStopId: 1 }), { code: 'SAME_STOP' });
  assert.throws(() => quote({ alightStopId: 99 }), { code: 'UNKNOWN_STOP' });
  assert.throws(() => quote({ boardStopId: 5, alightStopId: 2 }), { code: 'WRONG_DIRECTION' });
  assert.throws(() => quote({ alightStopId: 3 }), { code: 'NO_FARE_RULE' });
  assert.throws(() => quote({ direction: 'sideways' }), { code: 'BAD_DIRECTION' });
  assert.throws(() => quote({ alightStopId: 3 }), FareError);
});

test('a seat is reusable once the earlier passenger alights', () => {
  const tickets = [{ seatId: 5, boardPos: 0, alightPos: 1, status: 'issued' }];
  assert.deepEqual(freeSeatIds({ seatIds: [5, 6], tickets, boardPos: 1, alightPos: 4 }), [5, 6]);
  assert.deepEqual(freeSeatIds({ seatIds: [5, 6], tickets, boardPos: 0, alightPos: 2 }), [6]);
});

test('cancelled tickets and standing passengers do not hold seats', () => {
  const tickets = [
    { seatId: 5, boardPos: 0, alightPos: 4, status: 'cancelled' },
    { seatId: null, boardPos: 0, alightPos: 4, status: 'issued' },
  ];
  assert.deepEqual(freeSeatIds({ seatIds: [5], tickets, boardPos: 0, alightPos: 4 }), [5]);
});

test('change is computed in whole cents', () => {
  assert.deepEqual(computeChange({ dueCents: 7500, tenderedCents: 10000 }), {
    amountCents: 7500,
    tenderedCents: 10000,
    changeCents: 2500,
  });
  assert.throws(() => computeChange({ dueCents: 7500, tenderedCents: 5000 }), { code: 'UNDERPAID' });
  assert.throws(() => computeChange({ dueCents: 75.5, tenderedCents: 100 }), { code: 'BAD_AMOUNT' });
});
