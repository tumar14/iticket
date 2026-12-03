// Seat-plan editor. The bus is a grid of rows; each cell is a seat or an empty space, and an aisle is simply a column of
// empty spaces. Click a seat to take it out of its row, click a space to put a seat there, add or copy rows, widen the bus.
window.SeatEditor = (function () {
  const LIMITS = { rows: 40, cols: 9, seats: 120 };
  const DEFAULT_ROW = ['s', 's', '', 's', 's'];

  function create({ h, onChange = () => {} }) {
    let cols = 5;
    let rows = [];
    let fresh = true;
    let renumber = false;
    let initial = { cols, seats: [], fresh };
    let note = '';
    let savedSignature = '';

    const root = h('div', { className: 'seat-editor' });
    const countEl = h('strong', {});
    const noteEl = h('p', { className: 'muted center se-note' });
    noteEl.setAttribute('aria-live', 'polite');
    const grid = h('div', { className: 'se-grid' });

    const small = (text, onclick, props = {}) => h('button', { type: 'button', className: 'secondary se-tool', textContent: text, onclick, ...props });
    const seatTotal = () => rows.reduce((n, r) => n + r.filter(Boolean).length, 0);
    const lastColumnEmpty = () => rows.every((r) => !r[cols - 1]);
    const newSeat = () => ({ seatNumber: null, hasHistory: false, blocked: false });
    const shapeOf = (row) => row.map((c) => (c ? newSeat() : null));

    function labels() {
      const out = new Map();
      let n = 0;
      for (const r of rows) for (const c of r) if (c) { n += 1; out.set(c, fresh || renumber ? String(n) : c.seatNumber != null ? String(c.seatNumber) : 'new'); }
      return out;
    }

    function load({ columns, seats, isFresh }) {
      cols = Math.min(LIMITS.cols, Math.max(1, columns));
      fresh = isFresh;
      renumber = false;
      const height = Math.max(0, ...seats.map((s) => s.row));
      rows = Array.from({ length: height }, () => Array(cols).fill(null));
      for (const s of seats) rows[s.row - 1][s.col - 1] = { seatNumber: s.seatNumber ?? null, hasHistory: !!s.hasHistory, blocked: !!s.blocked };
      note = '';
      render();
    }

    function notify(message) {
      note = message;
      render();
    }

    function changed() {
      note = '';
      render();
      onChange({ count: seatTotal(), dirty: signature() !== savedSignature });
    }

    function render() {
      const focus = document.activeElement?.dataset?.pos;
      const names = labels();
      grid.style.gridTemplateColumns = `3.2rem repeat(${cols}, 48px) auto`;
      const kids = [];
      rows.forEach((row, r) => {
        kids.push(h('span', { className: 'muted se-label', textContent: `Row ${r + 1}` }));
        row.forEach((cell, c) => {
          const where = `Row ${r + 1}, column ${c + 1}`;
          const b = h('button', { type: 'button', className: `se-cell ${cell ? `se-seat${cell.hasHistory ? ' locked' : ''}${cell.blocked ? ' blocked' : ''}` : 'se-gap'}`, textContent: cell ? names.get(cell) : '+' });
          b.dataset.pos = `${r},${c}`;
          b.setAttribute('aria-label', cell ? `${where}: seat ${names.get(cell)}${cell.hasHistory ? ', has tickets, cannot be removed' : ', press to remove'}` : `${where}: empty, press to add a seat`);
          if (cell?.hasHistory) b.title = 'This seat has tickets on record, so it cannot be removed';
          b.onclick = () => toggle(r, c);
          kids.push(b);
        });
        const locked = row.some((c) => c?.hasHistory);
        const tools = h('div', { className: 'se-rowtools' },
          small('Copy row', () => copyRow(r), { disabled: rows.length >= LIMITS.rows, title: 'Add a row below with the same shape' }),
          small('Fill', () => fillRow(r), { title: 'Put a seat in every space of this row' }),
          small('Remove row', () => removeRow(r), { disabled: locked, title: locked ? 'This row has seats with tickets on record' : 'Remove this whole row' }));
        kids.push(tools);
      });
      grid.replaceChildren(...kids);
      countEl.textContent = `${seatTotal()} seat${seatTotal() === 1 ? '' : 's'}`;
      noteEl.textContent = note;
      if (focus) grid.querySelector(`[data-pos="${focus}"]`)?.focus();
    }

    function toggle(r, c) {
      const cell = rows[r][c];
      if (cell) {
        if (cell.hasHistory) return notify(`Seat ${cell.seatNumber} has tickets on record, so it cannot be removed. To stop selling it, mark it out of use in the seat QR codes.`);
        rows[r][c] = null;
        return changed();
      }
      if (seatTotal() >= LIMITS.seats) return notify(`A vehicle can have at most ${LIMITS.seats} seats.`);
      rows[r][c] = newSeat();
      changed();
    }

    function addRow() {
      if (rows.length >= LIMITS.rows) return notify(`A vehicle can have at most ${LIMITS.rows} rows.`);
      const last = rows[rows.length - 1];
      const shape = last ? shapeOf(last) : Array.from({ length: cols }, (_, i) => (DEFAULT_ROW[i] === 's' || cols < 5 ? newSeat() : null));
      if (seatTotal() + shape.filter(Boolean).length > LIMITS.seats) return notify(`A vehicle can have at most ${LIMITS.seats} seats.`);
      rows.push(shape);
      changed();
    }

    function copyRow(r) {
      const shape = shapeOf(rows[r]);
      if (seatTotal() + shape.filter(Boolean).length > LIMITS.seats) return notify(`A vehicle can have at most ${LIMITS.seats} seats.`);
      rows.splice(r + 1, 0, shape);
      changed();
    }

    function fillRow(r) {
      for (let c = 0; c < cols && seatTotal() < LIMITS.seats; c += 1) if (!rows[r][c]) rows[r][c] = newSeat();
      changed();
    }

    function removeRow(r) {
      rows.splice(r, 1);
      changed();
    }

    function widen(by) {
      if (by > 0 && cols >= LIMITS.cols) return notify(`A vehicle can be at most ${LIMITS.cols} columns wide.`);
      if (by < 0 && (cols <= 1 || !lastColumnEmpty())) return notify('Take the seats out of the last column before making the vehicle narrower.');
      cols += by;
      for (const r of rows) { if (by > 0) r.push(null); else r.pop(); }
      changed();
    }

    function snapshot() {
      const seats = [];
      rows.forEach((row, r) => row.forEach((c, i) => { if (c) seats.push({ row: r + 1, col: i + 1, seatNumber: c.seatNumber, hasHistory: c.hasHistory, blocked: c.blocked }); }));
      return seats;
    }

    const signature = () => JSON.stringify(snapshot().map((x) => [x.row, x.col, x.seatNumber]));

    const bar = h('div', { className: 'se-bar' },
      h('div', { className: 'se-cols' }, h('span', { className: 'muted', textContent: 'Width' }),
        small('-', () => widen(-1), { title: 'One column narrower' }),
        small('+', () => widen(1), { title: 'One column wider' })),
      small('Add row', addRow, { title: 'Add a row at the back, shaped like the last row' }),
      small('Undo all changes', () => { load({ columns: initial.cols, seats: initial.seats, isFresh: initial.fresh }); onChange({ count: seatTotal(), dirty: false }); }, { title: 'Go back to how it was when you opened this' }),
      countEl);

    root.append(bar,
      h('p', { className: 'muted center', textContent: 'Front of the vehicle (driver)' }),
      grid,
      h('p', { className: 'muted center', textContent: 'Back of the vehicle' }),
      noteEl,
      h('p', { className: 'muted', textContent: 'Click a seat to take it out of its row. Click a + to put a seat there. Spaces with no seat show as the aisle on the passenger and conductor screens. Rows with no seats are left out.' }));

    return {
      el: root,
      // isFresh: every seat is new, so numbers simply follow reading order. Otherwise existing seats keep their number.
      load(columns, seats, isFresh) {
        initial = { cols: columns, seats: seats.map((s) => ({ ...s })), fresh: isFresh };
        load({ columns, seats, isFresh });
        savedSignature = signature();
      },
      setRenumber(on) { renumber = on; render(); },
      count: seatTotal,
      hasHistory: () => rows.some((r) => r.some((c) => c?.hasHistory)),
      // The plan to send to the server, with empty rows dropped.
      getSeats() {
        const kept = snapshot();
        const used = [...new Set(kept.map((s) => s.row))].sort((a, b) => a - b);
        return kept.map((s) => ({ row: used.indexOf(s.row) + 1, col: s.col, ...(s.seatNumber != null ? { seatNumber: s.seatNumber } : {}) }));
      },
    };
  }

  return { create, LIMITS };
})();
