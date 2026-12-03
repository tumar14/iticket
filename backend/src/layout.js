// Seat layouts are "A+B": A seats, an aisle, then B seats, per row. Seats are numbered front to back, left to right,
// and the last row may be partly filled. A row/col grid (aisle = the unused column) is all the apps need to draw the bus.
export const DEFAULT_LAYOUT = '2+2';
export const LAYOUTS = ['1+1', '2+1', '1+2', '2+2', '3+2', '2+3', '3+3'];

export function parseLayout(pattern) {
  const m = /^([1-4])\+([1-4])$/.exec(pattern ?? '');
  if (!m) throw new Error('layout must look like 2+2 (seats left of the aisle, then right of it, each 1 to 4)');
  return { left: Number(m[1]), right: Number(m[2]) };
}

export function layoutColumns(pattern) {
  const { left, right } = parseLayout(pattern);
  return left + right + 1;
}

export function seatLayout(seatCount, pattern = DEFAULT_LAYOUT) {
  const { left, right } = parseLayout(pattern);
  const perRow = left + right;
  return Array.from({ length: seatCount }, (_, i) => {
    const pos = i % perRow;
    return { seatNumber: i + 1, row: Math.floor(i / perRow) + 1, col: pos < left ? pos + 1 : pos + 2 };
  });
}

// Hand-drawn seat plans: a seat is a (row, col) cell. Anything not a seat is floor, so aisles are just empty cells.
export const GRID_LIMITS = { rows: 40, cols: 9, seats: 120 };

export function gridColumns(seats) {
  return Math.max(1, ...seats.map((s) => s.col));
}

export function readingOrder(seats) {
  return [...seats].sort((a, b) => a.row - b.row || a.col - b.col);
}
