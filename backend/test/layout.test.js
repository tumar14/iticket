import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLayout, layoutColumns, seatLayout, LAYOUTS } from '../src/layout.js';

test('2+2 puts the aisle in column 3 and numbers seats front to back, left to right', () => {
  const seats = seatLayout(6, '2+2');
  assert.deepEqual(seats.map((s) => [s.seatNumber, s.row, s.col]), [
    [1, 1, 1], [2, 1, 2], [3, 1, 4], [4, 1, 5],
    [5, 2, 1], [6, 2, 2],
  ]);
  assert.equal(layoutColumns('2+2'), 5);
});

test('other patterns: 2+1 uses columns 1,2 and 4; 3+2 has six columns', () => {
  assert.deepEqual(seatLayout(4, '2+1').map((s) => [s.row, s.col]), [[1, 1], [1, 2], [1, 4], [2, 1]]);
  assert.equal(layoutColumns('3+2'), 6);
  assert.deepEqual(seatLayout(5, '3+2').map((s) => s.col), [1, 2, 3, 5, 6]);
});

test('a 15-seater and a 65-seater lay out without overlaps or the aisle column', () => {
  for (const [count, pattern] of [[15, '1+2'], [15, '2+2'], [65, '2+2'], [65, '3+2']]) {
    const seats = seatLayout(count, pattern);
    assert.equal(seats.length, count);
    const cells = new Set(seats.map((s) => `${s.row},${s.col}`));
    assert.equal(cells.size, count);
    const { left } = parseLayout(pattern);
    assert.ok(seats.every((s) => s.col !== left + 1 && s.col >= 1 && s.col <= layoutColumns(pattern)));
    assert.deepEqual(seats.map((s) => s.seatNumber), Array.from({ length: count }, (_, i) => i + 1));
  }
});

test('invalid patterns are refused and every offered layout parses', () => {
  for (const bad of ['', '22', '0+2', '5+2', '2+2+2', 'a+b', null, undefined]) {
    assert.throws(() => parseLayout(bad), /layout must look like/, String(bad));
  }
  for (const p of LAYOUTS) assert.doesNotThrow(() => parseLayout(p));
});
