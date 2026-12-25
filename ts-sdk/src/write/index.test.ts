import { describe, expect, it, onTestFinished, vi } from "vitest";
import { decodeFunctionData, getAddress, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { createDelegatedWallet } from "./delegation.js";
import {
  alignLimitPrice, alignSize, BRIDGE_ADDRESS, buildClosePosition, CLOB_ADDRESS, buildOrderWithTriggers, buildSubmitBatch,
  buildSubmitOrder, buildSubmitTrigger, buildUpdateOrder, buildUpdateTrigger, buildWithdraw,
  decodeRevertReason, MINT_ADDRESS, mint, NATIVE_USD_ADDRESS, PodDeliveryUnknownError, PodTxRevertError, protectivePrice, sendRawTransaction,
  waitForReceipt, type PodTxRequest,
} from "./index.js";
import type { Hash } from "../types/public.js";

const TX = `0x${"ab".repeat(32)}` as Hash;

/** Serves one `eth_getTransactionReceipt` result, then repeats it. */
function fakeReceipt(result: unknown) {
  return vi.fn(async () => ({ ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result }) })) as unknown as typeof fetch;
}

const base = { status: "0x1", transactionHash: TX, gasUsed: "0xf4240" };

describe("waitForReceipt", () => {
  it("returns a receipt with no block rather than throwing", async () => {
    const fetchFn = fakeReceipt({ ...base, blockNumber: null, blockHash: null, transactionIndex: null });
    await expect(waitForReceipt("http://rpc", TX, { fetch: fetchFn, timeoutMs: 50 })).resolves.toEqual({
      status: "success",
      transactionHash: TX,
      blockNumber: null,
      gasUsed: 1_000_000n,
    });
  });

  it("reports the height for a sequenced tx", async () => {
    const fetchFn = fakeReceipt({ ...base, blockNumber: "0x1a4" });
    const r = await waitForReceipt("http://rpc", TX, { fetch: fetchFn, timeoutMs: 50 });
    expect(r.blockNumber).toBe(420n);
  });

  it("keeps polling through a load balancer's HTML error page", async () => {
    const ok = fakeReceipt({ ...base, blockNumber: "0x1" });
    const html = { ok: false, status: 502, json: async () => JSON.parse("<html>502 Bad Gateway</html>") };
    const fetchFn = vi.fn().mockResolvedValueOnce(html).mockImplementation(ok) as unknown as typeof fetch;
    const r = await waitForReceipt("http://rpc", TX, { fetch: fetchFn, timeoutMs: 1000, pollMs: 1 });
    expect(r.status).toBe("success");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("keeps polling while the node has no receipt", async () => {
    const fetchFn = fakeReceipt(null);
    await expect(waitForReceipt("http://rpc", TX, { fetch: fetchFn, timeoutMs: 10, pollMs: 1 })).rejects.toThrow(
      /timed out/,
    );
  });
});

const WITHDRAW_ABI = parseAbi([
  "function withdraw(address token, address to, uint256 amount, uint128 deadline)",
]);
const TOKEN = getAddress("0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
const RECIPIENT = getAddress("0x000000000000000000000000000000000c1a1111");

function withdrawTx() {
  return buildWithdraw({
    token: TOKEN,
    recipient: RECIPIENT,
    amount: 10n ** 18n,
    auctionIntervalUs: 500_000,
    deadline: 1_700_000_000_000,
  });
}

describe("buildWithdraw", () => {
  it("calls the bridge precompile, not the CLOB (ADR 0042)", () => {
    const tx = withdrawTx();
    expect(tx.to).toBe(BRIDGE_ADDRESS);
    expect(decodeFunctionData({ abi: WITHDRAW_ABI, data: tx.data })).toEqual({
      functionName: "withdraw",
      args: [TOKEN, RECIPIENT, 10n ** 18n, 1_700_000_000_000_000n],
    });
  });
});

describe("buildSubmitBatch", () => {
  it("refuses a leg aimed off the CLOB precompile", () => {
    expect(() => buildSubmitBatch([withdrawTx()])).toThrow(/CLOB calls only/);
  });
});

describe("delegated submit", () => {
  it("refuses a transaction aimed off the CLOB precompile", async () => {
    const master = privateKeyToAccount(generatePrivateKey());
    const wallet = await createDelegatedWallet({
      master: master.address,
      chainId: 1293,
      rpcUrl: "http://rpc.invalid",
      ttlMs: 60 * 60_000,
      signTypedData: (td) => master.signTypedData(td as never),
    });
    // Rejected before any RPC call: an unreachable rpcUrl would throw otherwise.
    await expect(wallet.submit(withdrawTx())).rejects.toThrow(/master wallet/);
  });
});

// --- Lot alignment ------------------------------------------------------------

const ORDERBOOK = `0x${"00".repeat(31)}07` as Hash;
const LOT = 10n ** 12n; // 1e-6 base units — every staging/canary perp
const OFF_LOT = 3n * LOT + 1n;
const CLOB_TEST_ABI = parseAbi([
  "function submitOrder(bytes32 orderbookId, int256 size, uint256 price, uint8 orderType, uint128 deadline, uint128 ttl, bool reduceOnly, bool ioc)",
  "function update(bytes32 orderbookId, bytes32 updatedOrder, uint256 newSize, uint256 newPrice, address token, uint128 deadline)",
  "function submitTrigger(bytes32 orderbookId, int256 size, uint256 limitPrice, uint256 triggerPrice, uint8 triggerType, uint8 grouping, uint128 deadline, uint128 ttl, bool reduceOnly, bool ioc)",
  "function updateTrigger(bytes32 orderbookId, bytes32 triggerOrder, int256 newSize, uint256 newLimitPrice, uint256 newTriggerPrice, uint128 deadline)",
  "function submitOrderTrigger(bytes32 orderbookId, bytes32 parentOrder, int256 size, uint256 limitPrice, uint256 triggerPrice, uint8 triggerType, uint128 deadline, uint128 ttl, bool ioc)",
  "function updateV2(bytes32 orderbookId, bytes32 updatedOrder, uint256 newSize, uint256 newPrice, uint128 deadline, uint128 ttl)",
  "function submitBatch(bytes[] inner)",
]);

/** The `size` a built leg encodes; the amend calls carry the order id before it. */
const encodedSize = (tx: { data: `0x${string}` }) => {
  const { functionName, args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
  return args![functionName === "update" || functionName === "updateTrigger" || functionName === "submitOrderTrigger" ? 2 : 1] as bigint;
};

const order = (over: Partial<Parameters<typeof buildSubmitOrder>[0]> = {}) =>
  buildSubmitOrder({
    orderbookId: ORDERBOOK,
    side: "buy",
    orderType: "limit",
    price: 10n ** 18n,
    size: OFF_LOT,
    lotSize: LOT,
    deadline: 1_700_000_000_000,
    ...over,
  });

describe("alignSize", () => {
  it("floors to the lot, and passes an unconstrained lot through", () => {
    expect(alignSize(OFF_LOT, LOT)).toBe(3n * LOT);
    expect(alignSize(OFF_LOT, 1n)).toBe(OFF_LOT);
    expect(alignSize(OFF_LOT, 0n)).toBe(OFF_LOT);
  });

  it("floors a sub-lot size to zero rather than up to one lot", () => {
    // Deliberate: rounding up would spend money the caller did not offer.
    expect(alignSize(LOT - 1n, LOT)).toBe(0n);
  });
});

describe("buildSubmitOrder", () => {
  it("encodes a lot-aligned size, taking the sign AFTER flooring", () => {
    // Flooring a negative would round the magnitude the wrong way.
    expect(encodedSize(order({ side: "sell" }))).toBe(-3n * LOT);
    expect(encodedSize(order({ side: "buy" }))).toBe(3n * LOT);
  });

  it("leaves the size alone when no lot is given", () => {
    expect(encodedSize(order({ lotSize: undefined }))).toBe(OFF_LOT);
  });
});

describe("buildUpdateOrder", () => {
  it("floors the amended size to the lot, ignoring the sign it was handed", () => {
    const tx = (size: bigint) => buildUpdateOrder({
      orderbookId: ORDERBOOK,
      orderId: TX,
      price: 10n ** 18n,
      size,
      token: TOKEN,
      lotSize: LOT,
      deadline: 1_700_000_000_000,
    });
    expect(encodedSize(tx(OFF_LOT))).toBe(3n * LOT);
    expect(encodedSize(tx(-OFF_LOT))).toBe(3n * LOT); // contract takes a magnitude
  });

  it("sends updateV2 with the new end only when a ttl is given", () => {
    const tx = (ttl?: number) => buildUpdateOrder({
      orderbookId: ORDERBOOK,
      orderId: TX,
      price: 10n ** 18n,
      size: 3n * LOT,
      token: TOKEN,
      auctionIntervalUs: 500_000,
      deadline: 1_700_000_000_000,
      ttl,
    });
    expect(decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx().data }).functionName).toBe("update");
    const moved = tx(1_700_000_180_300);
    expect(moved.data.slice(0, 10)).toBe(
      toFunctionSelector("updateV2(bytes32,bytes32,uint256,uint256,uint128,uint128)"),
    );
    // The end is floored to the auction interval, like submitOrder's.
    expect(decodeFunctionData({ abi: CLOB_TEST_ABI, data: moved.data }).args).toEqual([
      ORDERBOOK, TX, 3n * LOT, 10n ** 18n, 1_700_000_000_000_000n, 1_700_000_180_000_000n,
    ]);
  });
});

describe("buildSubmitTrigger / buildUpdateTrigger", () => {
  it("floor the trigger size to the lot", () => {
    const submit = buildSubmitTrigger({
      orderbookId: ORDERBOOK,
      side: "sell",
      size: OFF_LOT,
      triggerType: "take_profit",
      triggerPrice: 10n ** 18n,
      lotSize: LOT,
      deadline: 1_700_000_000_000,
    });
    const update = buildUpdateTrigger({
      orderbookId: ORDERBOOK,
      triggerOrderId: TX,
      side: "sell",
      size: OFF_LOT,
      triggerType: "take_profit",
      triggerPrice: 10n ** 18n,
      lotSize: LOT,
      deadline: 1_700_000_000_000,
    });
    expect(encodedSize(submit)).toBe(-3n * LOT);
    expect(encodedSize(update)).toBe(-3n * LOT);
  });

  /** The fired order's limit and ioc a submitTrigger encodes; updateTrigger carries no ioc. */
  const fired = (tx: { data: `0x${string}` }) => {
    const { functionName, args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
    return functionName === "updateTrigger"
      ? { limit: args![3] as bigint }
      : { limit: args![2] as bigint, ioc: args![9] as boolean };
  };
  const trigger = (over: Partial<Parameters<typeof buildSubmitTrigger>[0]> = {}) => buildSubmitTrigger({
    orderbookId: ORDERBOOK,
    side: "sell",
    size: 3n * LOT,
    triggerType: "stop_loss",
    triggerPrice: 143n * 10n ** 18n,
    tickPrecision: 10n ** 16n,
    deadline: 1_700_000_000_000,
    ...over,
  });

  it("bounds a stop loss past its trigger and makes it ioc, as a market order", () => {
    // A limit at the trigger rests on the wrong side of a mark that has already passed it.
    expect(fired(trigger())).toEqual({ limit: 13585n * 10n ** 16n, ioc: true }); // $143 − 5%
    expect(fired(trigger({ side: "buy" }))).toEqual({ limit: 15015n * 10n ** 16n, ioc: true }); // $143 + 5%
    expect(fired(trigger({ slippageBps: 200 })).limit).toBe(14014n * 10n ** 16n);
  });

  it("keeps a take profit's limit at its trigger, resting", () => {
    expect(fired(trigger({ triggerType: "take_profit" }))).toEqual({ limit: 143n * 10n ** 18n, ioc: false });
  });

  it("takes an explicit limit and ioc as given, and leaves a stop with its own limit resting", () => {
    expect(fired(trigger({ limitPrice: 142n * 10n ** 18n, ioc: true }))).toEqual({ limit: 142n * 10n ** 18n, ioc: true });
    // Only the default path changed: a caller's own limit keeps the old resting default.
    expect(fired(trigger({ limitPrice: 142n * 10n ** 18n }))).toEqual({ limit: 142n * 10n ** 18n, ioc: false });
  });

  it("pads the tick-aligned trigger, not the raw one", () => {
    // $143.009 floors to $143.00 first; padding the raw price would bound past a trigger it never armed.
    expect(fired(trigger({ triggerPrice: 143009n * 10n ** 15n })).limit).toBe(13585n * 10n ** 16n);
  });

  it("keeps a stop loss's bound past the trigger it is moved to", () => {
    const update = (triggerType: "take_profit" | "stop_loss") => buildUpdateTrigger({
      orderbookId: ORDERBOOK, triggerOrderId: TX, side: "sell", size: 3n * LOT,
      triggerPrice: 143n * 10n ** 18n, tickPrecision: 10n ** 16n, deadline: 1_700_000_000_000, triggerType,
    });
    expect(fired(update("stop_loss")).limit).toBe(13585n * 10n ** 16n);
    expect(fired(update("take_profit")).limit).toBe(143n * 10n ** 18n);
  });
});

describe("buildOrderWithTriggers", () => {
  /** The `size` each leg of a batch encodes, entry first. */
  const legSizes = (tx: { data: `0x${string}` }) => {
    const { args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
    return (args![0] as `0x${string}`[]).map((data) => encodedSize({ data }));
  };

  const withTp = (over: object = {}) => buildOrderWithTriggers({
    orderbookId: ORDERBOOK,
    side: "buy",
    orderType: "limit",
    price: 10n ** 18n,
    size: OFF_LOT,
    lotSize: LOT,
    takeProfit: { triggerPrice: 2n * 10n ** 18n, ...over },
    deadline: 1_700_000_000_000,
  });

  it("closes exactly the aligned entry size with a full-size TP", () => {
    // Scaling the raw size would leave the TP one lot over the position.
    const [entry, tp] = legSizes(withTp());
    expect(entry).toBe(3n * LOT);
    expect(tp).toBe(-3n * LOT);
  });

  it("floors a fractional TP leg to the lot", () => {
    // A fraction of an aligned size is not aligned: half of 3 lots is 1.5.
    expect(legSizes(withTp({ sizeFraction: 0.5 }))[1]).toBe(-1n * LOT);
  });

  it("arms its stop loss bounded and ioc, and its take profit at the trigger", () => {
    const tx = buildOrderWithTriggers({
      orderbookId: ORDERBOOK, side: "buy", orderType: "limit", price: 10n ** 18n, size: 3n * LOT, lotSize: LOT,
      takeProfit: { triggerPrice: 2n * 10n ** 18n }, stopLoss: { triggerPrice: 10n ** 18n },
      deadline: 1_700_000_000_000,
    });
    const { args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
    const [, tp, sl] = (args![0] as `0x${string}`[]).map((data) => decodeFunctionData({ abi: CLOB_TEST_ABI, data }).args!);
    expect([tp![2], tp![9]]).toEqual([2n * 10n ** 18n, false]);
    expect([sl![2], sl![9]]).toEqual([95n * 10n ** 16n, true]);
  });

  it("ties both exits to the entry at position 0 when tiedToEntry", () => {
    const tx = buildOrderWithTriggers({
      orderbookId: ORDERBOOK, side: "buy", orderType: "limit", price: 10n ** 18n, size: 3n * LOT, lotSize: LOT,
      takeProfit: { triggerPrice: 2n * 10n ** 18n }, stopLoss: { triggerPrice: 10n ** 18n },
      deadline: 1_700_000_000_000, tiedToEntry: true,
    });
    const { args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
    const [, tp, sl] = (args![0] as `0x${string}`[]).map((data) => decodeFunctionData({ abi: CLOB_TEST_ABI, data }));
    for (const leg of [tp!, sl!]) {
      expect(leg.functionName).toBe("submitOrderTrigger");
      expect(leg.args![1]).toBe(`0x${"0".repeat(64)}`);
      expect(leg.args![2]).toBe(-3n * LOT);
    }
    // ioc is the last argument: the stop on its default bound fires ioc, the TP does not.
    expect([tp!.args![8], sl!.args![8]]).toEqual([false, true]);
  });

  it("passes a leg's own ioc through", () => {
    const tx = buildOrderWithTriggers({
      orderbookId: ORDERBOOK, side: "buy", orderType: "limit", price: 10n ** 18n, size: 3n * LOT, lotSize: LOT,
      stopLoss: { triggerPrice: 10n ** 18n, ioc: false }, deadline: 1_700_000_000_000,
    });
    const { args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
    expect(decodeFunctionData({ abi: CLOB_TEST_ABI, data: (args![0] as `0x${string}`[])[1]! }).args![9]).toBe(false);
  });

  it("refuses a tied exit of size 0, which would sink the whole batch", () => {
    expect(() => withTp({ sizeFraction: 0 })).not.toThrow();
    expect(() => buildOrderWithTriggers({
      orderbookId: ORDERBOOK, side: "buy", orderType: "limit", price: 10n ** 18n, size: 3n * LOT, lotSize: LOT,
      takeProfit: { triggerPrice: 2n * 10n ** 18n, sizeFraction: 0 }, deadline: 1_700_000_000_000, tiedToEntry: true,
    })).toThrow(RangeError);
  });
});

describe("buildSubmitTrigger with parentOrder", () => {
  const tied = (parentOrder: Hash | number) => buildSubmitTrigger({
    orderbookId: ORDERBOOK, side: "sell", size: LOT, triggerType: "take_profit", triggerPrice: 10n ** 18n,
    parentOrder, deadline: 1_700_000_000_000,
  });

  it("passes a resting order's id through", () => {
    expect(decodeFunctionData({ abi: CLOB_TEST_ABI, data: tied(TX).data }).args![1]).toBe(TX);
  });

  it("refuses a batch position a batch cannot have", () => {
    expect(() => tied(64)).toThrow(RangeError);
    expect(() => tied(-1)).toThrow(RangeError);
    expect(() => tied(1.5)).toThrow(RangeError);
  });
});

describe("protectivePrice", () => {
  it("refuses a bound outside 0–100%", () => {
    // 10,000 bps or more would put a sell's bound at or below zero.
    expect(() => protectivePrice(10n ** 18n, "sell", 10_000)).toThrow(RangeError);
    expect(() => protectivePrice(10n ** 18n, "sell", -1)).toThrow(RangeError);
    expect(() => protectivePrice(10n ** 18n, "sell", Number.NaN)).toThrow(RangeError);
    expect(protectivePrice(10n ** 18n, "sell", 0)).toBe(10n ** 18n);
  });
});

describe("buildClosePosition", () => {
  it("floors a partial close down, never up", () => {
    // Rounding up would ask to close more than the position holds.
    const tx = buildClosePosition({
      orderbookId: ORDERBOOK,
      side: "long",
      size: OFF_LOT,
      price: 10n ** 18n,
      lotSize: LOT,
      deadline: 1_700_000_000_000,
    });
    expect(encodedSize(tx)).toBe(-3n * LOT);
  });
});

describe("alignLimitPrice", () => {
  const TICK = 10n ** 16n; // 0.01

  it("floors buy prices and ceils sell prices onto the tick", () => {
    const offTick = 100_005n * 10n ** 15n; // 100.005
    expect(alignLimitPrice(offTick, TICK, "buy")).toBe(100_00n * TICK);
    expect(alignLimitPrice(offTick, TICK, "sell")).toBe(100_01n * TICK);
  });

  it("leaves exact tick multiples and zero unchanged for both sides", () => {
    const onTick = 100_00n * TICK;
    expect(alignLimitPrice(onTick, TICK, "buy")).toBe(onTick);
    expect(alignLimitPrice(onTick, TICK, "sell")).toBe(onTick);
    expect(alignLimitPrice(0n, TICK, "buy")).toBe(0n);
    expect(alignLimitPrice(0n, TICK, "sell")).toBe(0n);
  });

  it("handles sub-tick prices and unconstrained (<= 0) ticks", () => {
    expect(alignLimitPrice(1n, 10n, "buy")).toBe(0n);
    expect(alignLimitPrice(1n, 10n, "sell")).toBe(10n);
    expect(alignLimitPrice(123n, 0n, "buy")).toBe(123n);
    expect(alignLimitPrice(123n, 0n, "sell")).toBe(123n);
  });
});

describe("side-aware tick alignment in order and trigger builders", () => {
  const TICK = 10n ** 16n; // 0.01
  const encodedOrderPrice = (tx: { data: `0x${string}` }) =>
    decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data }).args![2] as bigint;
  const encodedTriggerPrices = (tx: { data: `0x${string}` }) => {
    const { functionName, args } = decodeFunctionData({ abi: CLOB_TEST_ABI, data: tx.data });
    if (functionName === "submitTrigger") {
      return { limitPrice: args![2] as bigint, triggerPrice: args![3] as bigint };
    }
    if (functionName === "updateTrigger") {
      return { limitPrice: args![3] as bigint, triggerPrice: args![4] as bigint };
    }
    throw new Error(`unexpected function: ${functionName}`);
  };

  it("ceils a sell limit price and floors a buy limit price in buildSubmitOrder", () => {
    const offTick = 100_005n * 10n ** 15n; // 100.005
    const sellTx = order({ side: "sell", orderType: "limit", price: offTick, tickPrecision: TICK });
    const buyTx = order({ side: "buy", orderType: "limit", price: offTick, tickPrecision: TICK });
    expect(encodedOrderPrice(sellTx)).toBe(100_01n * TICK);
    expect(encodedOrderPrice(buyTx)).toBe(100_00n * TICK);

    // Exact multiples stay unchanged on both sides.
    const onTick = 100_00n * TICK;
    expect(encodedOrderPrice(order({ side: "sell", orderType: "limit", price: onTick, tickPrecision: TICK }))).toBe(onTick);
    expect(encodedOrderPrice(order({ side: "buy", orderType: "limit", price: onTick, tickPrecision: TICK }))).toBe(onTick);
  });

  it("keeps buildClosePosition within the requested slippage bound for both longs and shorts", () => {
    const mark = 100_003n * 10n ** 15n; // 100.003
    const longBound = (mark * 9_500n) / 10_000n; // 95.00285
    const longClose = buildClosePosition({
      orderbookId: ORDERBOOK,
      side: "long",
      size: 10n ** 18n,
      price: mark,
      slippageBps: 500,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedOrderPrice(longClose)).toBe(95_01n * TICK);
    expect(encodedOrderPrice(longClose)).toBeGreaterThanOrEqual(longBound);

    const shortBound = (mark * 10_500n) / 10_000n; // 105.00315
    const shortClose = buildClosePosition({
      orderbookId: ORDERBOOK,
      side: "short",
      size: 10n ** 18n,
      price: mark,
      slippageBps: 500,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedOrderPrice(shortClose)).toBe(105_00n * TICK);
    expect(encodedOrderPrice(shortClose)).toBeLessThanOrEqual(shortBound);
  });

  it("ceils sell limitPrice and floors triggerPrice in buildSubmitTrigger", () => {
    const sellTp = buildSubmitTrigger({
      orderbookId: ORDERBOOK,
      side: "sell",
      size: 10n ** 18n,
      triggerType: "take_profit",
      triggerPrice: 110_005n * 10n ** 15n, // 110.005 -> floors to 110.00
      limitPrice: 109_995n * 10n ** 15n, // 109.995 -> ceils to 110.00
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedTriggerPrices(sellTp)).toEqual({
      triggerPrice: 110_00n * TICK,
      limitPrice: 110_00n * TICK,
    });

    // Default stop-loss protective bound landing off-tick: 100.01 * 0.95 = 95.0095 -> 95.01
    const sellSl = buildSubmitTrigger({
      orderbookId: ORDERBOOK,
      side: "sell",
      size: 10n ** 18n,
      triggerType: "stop_loss",
      triggerPrice: 100_01n * TICK,
      slippageBps: 500,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedTriggerPrices(sellSl)).toEqual({
      triggerPrice: 100_01n * TICK,
      limitPrice: 95_01n * TICK,
    });

    // Buy stop-loss protective bound landing off-tick: 100.01 * 1.05 = 105.0105 -> floors to 105.01
    const buySl = buildSubmitTrigger({
      orderbookId: ORDERBOOK,
      side: "buy",
      size: 10n ** 18n,
      triggerType: "stop_loss",
      triggerPrice: 100_01n * TICK,
      slippageBps: 500,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedTriggerPrices(buySl)).toEqual({
      triggerPrice: 100_01n * TICK,
      limitPrice: 105_01n * TICK,
    });
  });

  it("ceils sell limitPrice and floors buy limitPrice in buildUpdateTrigger", () => {
    const sellUpdate = buildUpdateTrigger({
      orderbookId: ORDERBOOK,
      triggerOrderId: TX,
      side: "sell",
      size: 10n ** 18n,
      triggerType: "take_profit",
      triggerPrice: 110_005n * 10n ** 15n,
      limitPrice: 109_995n * 10n ** 15n,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedTriggerPrices(sellUpdate)).toEqual({
      triggerPrice: 110_00n * TICK,
      limitPrice: 110_00n * TICK,
    });

    const sellSlUpdate = buildUpdateTrigger({
      orderbookId: ORDERBOOK,
      triggerOrderId: TX,
      side: "sell",
      size: 10n ** 18n,
      triggerType: "stop_loss",
      triggerPrice: 100_01n * TICK,
      slippageBps: 500,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedTriggerPrices(sellSlUpdate)).toEqual({
      triggerPrice: 100_01n * TICK,
      limitPrice: 95_01n * TICK,
    });

    const buyUpdate = buildUpdateTrigger({
      orderbookId: ORDERBOOK,
      triggerOrderId: TX,
      side: "buy",
      size: 10n ** 18n,
      triggerType: "take_profit",
      triggerPrice: 90_005n * 10n ** 15n,
      limitPrice: 90_005n * 10n ** 15n,
      tickPrecision: TICK,
      deadline: 1_700_000_000_000,
    });
    expect(encodedTriggerPrices(buyUpdate)).toEqual({
      triggerPrice: 90_00n * TICK,
      limitPrice: 90_00n * TICK,
    });
  });
});

describe("decodeRevertReason", () => {
  it("returns undefined for a non-string payload instead of throwing", () => {
    // −32003 sends an array; non-string payloads used to throw on `data.startsWith`.
    expect(decodeRevertReason([{ error: "Insufficient balance" }])).toBeUndefined();
    expect(decodeRevertReason({ locked: true })).toBeUndefined();
    expect(decodeRevertReason(undefined)).toBeUndefined();
  });
});

describe("sendRawTransaction", () => {
  it("keeps the JSON-RPC code and falls back to the message off an Error(string)", async () => {
    const fetchFn = vi.fn(async () => ({
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32003, message: "rejected by quorum", data: [{ error: "Insufficient balance" }] },
      }),
    })) as unknown as typeof fetch;
    await expect(sendRawTransaction("http://rpc", "0xdeadbeef", { fetch: fetchFn })).rejects.toMatchObject({
      name: "PodTxRevertError",
      reason: "rejected by quorum",
      code: -32003,
    });
  });
});

describe("DelegatedWallet.submit", () => {
  type Reply = { result?: unknown; error?: { code: number; message: string; data?: unknown } } | Error | "hang";

  /** A node behind a load balancer: `eth_sendRawTransaction` answers come off `sends`. */
  async function setup(
    sends: Reply[], nonces: number[], receipts: unknown[] = [null], overrides: Record<string, Reply> = {},
  ) {
    const sent: Hex[] = [];
    const receiptQueries: string[] = [];
    const sentAt: number[] = [];
    const methods: string[] = [];
    const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init!.body)) as { id: number; method: string; params: unknown[] };
      methods.push(req.method);
      let reply: Reply;
      if (overrides[req.method]) reply = overrides[req.method]!;
      else switch (req.method) {
        case "eth_gasPrice": reply = { result: "0x1" }; break;
        case "eth_getTransactionCount": reply = { result: `0x${(nonces.length > 1 ? nonces.shift()! : nonces[0]!).toString(16)}` }; break;
        case "eth_getTransactionReceipt": receiptQueries.push(req.params[0] as string);
          reply = { result: receipts.length > 1 ? receipts.shift() : receipts[0] };
          break;
        case "eth_sendRawTransaction":
          sent.push(req.params[0] as Hex);
          sentAt.push(Date.now());
          reply = sends.shift()!;
          break;
        default: reply = { error: { code: -32601, message: "Method not found" } };
      }
      if (reply === "hang") {
        return new Promise((_, reject) => init!.signal?.addEventListener("abort", () => reject(init!.signal!.reason)));
      }
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...(reply as object) }));
    }) as unknown as typeof fetch;
    const master = privateKeyToAccount(generatePrivateKey());
    const wallet = await createDelegatedWallet({
      master: master.address, chainId: 1293, rpcUrl: "http://rpc", ttlMs: 3_600_000, fetch: fetchFn,
      signTypedData: (td) => master.signTypedData(td),
    });
    return { wallet, sent, sentAt, receiptQueries, methods, signs: () => methods.filter((m) => m === "eth_gasPrice").length };
  }

  const TX_REQ: PodTxRequest = {
    to: CLOB_ADDRESS, data: "0x", value: 0n, type: "eip1559",
    maxPriorityFeePerGas: 0n, gas: 1_000_000n,
  };
  const nonceOf = (raw: Hex) => parseTransaction(raw).nonce;

  const PAST_NONCE: Reply = {
    error: { code: 996, message: "Past nonce: tx nonce 3, expected 4", data: "past_nonce" },
  };

  /** Runs `submit` on fake timers, past the whole 10s budget. */
  const settle = async <T>(start: () => Promise<T>) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const pending = start().catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(11_000);
    return pending;
  };

  it("reads only the gas price and the nonce before the send", async () => {
    const { wallet, sent, methods } = await setup([{ result: "0xok" }], [3]);
    expect(await wallet.submit(TX_REQ)).toBe("0xok");
    expect(methods).toEqual(["eth_gasPrice", "eth_getTransactionCount", "eth_sendRawTransaction"]);
    expect(parseTransaction(sent[0]!)).toMatchObject({
      type: "eip1559", chainId: 1293, nonce: 3, maxFeePerGas: 1n, gas: 1_000_000n, to: CLOB_ADDRESS,
    });
  });

  it("re-signs with a fresh nonce after a rejection on the first attempt, without a receipt check", async () => {
    const { wallet, sent, receiptQueries } = await setup([PAST_NONCE, { result: "0xok" }], [3, 4]);
    expect(await settle(() => wallet.submit(TX_REQ))).toBe("0xok");
    expect(sent.map(nonceOf)).toEqual([3, 4]);
    expect(receiptQueries).toEqual([]);
  });

  it("polls the receipt after a transport error then a past-nonce rejection", async () => {
    const { wallet, sent, receiptQueries, signs } = await setup(
      [new TypeError("fetch failed"), PAST_NONCE], [3], [null, null, { ...base, blockNumber: "0x1" }],
    );
    const hash = await settle(() => wallet.submit(TX_REQ));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(hash).toBe(keccak256(sent[0]!));
    expect(receiptQueries).toEqual([hash, hash, hash]);
    expect(signs()).toBe(1);
  });

  it("reports delivery unknown, without re-signing, when no receipt appears", async () => {
    const { wallet, sent, signs } = await setup([new TypeError("fetch failed"), PAST_NONCE], [3]);
    const err = await settle(() => wallet.submit(TX_REQ));
    expect(err).toBeInstanceOf(PodDeliveryUnknownError);
    expect((err as PodDeliveryUnknownError).txHash).toBe(keccak256(sent[0]!));
    expect(sent).toHaveLength(2);
    expect(signs()).toBe(1);
  });

  it("resends the same bytes after a transport error", async () => {
    const { wallet, sent } = await setup([new TypeError("fetch failed"), { result: "0xok" }], [3]);
    expect(await settle(() => wallet.submit(TX_REQ))).toBe("0xok");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
  });

  it("backs off 250ms, 500ms, then 1s between attempts", async () => {
    const down = new TypeError("fetch failed");
    const { wallet, sentAt } = await setup([down, down, down, down, { result: "0xok" }], [3]);
    expect(await settle(() => wallet.submit(TX_REQ))).toBe("0xok");
    expect(sentAt.slice(1).map((t, i) => t - sentAt[i]!)).toEqual([250, 500, 1000, 1000]);
  });

  it("aborts each hung send at 5s and reports delivery unknown when nothing lands", async () => {
    const { wallet, sent, signs } = await setup(["hang", "hang"], [3]);
    const err = await settle(() => wallet.submit(TX_REQ));
    expect(err).toBeInstanceOf(PodDeliveryUnknownError);
    expect((err as PodDeliveryUnknownError).txHash).toBe(keccak256(sent[0]!));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(signs()).toBe(1);
  });

  it("returns the hash of a hung send once its receipt appears", async () => {
    const { wallet, sent, signs } = await setup(["hang", PAST_NONCE], [3], [null, null, null, { ...base, blockNumber: "0x1" }]);
    const hash = await settle(() => wallet.submit(TX_REQ));
    expect(hash).toBe(keccak256(sent[0]!));
    expect(signs()).toBe(1);
  });

  it.each(["eth_gasPrice", "eth_getTransactionCount"])("reads in parallel and gives up within the budget when %s hangs", async (method) => {
    const { wallet, sent, methods } = await setup([], [3], [null], { [method]: "hang" });
    const err = await settle(() => wallet.submit(TX_REQ));
    expect(String(err)).toContain("submit gave up after 10s");
    expect(methods).toEqual(["eth_gasPrice", "eth_getTransactionCount"]);
    expect(sent).toHaveLength(0);
  });

  it("reports delivery unknown when the receipt poll hangs", async () => {
    const { wallet, sent } = await setup([new TypeError("fetch failed"), PAST_NONCE], [3], [null], {
      eth_getTransactionReceipt: "hang",
    });
    const err = await settle(() => wallet.submit(TX_REQ));
    expect(err).toBeInstanceOf(PodDeliveryUnknownError);
    expect((err as PodDeliveryUnknownError).txHash).toBe(keccak256(sent[0]!));
  });

  it("does not retry a -32000 validation failure, even one about a nonce", async () => {
    const { wallet, sent } = await setup([
      { error: { code: -32000, message: "transaction validation failed", data: "Past nonce: tx nonce 3, expected 4" } },
    ], [3]);
    await expect(wallet.submit(TX_REQ)).rejects.toBeInstanceOf(PodTxRevertError);
    expect(sent).toHaveLength(1);
  });

  it("does not retry an execution revert", async () => {
    const { wallet, sent } = await setup([
      { error: { code: 3, message: "execution reverted", data: "0x" } },
    ], [3]);
    await expect(wallet.submit(TX_REQ)).rejects.toBeInstanceOf(PodTxRevertError);
    expect(sent).toHaveLength(1);
  });

  it.each(["eth_gasPrice", "eth_getTransactionCount"])("does not retry a JSON-RPC error from %s", async (method) => {
    const { wallet, sent, signs } = await setup([], [3], [null], {
      [method]: { error: { code: -32000, message: `${method} unavailable` } },
    });
    const err = await settle(() => wallet.submit(TX_REQ));
    expect(String(err)).toContain(`${method} unavailable`);
    expect(signs()).toBe(1);
    expect(sent).toHaveLength(0);
  });
});

describe("sendRawTransaction", () => {
  it("keeps the JSON-RPC error code on the rejection", async () => {
    const fetchFn = (async () => new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1, error: { code: 996, message: "Account has pending transaction", data: "account_pending" },
    }))) as unknown as typeof fetch;
    const err = await sendRawTransaction("http://rpc", "0x01", { fetch: fetchFn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PodTxRevertError);
    expect(err).toMatchObject({ code: 996, data: "account_pending", reason: "Account has pending transaction" });
  });
});

describe("mint", () => {
  it("encodes mint(address, (address, uint256)[], uint128 deadline) for the faucet", async () => {
    let raw: Hex | undefined;
    const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init!.body)) as { method: string; params: unknown[] };
      if (req.method === "eth_sendRawTransaction") raw = req.params[0] as Hex;
      const result = req.method === "eth_gasPrice" ? "0x1"
        : req.method === "eth_sendRawTransaction" ? TX
        : { ...base, blockNumber: "0x1" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    }) as unknown as typeof fetch;
    const to = "0x00000000000000000000000000000000000000aa" as const;
    const before = BigInt(Date.now()) * 1000n;
    await mint({ rpcUrl: "http://rpc", chainId: 1293, to, tokens: [{ amount: 5n }], fetch: fetchFn });

    const tx = parseTransaction(raw!);
    expect(tx.to?.toLowerCase()).toBe(MINT_ADDRESS.toLowerCase());
    const abi = parseAbi(["function mint(address to, (address token, uint256 amount)[] tokens, uint128 deadline)"]);
    expect(tx.data!.slice(0, 10)).toBe(toFunctionSelector(abi[0]));
    const { args } = decodeFunctionData({ abi, data: tx.data! });
    expect(args[0].toLowerCase()).toBe(to);
    expect(args[1]).toEqual([{ token: NATIVE_USD_ADDRESS, amount: 5n }]);
    expect(args[2]).toBeGreaterThan(before);
  });
});
