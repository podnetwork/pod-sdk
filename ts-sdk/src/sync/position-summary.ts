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
  /** `closedMs`: the fill that took it to flat or through it; `exitPrice`: average price of what closed it. */
  | { status: "closed"; closedMs: number; exitPrice: bigint }
  | { status: "open" }
);

const abs = (x: bigint) => (x < 0n ? -x : x);
const sgn = (x: bigint) => (x > 0n ? 1 : x < 0n ? -1 : 0);

/**
 * The position `end` names, from one account's activity **oldest first, in the order
 * it happened** (wire order within a batch): rows sharing a millisecond can only be
 * ordered by where they stand, so they are never re-sorted here.
 *
 * `undefined` while the slice does not reach back far enough: load older activity and
 * ask again. `null` when older activity cannot change the answer: the order closed
 * nothing, the market holds no position, or a fill predates `positionAfter`.
 * `complete` says the slice starts at the account's first activity, so its oldest
 * fill started from flat.
 */
export function positionSummaryOf(
  entries: readonly ActivityEntry[], end: PositionEnd, complete = false,
): PositionSummary | null | undefined {
  const closeOrderId = "closeOrderId" in end ? end.closeOrderId : undefined;
  const market = closeOrderId
    ? entries.find((e): e is Fill => e.activityType === "fill" && e.orderId === closeOrderId)?.orderbookId
    : (end as { market: MarketId }).market;
  if (!market) return complete ? null : undefined;
  // The market's fills, each marked when a settlement or backstop takeover (which close
  // the position without a fill) came between it and the fill before.
  const fills: Fill[] = [], flatBefore: boolean[] = [];
  let flat = false;
  for (const e of entries) {
    if (e.activityType === "fill" && e.orderbookId === market) { fills.push(e); flatBefore.push(flat); flat = false; }
    else if ((e.activityType === "settlement" || e.activityType === "backstop") && e.orderbookId === market) flat = true;
  }
  const sides = new Map(entries.flatMap((e) => (e.activityType === "order" ? [[e.order.id, e.order.side] as const] : [])));
  // The position before fill i: the previous fill's; for the oldest loaded fill, flat
  // when the history is complete, else worked back from its order's side when known.
  const before = (i: number): bigint | undefined => {
    const f = fills[i]!;
    if (flatBefore[i]) return 0n;
    if (i > 0) return fills[i - 1]!.positionAfter;
    if (f.positionAfter === undefined) return undefined;
    const side = sides.get(f.orderId);
    if (side !== undefined) return f.positionAfter - (side === "buy" ? f.base : -f.base);
    // From flat, a fill leaves exactly its own size; anything else means history is missing.
    return complete && abs(f.positionAfter) === f.base ? 0n : undefined;
  };
  // Running off the loaded slice means older rows are needed, unless there are none.
  const older = complete ? null : undefined;

  let e: number, side: number;
  if (closeOrderId) {
    // The order may fill in pieces: it closed the position at its first fill that
    // reached or crossed flat; later pieces belong to the next position.
    const i0 = fills.findIndex((f) => f.orderId === closeOrderId);
    const held = before(i0);
    if (held === undefined) return i0 === 0 ? older : null;
    if (held === 0n) return null;
    side = sgn(held);
    e = fills.findIndex((f, i) => i >= i0 && f.orderId === closeOrderId && f.positionAfter !== undefined && sgn(f.positionAfter) !== side);
    if (e < 0) return null;
  } else {
    e = fills.length - 1;
    if (e < 0) return older;
    const after = fills[e]!.positionAfter;
    if (after === undefined || after === 0n || flat) return null;
    side = sgn(after);
  }

  let s = e;
  for (;;) {
    const b = before(s);
    if (b === undefined) return s === 0 ? older : null;
    if (sgn(b) !== side) break;
    if (--s < 0) return older;
  }

  let openQty = 0n, openCost = 0n, closeQty = 0n, closeCost = 0n, size = 0n, realizedPnl = 0n, fees = 0n;
  for (let k = s; k <= e; k++) {
    const f = fills[k]!, b = before(k)!, a = f.positionAfter;
    if (a === undefined) return null;
    const price = div(abs(f.quote), abs(f.base));
    const was = sgn(b) === side ? abs(b) : 0n, now = sgn(a) === side ? abs(a) : 0n;
    if (now > was) { openQty += now - was; openCost += mul(now - was, price); }
    if (was > now) { closeQty += was - now; closeCost += mul(was - now, price); }
    if (now > size) size = now;
    if (k > s) realizedPnl += f.realizedPnl ?? 0n;
    fees += f.fee ?? 0n;
  }
  const shared = {
    orderbookId: market, side: side > 0 ? "long" as const : "short" as const,
    openedMs: fills[s]!.timeMs, entryPrice: div(openCost, openQty), size, realizedPnl, fees,
  };
  return closeOrderId
    ? { ...shared, status: "closed", closedMs: fills[e]!.timeMs, exitPrice: div(closeCost, closeQty) }
    : { ...shared, status: "open" };
}

/**
 * {@link positionSummaryOf}, paging the account's activity back from the newest row
 * until it answers. Undefined when there is no such position, or its first fill is
 * not within `maxPages` pages of {@link PAGE} rows.
 */
export async function fetchPositionSummary(
  rest: Pick<PodRestClient, "activity">, account: Address, end: PositionEnd, maxPages = 5,
): Promise<PositionSummary | undefined> {
  let rows: ActivityEntry[] = [];
  const seen = new Set<number>();
  let toUs: number | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await rest.activity(account, { types: TRIP_TYPES, toUs, limit: PAGE });
    // Pages and their batches come newest first; rows are kept oldest first, by the
    // batch's microsecond, and a batch two pages both carry is read once.
    const older: ActivityEntry[] = [];
    for (const [batchUs, entries] of [...page.batches].reverse()) {
      if (seen.has(batchUs)) continue;
      seen.add(batchUs);
      for (const e of entries) { const row = decodeActivityEntry(e, usToMs(batchUs)); if (row) older.push(row); }
    }
    rows = [...older, ...rows];
    const summary = positionSummaryOf(rows, end, page.nextUs === null);
    if (summary !== undefined) return summary ?? undefined;
    if (page.nextUs === null) return undefined;
    toUs = page.nextUs;
  }
  return undefined;
}
