import { describe, expect, it } from "vitest";

import { WAD } from "../codec/units.js";
import type { ActivityEntry, Hash, MarketId, Order } from "../types/public.js";
import { positionSummaryOf, fetchPositionSummary } from "./position-summary.js";
import { PodTradeClient } from "../client.js";
import type { ActivityPage, PodRestClient } from "../transport/rest.js";
import type { WireActivityEntry } from "../types/wire.js";

const BOOK = `0x${"00".repeat(31)}01` as MarketId;
const OTHER = `0x${"00".repeat(31)}02` as MarketId;
const id = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
const W = (n: number) => (BigInt(Math.round(n * 1e6)) * WAD) / 1_000_000n;

// A fill of `size` at `price`, leaving the position at `after` (signed, in units).
const fill = (order: number, timeMs: number, size: number, price: number, after: number, pnl?: number, book = BOOK): ActivityEntry => ({
  activityType: "fill", timeMs, orderId: id(order), orderbookId: book,
  base: W(size), quote: W(size * price), fee: W(0.1), positionAfter: W(after),
  realizedPnl: pnl === undefined ? undefined : W(pnl),
});
const placed = (order: number, side: "buy" | "sell", timeMs: number): ActivityEntry =>
  ({ activityType: "order", timeMs, order: { id: id(order), side } as Order });
const settled = (timeMs: number): ActivityEntry =>
  ({ activityType: "settlement", timeMs, orderbookId: BOOK, size: W(2), price: W(105), realizedPnl: W(10) });
// Oldest first, as they happened; a stable sort keeps rows of one millisecond as written.
const feed = (...rows: ActivityEntry[]) => rows.sort((a, b) => a.timeMs - b.timeMs);
// The summary of what order n closed, which must be one.
const closed = (rows: ActivityEntry[], n: number) => {
  const t = positionSummaryOf(rows, { closeOrderId: id(n) });
  if (t?.status !== "closed") throw new Error(`order ${n} closed nothing`);
  return t;
};

describe("positionSummaryOf", () => {
  it("pairs a close with its open", () => {
    const rows = feed(fill(1, 1000, 2, 100, 2), fill(2, 5000, 2, 120, 0, 40), fill(9, 500, 1, 90, 0, 0));
    expect(positionSummaryOf(rows, { closeOrderId: id(2) })).toEqual({
      status: "closed", orderbookId: BOOK, side: "long", openedMs: 1000, closedMs: 5000,
      entryPrice: W(100), exitPrice: W(120), size: W(2), realizedPnl: W(40), fees: W(0.2),
    });
  });

  it("averages entries and exits over several fills, and keeps the peak size", () => {
    const rows = feed(
      fill(9, 100, 1, 50, 0, 0),
      fill(1, 1000, 1, 100, -1), fill(2, 2000, 3, 80, -4),        // short 4 at 85
      fill(3, 3000, 2, 70, -2, 30), fill(4, 4000, 2, 60, 0, 50),  // covered at 65
    );
    const t = closed(rows, 4);
    expect([t.side, t.entryPrice, t.exitPrice, t.size, t.realizedPnl]).toEqual(["short", W(85), W(65), W(4), W(80)]);
  });

  it("ends a trip at a flip, and starts the next one there", () => {
    const rows = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), fill(2, 2000, 5, 110, -3, 20), fill(3, 3000, 3, 90, 0, 60));
    const long = closed(rows, 2);
    expect([long.side, long.entryPrice, long.exitPrice, long.size, long.realizedPnl]).toEqual(["long", W(100), W(110), W(2), W(20)]);
    const short = closed(rows, 3);
    expect([short.side, short.openedMs, short.entryPrice, short.exitPrice, short.size, short.realizedPnl])
      .toEqual(["short", 2000, W(110), W(90), W(3), W(60)]);
  });

  it("ends a close that fills in pieces at the piece that reached flat or crossed it", () => {
    const flat = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), fill(2, 2000, 2, 110, 0, 20), fill(2, 2001, 1, 110, -1));
    expect(closed(flat, 2)).toMatchObject({ side: "long", closedMs: 2000, exitPrice: W(110), size: W(2), realizedPnl: W(20) });
    const through = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), fill(2, 2000, 3, 110, -1, 20), fill(2, 2001, 2, 110, -3));
    expect(closed(through, 2)).toMatchObject({ side: "long", closedMs: 2000, exitPrice: W(110), size: W(2) });
  });

  it("orders rows of one millisecond as given, not by any sort", () => {
    // Opened and closed in one millisecond, then opened again: only row order tells them apart.
    const rows = [fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), fill(2, 1000, 2, 110, 0, 20), fill(3, 1000, 1, 120, 1)];
    expect(closed(rows, 2)).toMatchObject({ entryPrice: W(100), exitPrice: W(110) });
    expect(positionSummaryOf(rows, { market: BOOK })).toMatchObject({ status: "open", entryPrice: W(120), size: W(1) });
  });

  it("starts a trip after a settlement closed the last one without a fill", () => {
    const rows = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), settled(1500), fill(2, 2000, 1, 120, 1), fill(3, 3000, 1, 130, 0, 10));
    expect(closed(rows, 3)).toMatchObject({ openedMs: 2000, entryPrice: W(120), size: W(1) });
  });

  it("ignores other markets", () => {
    const rows = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 1, 100, 1), fill(7, 1500, 5, 3, 5, undefined, OTHER), fill(2, 2000, 1, 110, 0, 10));
    expect(closed(rows, 2).entryPrice).toBe(W(100));
  });

  it("reads the oldest loaded fill's start from its order's side", () => {
    expect(closed(feed(placed(1, "buy", 900), fill(1, 1000, 2, 100, 2), fill(2, 2000, 2, 90, 0, -20)), 2).openedMs).toBe(1000);
  });

  it("starts the account's first fill from flat once the history is complete", () => {
    const rows = feed(fill(1, 1000, 2, 100, 2), fill(2, 2000, 2, 90, 0, -20));
    expect(positionSummaryOf(rows, { closeOrderId: id(2) })).toBeUndefined();
    expect(positionSummaryOf(rows, { closeOrderId: id(2) }, true)).toMatchObject({ status: "closed", openedMs: 1000 });
    // A first fill that could not have come from flat means history is missing: no answer.
    expect(positionSummaryOf(feed(fill(1, 1000, 1, 100, 3), fill(2, 2000, 3, 90, 0, -20)), { closeOrderId: id(2) }, true)).toBeNull();
  });

  it("is undefined, to page further, until the slice reaches the trip's first fill or the closing order", () => {
    expect(positionSummaryOf(feed(fill(1, 1000, 1, 100, 3), fill(2, 2000, 3, 90, 0, -20)), { closeOrderId: id(2) })).toBeUndefined();
    expect(positionSummaryOf(feed(fill(1, 1000, 2, 100, 2)), { closeOrderId: id(5) })).toBeUndefined();
    expect(positionSummaryOf(feed(fill(1, 1000, 2, 100, 2)), { market: OTHER })).toBeUndefined();
  });

  it("is null, final, for an order that left the position open", () => {
    const rows = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 3, 100, 3), fill(2, 2000, 1, 110, 2, 10));
    expect(positionSummaryOf(rows, { closeOrderId: id(2) })).toBeNull();
  });

  it("sums the market's open position so far, partial reduces included", () => {
    const rows = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 3, 100, 3), fill(2, 2000, 1, 110, 2, 10), fill(3, 3000, 1, 120, 3));
    expect(positionSummaryOf(rows, { market: BOOK })).toEqual({
      status: "open", orderbookId: BOOK, side: "long", openedMs: 1000,
      entryPrice: W(105), size: W(3), realizedPnl: W(10), fees: W(0.3),
    });
  });

  it("starts an open position at the flip that made it", () => {
    const rows = feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), fill(2, 2000, 5, 110, -3, 20));
    expect(positionSummaryOf(rows, { market: BOOK })).toMatchObject({ status: "open", side: "short", openedMs: 2000, entryPrice: W(110), size: W(3), realizedPnl: 0n });
  });

  it("is null for a market held flat, by a fill or a settlement after it, even in the same millisecond", () => {
    expect(positionSummaryOf(feed(fill(1, 1000, 2, 100, 2), fill(2, 2000, 2, 90, 0, -20)), { market: BOOK })).toBeNull();
    expect(positionSummaryOf(feed(fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), settled(3000)), { market: BOOK })).toBeNull();
    expect(positionSummaryOf([fill(9, 100, 1, 50, 0, 0), fill(1, 1000, 2, 100, 2), settled(1000)], { market: BOOK })).toBeNull();
  });
});

describe("fetchPositionSummary", () => {
  const wire = (order: number, size: number, price: number, pa: number, pnl?: number): WireActivityEntry => ({
    k: "fill", id: id(order), book: BOOK, b: W(size).toString(), q: W(size * price).toString(), pa: W(pa).toString(),
    ...(pnl === undefined ? {} : { pnl: W(pnl).toString() }),
  });
  // Pages newest first, each a list of batches newest first as [batchUs, rows].
  const rest = (pages: [number, WireActivityEntry[]][][]) => {
    const asked: (number | undefined)[] = [];
    const client = {
      activity: async (_a: unknown, q?: { toUs?: number }): Promise<ActivityPage> => {
        asked.push(q?.toUs);
        const i = q?.toUs ?? 0;
        return { batches: pages[i]!, nextUs: i + 1 < pages.length ? i + 1 : null, solutionNow: 0, solutionNowUs: 0 };
      },
    } as unknown as Pick<PodRestClient, "activity">;
    return { client, asked };
  };
  // One batch per page, a second apart, newest page first.
  const paged = (...rows: WireActivityEntry[]) => rest(rows.map((r, i) => [[(rows.length - i) * 1_000_000, [r]]]));
  const ACCT = `0x${"aa".repeat(20)}` as `0x${string}`;

  it("pages back until the trip's first fill is in", async () => {
    const { client, asked } = paged(wire(3, 2, 120, 0, 40), wire(2, 1, 100, 2), wire(1, 1, 100, 1), wire(9, 1, 50, 0, 0));
    expect(await fetchPositionSummary(client, ACCT, { closeOrderId: id(3) })).toMatchObject({ status: "closed", entryPrice: W(100), exitPrice: W(120), size: W(2) });
    expect(asked).toHaveLength(4);
  });

  it("gives up after maxPages", async () => {
    const { client, asked } = paged(wire(3, 2, 120, 0, 40), wire(2, 1, 100, 2), wire(1, 1, 100, 1), wire(9, 1, 50, 0, 0));
    expect(await fetchPositionSummary(client, ACCT, { closeOrderId: id(3) }, 2)).toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it("pages back to an open position's first fill", async () => {
    const { client, asked } = paged(wire(3, 1, 130, 3), wire(2, 1, 100, 2), wire(1, 1, 100, 1), wire(9, 1, 50, 0, 0));
    expect(await fetchPositionSummary(client, ACCT, { market: BOOK })).toMatchObject({ status: "open", entryPrice: W(110), size: W(3) });
    expect(asked).toHaveLength(4);
  });

  it("stops at the first page when the answer is final", async () => {
    const { client, asked } = paged(wire(3, 2, 120, 0, 40), wire(2, 2, 100, 2), wire(9, 1, 50, 0, 0));
    expect(await fetchPositionSummary(client, ACCT, { market: BOOK })).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("reads the account's first trip from flat at the end of the history", async () => {
    const { client, asked } = paged(wire(3, 2, 120, 0, 40), wire(2, 2, 100, 2));
    expect(await fetchPositionSummary(client, ACCT, { closeOrderId: id(3) })).toMatchObject({ status: "closed", entryPrice: W(100) });
    expect(asked).toHaveLength(2);
  });

  it("orders batches of one millisecond by their microseconds, and reads a repeated batch once", async () => {
    // Two batches in one millisecond, newest first: open at 1_000_100µs, close at 1_000_700µs.
    const { client } = rest([
      [[1_000_700, [wire(2, 2, 110, 0, 20)]], [1_000_100, [wire(1, 2, 100, 2)]]],
      [[1_000_100, [wire(1, 2, 100, 2)]], [500_000, [wire(9, 1, 50, 0, 0)]]],
    ]);
    expect(await fetchPositionSummary(client, ACCT, { closeOrderId: id(2) })).toMatchObject({ status: "closed", entryPrice: W(100), exitPrice: W(110), fees: W(0) });
  });
});

describe("client.positionSummary", () => {
  const ACCT = `0x${"aa".repeat(20)}` as `0x${string}`;
  const client = (pages: () => ActivityPage) => {
    let calls = 0;
    // A WebSocket stub: not every Node has a global one, and nothing here connects.
    const c = new PodTradeClient({ restUrl: "http://x", wsUrl: "ws://x", WebSocket: class { close() {} send() {} } as never });
    (c as unknown as { ctx: { rest: unknown } }).ctx.rest = { activity: async () => { calls++; return pages(); } };
    return { c, calls: () => calls };
  };

  it("asks again after a miss, and keeps a closed position once found", async () => {
    let indexed = false;
    const fills = (): ActivityPage => ({
      batches: indexed ? [[2_000_000, [{ k: "fill", id: id(2), book: BOOK, b: W(2).toString(), q: W(220).toString(), pa: "0" }]], [1_000_000, [{ k: "fill", id: id(1), book: BOOK, b: W(2).toString(), q: W(200).toString(), pa: W(2).toString() }]]] : [],
      nextUs: null, solutionNow: 0, solutionNowUs: 0,
    });
    const { c, calls } = client(fills);
    expect(await c.positionSummary(ACCT, { closeOrderId: id(2) })).toBeUndefined();
    indexed = true;
    expect(await c.positionSummary(ACCT, { closeOrderId: id(2) })).toMatchObject({ status: "closed" });
    expect(await c.positionSummary(ACCT, { closeOrderId: id(2).toUpperCase().replace("0X", "0x") as Hash })).toMatchObject({ status: "closed" });
    expect(calls()).toBe(2);
  });
});
