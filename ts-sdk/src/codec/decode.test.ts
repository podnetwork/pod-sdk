import { describe, expect, it } from "vitest";

import type { WireMarketDynamics, WireMarketStatic, WirePositionsSnapshot } from "../types/wire.js";
import { decodeMarketDynamics, decodeMarketStatic, decodePositions } from "./decode.js";

/** Verbatim from `GET https://staging-rpc.podtestnet.dev/v1/clob/markets`. */
const NVDA_PERP: WireMarketStatic = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000007",
  name: "NVDA/USD",
  status: "active",
  base_token_address: "0x0000000000000000000000000000000000000007",
  quote_token_address: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  base_token_symbol: "NVDA",
  quote_token_symbol: "USD",
  base_token_name: "Nvidia Perpetual",
  quote_token_name: "USD",
  market_type: "perp",
  auction_interval_us: 500_000,
  maker_fee: "0.000150",
  taker_fee: "0.000450",
  tick_precision: "10000000000000000",
  lot_size: "1000000000000",
  min_notional: "0",
  max_leverage: 20,
  funding_window_us: 28_800_000_000,
};

describe("decodeMarketStatic", () => {
  it("reads the size grid and the notional floor off a live payload", () => {
    const m = decodeMarketStatic(NVDA_PERP);
    expect(m.lotSize).toBe(10n ** 12n); // 1e-6 base
    expect(m.tickPrecision).toBe(10n ** 16n);
    expect(m.minNotional).toBe(0n);
    expect(m.status).toBe("active");
  });

  it("scales the fee rates instead of truncating them to zero", () => {
    const m = decodeMarketStatic(NVDA_PERP);
    expect(m.makerFee).toBe(150_000_000_000_000n); // 0.000150 × 1e18 = 1.5bp
    expect(m.takerFee).toBe(450_000_000_000_000n);
  });
});

describe("fee rates", () => {
  const fees = (maker: string, taker: string) =>
    decodeMarketStatic({ ...NVDA_PERP, maker_fee: maker, taker_fee: taker });

  it("scales a human fraction rather than truncating it", () => {
    expect(fees("0.5", "1").makerFee).toBe(5n * 10n ** 17n);
    expect(fees("0.5", "1").takerFee).toBe(10n ** 18n);
    expect(fees("0", "0").makerFee).toBe(0n);
  });

  it("reads an absent fee as zero instead of throwing the whole market away", () => {
    // decodeMarketStatic maps the entire markets list; one bad field must not empty it.
    expect(fees("", "").makerFee).toBe(0n);
    expect(() => fees(undefined as unknown as string, "0")).not.toThrow();
  });
});

describe("decodeMarketDynamics", () => {
  const stats = (extra: Partial<WireMarketDynamics>): WireMarketDynamics => ({
    orderbook_id: "0x0000000000000000000000000000000000000000000000000000000000000001",
    last_clearing_price: "133220000000000000000", volume_24h: "0", high_24h: "0", low_24h: "0", price_change_24h: 0,
    ...extra,
  });

  it("decodes the top of book and the mid", () => {
    const m = decodeMarketDynamics(stats({ best_bid: "133610000000000000000", best_ask: "133880000000000000000", mid: "133745000000000000000" }));
    expect(m).toMatchObject({ bestBid: 133_610_000_000_000_000_000n, bestAsk: 133_880_000_000_000_000_000n, mid: 133_745_000_000_000_000_000n });
  });

  it("leaves them undefined where the node omits them (an empty side, an older node)", () => {
    const m = decodeMarketDynamics(stats({ best_bid: "99500000000000000000" }));
    expect(m.bestBid).toBe(99_500_000_000_000_000_000n);
    expect(m.bestAsk).toBeUndefined();
    expect(m.mid).toBeUndefined();
  });

  it("passes through whether the oracle price comes from the book", () => {
    expect(decodeMarketDynamics(stats({ internal: true })).internal).toBe(true);
    expect(decodeMarketDynamics(stats({ internal: false })).internal).toBe(false);
    expect(decodeMarketDynamics(stats({})).internal).toBeUndefined();
  });
});

describe("decodePositions", () => {
  it("decodes a spot entry by market and symbols", () => {
    const w: WirePositionsSnapshot = {
      positions: [{
        kind: "spot",
        orderbook_id: "0x0000000000000000000000000000000000000000000000000000000000000001",
        base_symbol: "NVDAx",
        quote_symbol: "USD",
        balance: "0x2",
        free_balance: "0x1",
        locked_balance: "0x1",
        cost_basis: "0x3",
        mark_price: "0x4",
        unrealized_pnl: "5",
        realized_pnl: "-6",
      }],
      total_unrealized_pnl: "0", total_realized_pnl: "0", perps_equity: "0",
      account_value: "0", cash: "0", withdrawable_cash: "0x0", net_deposits: "0",
    };
    const [p] = decodePositions(w).positions;
    expect(p).toEqual({
      kind: "spot",
      orderbookId: "0x0000000000000000000000000000000000000000000000000000000000000001",
      baseSymbol: "NVDAx",
      quoteSymbol: "USD",
      balance: 2n, freeBalance: 1n, lockedBalance: 1n, costBasis: 3n, markPrice: 4n,
      unrealizedPnl: 5n, realizedPnl: -6n,
    });
    expect(p).not.toHaveProperty("token");
  });

  it("decodes a perp entry's base symbol", () => {
    const w: WirePositionsSnapshot = {
      positions: [{
        kind: "perp",
        orderbook_id: "0x0000000000000000000000000000000000000000000000000000000000000007",
        base_symbol: "NVDA",
        side: "short",
        size: "-2",
        notional: "0x0", entry_price: "0x0", mark_price: "0x0", margin: "0x0", leverage: "0x0",
        funding_accrued: "0", entry_funding: "0", liquidation_price: "0x0", unrealized_pnl: "0", realized_pnl: "0",
      }],
      total_unrealized_pnl: "0", total_realized_pnl: "0", perps_equity: "0",
      account_value: "0", cash: "0", withdrawable_cash: "0x0", net_deposits: "0",
    };
    const [p] = decodePositions(w).positions;
    expect(p).toMatchObject({ kind: "perp", baseSymbol: "NVDA", side: "short", size: -2n });
  });
});
