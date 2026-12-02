export class FareError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FareError';
    this.code = code;
  }
}

// stops: [{ stopId, sequence, distanceFromStartM }] in the route's outbound order.
export function orderedStops(stops, direction) {
  if (direction !== 'outbound' && direction !== 'inbound') {
    throw new FareError('BAD_DIRECTION', `Unknown direction: ${direction}`);
  }
  const sorted = [...stops].sort((a, b) => a.sequence - b.sequence);
  return direction === 'outbound' ? sorted : sorted.reverse();
}

// fareRules: [{ id, stopAId, stopBId, amountCents, effectiveFrom: Date, effectiveTo: Date|null }]
// Fare is taken from the rule table only; distance is returned for display and never used to price.
export function quoteFare({ stops, direction, fareRules, boardStopId, alightStopId, at }) {
  const ordered = orderedStops(stops, direction);
  const boardPos = ordered.findIndex((s) => s.stopId === boardStopId);
  const alightPos = ordered.findIndex((s) => s.stopId === alightStopId);

  if (boardPos < 0 || alightPos < 0) {
    throw new FareError('UNKNOWN_STOP', 'Stop is not on this route');
  }
  if (boardPos === alightPos) {
    throw new FareError('SAME_STOP', 'Boarding and destination must differ');
  }
  if (alightPos < boardPos) {
    throw new FareError('WRONG_DIRECTION', 'Destination is behind the boarding stop for this trip');
  }

  const matches = fareRules.filter(
    (r) =>
      ((r.stopAId === boardStopId && r.stopBId === alightStopId) ||
        (r.stopAId === alightStopId && r.stopBId === boardStopId)) &&
      r.effectiveFrom <= at &&
      (r.effectiveTo === null || at < r.effectiveTo),
  );
  if (matches.length === 0) {
    throw new FareError('NO_FARE_RULE', 'No fare is configured for this journey');
  }
  const rule = matches.reduce((best, r) => (r.effectiveFrom > best.effectiveFrom ? r : best));

  return {
    fareRuleId: rule.id,
    amountCents: rule.amountCents,
    boardPos,
    alightPos,
    distanceM: Math.abs(ordered[alightPos].distanceFromStartM - ordered[boardPos].distanceFromStartM),
  };
}

// Mirrors the tickets EXCLUDE constraint: half-open [board, alight) ranges conflict only if they overlap.
export function freeSeatIds({ seatIds, tickets, boardPos, alightPos }) {
  const taken = new Set(
    tickets
      .filter((t) => t.status !== 'cancelled' && t.seatId != null)
      .filter((t) => t.boardPos < alightPos && boardPos < t.alightPos)
      .map((t) => t.seatId),
  );
  return seatIds.filter((id) => !taken.has(id));
}

export function computeChange({ dueCents, tenderedCents }) {
  if (!Number.isInteger(dueCents) || !Number.isInteger(tenderedCents) || dueCents <= 0 || tenderedCents < 0) {
    throw new FareError('BAD_AMOUNT', 'Amounts must be whole cents');
  }
  if (tenderedCents < dueCents) {
    throw new FareError('UNDERPAID', 'Amount received is less than the fare due');
  }
  return { amountCents: dueCents, tenderedCents, changeCents: tenderedCents - dueCents };
}
