// One position from open to close, or open so far: the fills that took a market's
// position away from flat and back to it (or through it), summed. Pure, over
// whatever slice of an account's activity is loaded.

import type { ActivityEntry, ActivityType, Address, Hash, MarketId } from "../types/public.js";
import { div, mul } from "../codec/fixed.js";
import { usToMs } from "../codec/units.js";
import { decodeActivityEntry } from "../codec/activity.js";
import type { PodRestClient } from "../transport/rest.js";

// Only the rows a position is read from, so a page holds as many fills as it can.
const TRIP_TYPES: ActivityType[] = ["fill", "order", "settlement", "backstop"];
const PAGE = 2000;

type Fill = Extract<ActivityEntry, { activityType: "fill" }>;

/** Which position: the one an order closed, or the one open in a market now. */
export type PositionEnd = { closeOrderId: Hash } | { market: MarketId };

/**
 * One position from its first fill to its close, or to now while it is open.
 * A summary of how it went, not its live state: that is `PerpPosition`.
 */
export type PositionSummary = {
  orderbookId: MarketId;
  side: "long" | "short";
  /** The position's first fill (ms). */
  openedMs: number;
  /** Average price of what opened it. */
  entryPrice: bigint;
  /** The largest it got; unsigned. */
  size: bigint;
  /** Signed; what its closing fills realized, partial reduces included. */
  realizedPnl: bigint;
  /** Every fee its fills paid, whole: a flip's fee is not split between two positions. */
  fees: bigint;
} & (
  /** `closedMs`: the closing order's last fill; `exitPrice`: average price of what closed it. */
  | { status: "closed"; closedMs: number; exitPrice: bigint }
  | { status: "open" }
);

const abs = (x: bigint) => (x < 0n ? -x : x);
const sgn = (x: bigint) => (x > 0n ? 1 : x < 0n ? -1 : 0);

/**
 * The position `end` names, from one account's activity in any order.
 *
 * Undefined when the order left the position open (a partial reduce) or the market
 * holds none, when a fill on it predates `positionAfter`, and while the loaded slice
 * does not reach back to its first fill: page older activity and ask again.
 */
export function positionSummaryOf(entries: readonly ActivityEntry[], end: PositionEnd): PositionSummary | undefined {
  const closeOrderId = "closeOrderId" in end ? end.closeOrderId : undefined;
  let market = "market" in end ? end.market : undefined;
  if (closeOrderId) {
    const closing = entries.find((e): e is Fill => e.activityType === "fill" && e.orderId === closeOrderId);
    if (!closing) return undefined;
    market = closing.orderbookId;
  }
  // Feed order is newest batch first but wire order within one, so a stable sort
  // by time puts fills of one tick in the order they happened.
  const fills = entries
    .filter((e): e is Fill => e.activityType === "fill" && e.orderbookId === market)
    .sort((a, b) => a.timeMs - b.timeMs);
  const sides = new Map(entries.flatMap((e) => (e.activityType === "order" ? [[e.order.id, e.order.side] as const] : [])));
  // A settlement or a backstop takeover closes the position without a fill.
  const flats = entries.flatMap((e) =>
    (e.activityType === "settlement" || e.activityType === "backstop") && e.orderbookId === market ? [e.timeMs] : []);
  // The position before fill i: the previous fill's, or for the oldest loaded fill,
  // worked back from its own size when its order's side is known.
  const before = (i: number): bigint | undefined => {
    const f = fills[i]!;
    if (i > 0) return flats.some((t) => t > fills[i - 1]!.timeMs && t <= f.timeMs) ? 0n : fills[i - 1]!.positionAfter;
    const side = sides.get(f.orderId);
    return f.positionAfter === undefined || side === undefined ? undefined : f.positionAfter - (side === "buy" ? f.base : -f.base);
  };

  let e = fills.length - 1, side: number;
  if (closeOrderId) {
    fills.forEach((f, i) => { if (f.orderId === closeOrderId) e = i; });
    const held = before(e), after = fills[e]!.positionAfter;
    if (held === undefined || after === undefined || held === 0n) return undefined;
    side = sgn(held);
    if (sgn(after) === side) return undefined;
  } else {
    const after = fills[e]?.positionAfter;
    if (after === undefined || after === 0n || flats.some((t) => t > fills[e]!.timeMs)) return undefined;
    side = sgn(after);
  }

  let s = e;
  for (;;) {
    const b = before(s);
    if (b === undefined) return undefined;
    if (sgn(b) !== side) break;
    s--;
    if (s < 0) return undefined;
  }

  let openQty = 0n, openCost = 0n, closeQty = 0n, closeCost = 0n, size = 0n, realizedPnl = 0n, fees = 0n;
  for (let k = s; k <= e; k++) {
    const f = fills[k]!, b = before(k)!, a = f.positionAfter!;
    const price = div(abs(f.quote), abs(f.base));
    const was = sgn(b) === side ? abs(b) : 0n, now = sgn(a) === side ? abs(a) : 0n;
    if (now > was) { openQty += now - was; openCost += mul(now - was, price); }
    if (was > now) { closeQty += was - now; closeCost += mul(was - now, price); }
    if (now > size) size = now;
    if (k > s) realizedPnl += f.realizedPnl ?? 0n;
    fees += f.fee ?? 0n;
  }
  const shared = {
    orderbookId: market!, side: side > 0 ? "long" as const : "short" as const,
    openedMs: fills[s]!.timeMs, entryPrice: div(openCost, openQty), size, realizedPnl, fees,
  };
  return closeOrderId
    ? { ...shared, status: "closed", closedMs: fills[e]!.timeMs, exitPrice: div(closeCost, closeQty) }
    : { ...shared, status: "open" };
}

/**
 * {@link positionSummaryOf}, paging the account's activity back from the newest row
 * until the position's first fill is in. Undefined when it is not within `maxPages`
 * pages of {@link PAGE} rows, or there is no such position.
 */
export async function fetchPositionSummary(
  rest: Pick<PodRestClient, "activity">, account: Address, end: PositionEnd, maxPages = 5,
): Promise<PositionSummary | undefined> {
  const rows: ActivityEntry[] = [];
  let toUs: number | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await rest.activity(account, { types: TRIP_TYPES, toUs, limit: PAGE });
    for (const [batchUs, entries] of page.batches)
      for (const e of entries) { const row = decodeActivityEntry(e, usToMs(batchUs)); if (row) rows.push(row); }
    const summary = positionSummaryOf(rows, end);
    if (summary || page.nextUs === null) return summary;
    toUs = page.nextUs;
  }
  return undefined;
}
