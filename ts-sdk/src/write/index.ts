// Write helpers: build unsigned pod transactions and derive order ids. These
// are pure encoding — no wallet, no key, no nonce ownership. The consumer signs
// + broadcasts the returned request with whatever wallet it has
// (walletClient.sendTransaction / eth_sendTransaction / Privy).
//
// Two deliberate exceptions hold keys, both scoped to this `/write` entry so
// read-only consumers never bundle signing code:
//  - `mint` (below): the faucet is gas-exempt and signer-irrelevant, so it
//    signs with a one-shot throwaway key.
//  - `createDelegatedWallet` (./delegation.js): custody of the ephemeral
//    trading key, closed over — see the invariant there.

import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, keccak256, numberToHex, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hash, Hex, MarketId } from "../types/public.js";
import { rpc, tryRpc } from "../transport/jsonrpc.js";
// In codec/ so the read entry reaches it too; re-exported so all three align* are here.
import { alignSize } from "../codec/units.js";

export { alignSize };

/** The CLOB precompile (chain id 1293 / 0x50d). */
export const CLOB_ADDRESS: Address = "0x50d0000000000000000000000000000000000002";

/** The bridge precompile. */
export const BRIDGE_ADDRESS: Address = "0x50d0000000000000000000000000000000000001";

const CLOB_ABI = parseAbi([
  "function submitOrder(bytes32 orderbookId, int256 size, uint256 price, uint8 orderType, uint128 deadline, uint128 ttl, bool reduceOnly, bool ioc)",
  "function cancel(bytes32 orderbookId, bytes32 canceledOrder, uint128 deadline)",
  "function update(bytes32 orderbookId, bytes32 updatedOrder, uint256 newSize, uint256 newPrice, address token, uint128 deadline)",
  "function updateV2(bytes32 orderbookId, bytes32 updatedOrder, uint256 newSize, uint256 newPrice, uint128 deadline, uint128 ttl)",
  // TriggerType { TakeProfit=0, StopLoss=1 } ; TriggerGrouping { None=0, Position=1 }
  "function submitTrigger(bytes32 orderbookId, int256 size, uint256 limitPrice, uint256 triggerPrice, uint8 triggerType, uint8 grouping, uint128 deadline, uint128 ttl, bool reduceOnly, bool ioc)",
  "function submitOrderTrigger(bytes32 orderbookId, bytes32 parentOrder, int256 size, uint256 limitPrice, uint256 triggerPrice, uint8 triggerType, uint128 deadline, uint128 ttl, bool ioc)",
  "function cancelTrigger(bytes32 orderbookId, bytes32 triggerOrder, uint128 deadline)",
  "function updateTrigger(bytes32 orderbookId, bytes32 triggerOrder, int256 newSize, uint256 newLimitPrice, uint256 newTriggerPrice, uint128 deadline)",
  "function submitBatch(bytes[] inner)",
]);

const BRIDGE_ABI = parseAbi([
  "function withdraw(address token, address to, uint256 amount, uint128 deadline)",
]);

/** ~10 years in microseconds — default far-future expiry for resting orders. */
const FAR_US = 10n * 365n * 24n * 3600n * 1_000_000n;

export interface SubmitOrderParams {
  orderbookId: MarketId;
  side: "buy" | "sell"; // buy/long → +size, sell/short → −size
  orderType: "limit" | "market";
  price: bigint; // 1e18-scaled
  size: bigint; // 1e18-scaled magnitude (sign is applied from `side`)
  /**
   * Market `tick_precision`. When given, `price` is floored to a multiple of it
   * — the CLOB rejects prices that aren't tick-aligned (e.g. a raw oracle mark
   * like 49999.99999999999). Pass `market.tickPrecision`.
   */
  tickPrecision?: bigint;
  /**
   * Market `lot_size`. When given, `size` is floored to a multiple of it — the CLOB
   * rejects a size off the lot grid (`size_off_lot`). Pass `market.lotSize`.
   */
  lotSize?: bigint;
  /**
   * Market auction interval in microseconds (`market.auctionIntervalMs * 1000`).
   * The CLOB requires `deadline` to be a multiple of it ("Deadline is not aligned
   * to auction interval"); when given, deadline & ttl are floored to it.
   */
  auctionIntervalUs?: number;
  reduceOnly?: boolean;
  /**
   * Immediate-or-cancel. Defaults to `true` for a market order and `false` for
   * a limit order. Set `false` on a market order to let it rest at `price` (its
   * slippage cap) until `ttl`; a network that has not enabled resting market
   * orders rejects that ("market orders must be immediate-or-cancel").
   */
  ioc?: boolean;
  deadline?: number; // ms; default far future
  ttl?: number; // ms; default far future
}

/** Floor a price to a multiple of the tick. */
export function alignPrice(price: bigint, tick: bigint): bigint {
  return tick > 0n ? (price / tick) * tick : price;
}

/**
 * Align an order's limit (or protective) price to the tick in the side-safe direction:
 * buys floor so they never pay more than asked; sells ceil so they never fill below
 * the requested price or accept more slippage than requested.
 */
export function alignLimitPrice(price: bigint, tick: bigint, side: "buy" | "sell"): bigint {
  const floored = alignPrice(price, tick);
  return side === "sell" && floored < price ? floored + tick : floored;
}

/** Floor a microsecond timestamp to a multiple of the auction interval. */
export function alignDeadline(us: bigint, intervalUs: bigint): bigint {
  return intervalUs > 0n ? (us / intervalUs) * intervalUs : us;
}

/** An unsigned transaction request — hand to `walletClient.sendTransaction`. */
export interface PodTxRequest {
  to: Address;
  data: Hex;
  value: bigint;
  type: "eip1559";
  maxPriorityFeePerGas: bigint;
  gas: bigint;
  // maxFeePerGas is supplied by the caller (pod base fee, from eth_maxFeePerGas).
}

function us(ms: number | undefined, fallback: bigint): bigint {
  return ms === undefined ? fallback : BigInt(Math.trunc(ms)) * 1000n;
}

export function buildSubmitOrder(p: SubmitOrderParams): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  // Align the magnitude before the sign: flooring a negative rounds it the wrong way.
  const size = p.lotSize ? alignSize(p.size, p.lotSize) : p.size;
  const signedSize = p.side === "sell" ? -size : size;
  const price = p.tickPrecision ? alignLimitPrice(p.price, p.tickPrecision, p.side) : p.price;
  const interval = p.auctionIntervalUs ? BigInt(p.auctionIntervalUs) : 0n;
  const deadline = alignDeadline(us(p.deadline, nowUs + FAR_US), interval);
  const ttl = alignDeadline(us(p.ttl, nowUs + FAR_US + 30n * 24n * 3600n * 1_000_000n), interval);
  const data = encodeFunctionData({
    abi: CLOB_ABI,
    functionName: "submitOrder",
    args: [
      p.orderbookId,
      signedSize,
      price,
      p.orderType === "market" ? 1 : 0, // OrderType { Limit=0, Market=1 }
      deadline,
      ttl,
      p.reduceOnly ?? false,
      p.ioc ?? p.orderType === "market",
    ],
  }) as Hex;
  return { to: CLOB_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

export function buildCancelOrder(
  orderbookId: MarketId,
  orderId: Hash,
  opts?: { deadline?: number; auctionIntervalUs?: number },
): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  const interval = opts?.auctionIntervalUs ? BigInt(opts.auctionIntervalUs) : 0n;
  const deadline = alignDeadline(us(opts?.deadline, nowUs + FAR_US), interval);
  const data = encodeFunctionData({
    abi: CLOB_ABI,
    functionName: "cancel",
    args: [orderbookId, orderId, deadline],
  }) as Hex;
  return { to: CLOB_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

// --- broadcasting ---
//
// Signing stays with the consumer's wallet (viem / Privy / MetaMask). What IS
// pod-specific — and worth centralizing — is how a reverted CLOB tx surfaces:
// the CLOB validates orders only on execution, so a high-level send returns
// "execution reverted for an unknown reason" with the revert data dropped. We
// broadcast the already-signed tx with a raw eth_sendRawTransaction (which
// preserves the Solidity `Error(string)` payload) and decode the real message.

/** Solidity `Error(string)` selector — `bytes4(keccak256("Error(string)"))`. */
const ERROR_SELECTOR = "0x08c379a0";

/**
 * A rejected pod transaction. `data`'s shape follows `code`: −32000 validation (string),
 * 3 execution revert (`Error(string)`, decoded into `reason`), −32003 rejection quorum
 * (array).
 */
export class PodTxRevertError extends Error {
  constructor(public reason: string, public data?: unknown, public code?: number) {
    super(reason);
    this.name = "PodTxRevertError";
  }
}

/**
 * Decode a Solidity `Error(string)` revert payload into its message (e.g.
 * "Deadline is not aligned to auction interval"). Returns undefined when `data`
 * isn't an `Error(string)` payload — use this directly if you broadcast through
 * your own provider and just want to translate the revert data.
 *
 * `unknown` because only code 3 sends a string; the other shapes reach this too.
 */
export function decodeRevertReason(data: unknown): string | undefined {
  if (typeof data !== "string" || !data.startsWith(ERROR_SELECTOR)) return undefined;
  try {
    return decodeAbiParameters([{ type: "string" }], `0x${data.slice(10)}` as Hex)[0];
  } catch {
    return undefined;
  }
}

/**
 * Broadcast a SIGNED, serialized transaction via raw `eth_sendRawTransaction`
 * and return its hash, throwing a {@link PodTxRevertError} with the decoded CLOB
 * reason on revert. Transport-only — the consumer signs with its own wallet
 * (`walletClient.signTransaction(...)`), then hands the serialized tx here.
 */
export async function sendRawTransaction(
  rpcUrl: string,
  signedTx: Hex,
  opts?: { fetch?: typeof fetch; signal?: AbortSignal },
): Promise<Hash> {
  const doFetch = opts?.fetch ?? fetch;
  const res = await doFetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [signedTx] }),
    signal: opts?.signal,
  });
  const json = (await res.json()) as { result?: Hash; error?: { code?: number; message?: string; data?: unknown } };
  if (json.error) {
    const reason = decodeRevertReason(json.error.data) ?? json.error.message ?? "transaction failed";
    throw new PodTxRevertError(reason, json.error.data, json.error.code);
  }
  if (!res.ok || !json.result) throw new Error(`eth_sendRawTransaction: HTTP ${res.status}, no result`);
  return json.result;
}

export interface UpdateOrderParams {
  orderbookId: MarketId;
  /** The resting order's id (`Order.id`) — modified in place, keeps the same id. */
  orderId: Hash;
  /** New price, 1e18-scaled. Floored to `tickPrecision` when given. */
  price: bigint;
  /**
   * New size MAGNITUDE, 1e18-scaled. The side is unchanged — the engine reuses
   * the resting order's side — so the sign is ignored. Must be non-zero.
   */
  size: bigint;
  /**
   * Collateral/quote token. The engine derives the real side & token from the
   * resting order, so this is effectively informational; pass `market.quote.address`
   * (the native USD address for perps).
   */
  token: Address;
  tickPrecision?: bigint;
  lotSize?: bigint;
  auctionIntervalUs?: number;
  deadline?: number; // ms; default far future
  /**
   * The order's new end time (ms), like {@link SubmitOrderParams.ttl}; floored to the
   * auction interval when given. It may move the end later or earlier. Omitted keeps
   * the order's end and sends `update`; given, it sends `updateV2`, which a network
   * refuses until it has activated it ("updateV2 is not active yet"), and refuses an
   * end less than one auction interval after the batch that includes it ("Order TTL
   * is too short").
   */
  ttl?: number;
}

/**
 * Amend a resting order's price, size and optionally end in place via the CLOB's
 * native `update`/`updateV2` (no cancel+resubmit, so the order keeps its id and
 * queue identity). Aligns price to the tick, size to the lot, and deadline and ttl
 * to the auction interval, like {@link buildSubmitOrder}.
 */
export function buildUpdateOrder(p: UpdateOrderParams): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  const price = p.tickPrecision ? alignPrice(p.price, p.tickPrecision) : p.price;
  const mag = p.size < 0n ? -p.size : p.size; // contract takes an unsigned magnitude
  const size = p.lotSize ? alignSize(mag, p.lotSize) : mag;
  const interval = p.auctionIntervalUs ? BigInt(p.auctionIntervalUs) : 0n;
  const deadline = alignDeadline(us(p.deadline, nowUs + FAR_US), interval);
  const data = (p.ttl === undefined
    ? encodeFunctionData({
        abi: CLOB_ABI,
        functionName: "update",
        args: [p.orderbookId, p.orderId, size, price, p.token, deadline],
      })
    : encodeFunctionData({
        abi: CLOB_ABI,
        functionName: "updateV2",
        args: [p.orderbookId, p.orderId, size, price, deadline, alignDeadline(us(p.ttl, 0n), interval)],
      })) as Hex;
  return { to: CLOB_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

// --- TP/SL triggers (perp-only) ---------------------------------------------
//
// A trigger is an *armed* limit order: when the pair's mark price crosses
// `triggerPrice` in the direction implied by `triggerType` and the sign of the
// size, the venue emits a regular limit order. To attach a TP/SL to a position,
// the trigger's side is the CLOSING side (opposite the position), `reduceOnly`,
// and `grouping: "position"` so it's auto-cancelled when the position closes.
//
// Direction matrix (is_buy = size > 0):
//   buy  + take_profit → fires when mark <= triggerPrice
//   buy  + stop_loss   → fires when mark >= triggerPrice
//   sell + take_profit → fires when mark >= triggerPrice
//   sell + stop_loss   → fires when mark <= triggerPrice

/** Triggers expire at most this long after their deadline (CLOB TRIGGER_MAX_TTL). */
const TRIGGER_TTL_US = 29n * 24n * 3600n * 1_000_000n; // 29d, just under the 30d cap

/** Default slippage bound for an order that closes a position at market: `buildClosePosition`'s,
 * and a fired stop loss's. */
export const CLOSE_SLIPPAGE_BPS = 500;

/**
 * The limit a fired trigger takes when none is given. A take profit fires once the mark
 * has reached it, so a limit at the trigger already crosses. A stop loss fires once the
 * mark is past it, where a limit at the trigger rests on the wrong side of the book and
 * never fills — so it gets a protective bound past the trigger, like a market order. With the
 * default ioc, a gap past the bound fills what it can and cancels the rest: the stop is spent.
 */
function firedLimit(
  triggerType: "take_profit" | "stop_loss" | undefined,
  side: "buy" | "sell",
  triggerPrice: bigint,
  slippageBps = CLOSE_SLIPPAGE_BPS,
): bigint {
  return triggerType === "stop_loss" ? protectivePrice(triggerPrice, side, slippageBps) : triggerPrice;
}

export interface SubmitTriggerParams {
  orderbookId: MarketId;
  /** Side of the order that fires: buy → +size, sell → −size. */
  side: "buy" | "sell";
  size: bigint; // magnitude, 1e18-scaled (sign applied from `side`)
  triggerType: "take_profit" | "stop_loss";
  /** Mark-price level that arms the fire, 1e18-scaled. Floored to the tick. */
  triggerPrice: bigint;
  /** Limit price of the fired order. Defaults to `triggerPrice` for a take profit, and for a
   * stop loss to `triggerPrice` padded by `slippageBps` against the side. Floored to the tick. */
  limitPrice?: bigint;
  /** A stop loss's slippage bound when `limitPrice` is not given. Default {@link CLOSE_SLIPPAGE_BPS}. */
  slippageBps?: number;
  /**
   * Ties the trigger to one of your perp orders (`submitOrderTrigger`): it closes at most what that
   * order filled, and goes if the order leaves the book unfilled. The order's id, or inside a
   * `submitBatch` the position of its `submitOrder` leg (0 for the first). A tied trigger is always
   * reduce-only and takes no `grouping`, so those two are ignored; its `size` must be non-zero.
   * A batch position only works inside a `submitBatch`: sent alone, the node rejects the transaction.
   * On a spot market the node rejects it too, and inside a batch the entry with it.
   */
  parentOrder?: Hash | number;
  /** "position" (default) auto-cancels with the position; "none" is standalone. */
  grouping?: "none" | "position";
  reduceOnly?: boolean; // default true
  /** Default true for a stop loss on its default limit (fills within its bound or cancels, as a
   * market order); false otherwise, including a stop given its own `limitPrice`. */
  ioc?: boolean;
  tickPrecision?: bigint;
  lotSize?: bigint;
  auctionIntervalUs?: number;
  deadline?: number; // ms; default far future
  /** Armed lifetime as a duration in ms (capped at ~30d by the CLOB); default 29d. */
  ttlMs?: number;
}

export function buildSubmitTrigger(p: SubmitTriggerParams): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  const size = p.lotSize ? alignSize(p.size, p.lotSize) : p.size;
  const signedSize = p.side === "sell" ? -size : size;
  const triggerPrice = p.tickPrecision ? alignPrice(p.triggerPrice, p.tickPrecision) : p.triggerPrice;
  const rawLimit = p.limitPrice ?? firedLimit(p.triggerType, p.side, triggerPrice, p.slippageBps);
  const limitPrice = p.tickPrecision ? alignLimitPrice(rawLimit, p.tickPrecision, p.side) : rawLimit;
  const interval = p.auctionIntervalUs ? BigInt(p.auctionIntervalUs) : 0n;
  const deadline = alignDeadline(us(p.deadline, nowUs + FAR_US), interval);
  // ttl as a RELATIVE duration (< deadline ⇒ the CLOB reads it relative to the deadline).
  const ttl = p.ttlMs !== undefined ? BigInt(Math.trunc(p.ttlMs)) * 1000n : TRIGGER_TTL_US;
  const triggerType = p.triggerType === "stop_loss" ? 1 : 0; // TriggerType
  const ioc = p.ioc ?? (p.triggerType === "stop_loss" && p.limitPrice === undefined);
  const data = (p.parentOrder === undefined
    ? encodeFunctionData({
      abi: CLOB_ABI,
      functionName: "submitTrigger",
      args: [
        p.orderbookId, signedSize, limitPrice, triggerPrice, triggerType,
        (p.grouping ?? "position") === "position" ? 1 : 0, // TriggerGrouping
        deadline, ttl, p.reduceOnly ?? true, ioc,
      ],
    })
    : encodeFunctionData({
      abi: CLOB_ABI,
      functionName: "submitOrderTrigger",
      args: [p.orderbookId, parentRef(p.parentOrder, signedSize), signedSize, limitPrice, triggerPrice, triggerType, deadline, ttl, ioc],
    })) as Hex;
  return { to: CLOB_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

/** The node rejects a zero-size tied trigger, and in a batch the entry with it, so fail here instead. */
function parentRef(parent: Hash | number, size: bigint): Hex {
  if (size === 0n) throw new RangeError("a trigger tied to an order needs a non-zero size");
  if (typeof parent === "string") return parent;
  if (!Number.isInteger(parent) || parent < 0 || parent >= 64) throw new RangeError(`batch position must be 0–63, got ${parent}`);
  return numberToHex(parent, { size: 32 });
}

export function buildCancelTrigger(
  orderbookId: MarketId,
  triggerOrderId: Hash,
  opts?: { deadline?: number; auctionIntervalUs?: number },
): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  const interval = opts?.auctionIntervalUs ? BigInt(opts.auctionIntervalUs) : 0n;
  const deadline = alignDeadline(us(opts?.deadline, nowUs + FAR_US), interval);
  const data = encodeFunctionData({
    abi: CLOB_ABI,
    functionName: "cancelTrigger",
    args: [orderbookId, triggerOrderId, deadline],
  }) as Hex;
  return { to: CLOB_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

export interface UpdateTriggerParams {
  orderbookId: MarketId;
  triggerOrderId: Hash;
  side: "buy" | "sell"; // sign of newSize; grouping can't change via update
  /** Magnitude. For a trigger tied to an order it is the size left to close, not the total, and not
   * 0 (`trigger_attached_size_zero`); once the parent left the book, at most the group's budget
   * (`group_order_above_budget`). */
  size: bigint;
  triggerPrice: bigint;
  /** Defaults as {@link SubmitTriggerParams.limitPrice}. */
  limitPrice?: bigint;
  /** The trigger's type, which `update` cannot change. Required: a stop keeps the `ioc` it was armed
   * with, so moving it with a limit back at the trigger would fire an ioc that cannot fill. */
  triggerType: "take_profit" | "stop_loss";
  slippageBps?: number;
  tickPrecision?: bigint;
  lotSize?: bigint;
  auctionIntervalUs?: number;
  deadline?: number;
}

export function buildUpdateTrigger(p: UpdateTriggerParams): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  const size = p.lotSize ? alignSize(p.size, p.lotSize) : p.size;
  const signedSize = p.side === "sell" ? -size : size;
  const triggerPrice = p.tickPrecision ? alignPrice(p.triggerPrice, p.tickPrecision) : p.triggerPrice;
  const rawLimit = p.limitPrice ?? firedLimit(p.triggerType, p.side, triggerPrice, p.slippageBps);
  const limitPrice = p.tickPrecision ? alignLimitPrice(rawLimit, p.tickPrecision, p.side) : rawLimit;
  const interval = p.auctionIntervalUs ? BigInt(p.auctionIntervalUs) : 0n;
  const deadline = alignDeadline(us(p.deadline, nowUs + FAR_US), interval);
  const data = encodeFunctionData({
    abi: CLOB_ABI,
    functionName: "updateTrigger",
    args: [p.orderbookId, p.triggerOrderId, signedSize, limitPrice, triggerPrice, deadline],
  }) as Hex;
  return { to: CLOB_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

// --- batching (submitBatch) -------------------------------------------------
//
// `submitBatch(bytes[] inner)` carries several single-intent calls in ONE signed
// tx. Each `inner[i]` is the ABI-encoded calldata of an existing intent
// (submitOrder, submitTrigger, cancel, …); its `sequence` (the index in `inner`)
// feeds `OrderId::new(signer, nonce, sequence)`. The CLOB requires every
// deadline-bearing leg to share ONE deadline — build the legs with the same
// `deadline` (see `buildOrderWithTriggers`, which does this for you).

/** ~10 years in ms — default far-future deadline shared by batched legs. */
const FAR_MS = 10 * 365 * 24 * 3600 * 1000;

/**
 * Scale a 1e18 size by a 0..1 fraction (e.g. close 50% of a position), floored to the lot.
 * The fraction's own 1e-6 resolution is no substitute — that is a proportion, the lot is
 * an absolute step, and only the lot is what the CLOB checks.
 */
function scaleSize(size: bigint, fraction: number, lot?: bigint): bigint {
  const f = Math.max(0, Math.min(1, fraction));
  const scaled = (size * BigInt(Math.round(f * 1_000_000))) / 1_000_000n;
  return lot ? alignSize(scaled, lot) : scaled;
}

/** Wrap already-built legs into one `submitBatch` tx. Pass leg requests (their
 * `data` is used) or raw calldata. Legs must share a deadline (the CLOB enforces
 * it). Gas scales with the leg count. */
export function buildSubmitBatch(
  legs: Array<PodTxRequest | Hex>,
  opts?: { gas?: bigint },
): PodTxRequest {
  const inner = legs.map((l) => {
    if (typeof l === "string") return l;
    if (l.to.toLowerCase() !== CLOB_ADDRESS) {
      throw new Error(`submitBatch carries CLOB calls only, not a call to ${l.to}`);
    }
    return l.data;
  });
  const data = encodeFunctionData({
    abi: CLOB_ABI,
    functionName: "submitBatch",
    args: [inner],
  }) as Hex;
  return {
    to: CLOB_ADDRESS,
    data,
    value: 0n,
    type: "eip1559",
    maxPriorityFeePerGas: 0n,
    gas: opts?.gas ?? BigInt(Math.max(1, inner.length)) * 1_000_000n,
  };
}

export interface OrderTrigger {
  /** Mark-price level that arms the fire (1e18). Floored to the tick. */
  triggerPrice: bigint;
  /** Fired limit price; defaults as {@link SubmitTriggerParams.limitPrice}. Floored to the tick. */
  limitPrice?: bigint;
  /** A stop loss's slippage bound when `limitPrice` is not given. Default {@link CLOSE_SLIPPAGE_BPS}. */
  slippageBps?: number;
  /** Defaults as {@link SubmitTriggerParams.ioc}. */
  ioc?: boolean;
  /** Fraction of the entry size to close, 0..1 (default 1 = whole position; with `tiedToEntry`,
   * the most it closes of the entry's fills). */
  sizeFraction?: number;
}

export interface OrderWithTriggersParams {
  orderbookId: MarketId;
  /** Entry side: buy → long, sell → short. */
  side: "buy" | "sell";
  orderType: "limit" | "market";
  price: bigint; // entry price, 1e18
  size: bigint; // entry size magnitude, 1e18
  takeProfit?: OrderTrigger;
  stopLoss?: OrderTrigger;
  tickPrecision?: bigint;
  lotSize?: bigint;
  auctionIntervalUs?: number;
  reduceOnly?: boolean; // entry reduceOnly (rare); triggers are always reduceOnly
  ioc?: boolean;
  deadline?: number; // ms; shared by every leg (default far future)
  orderTtl?: number; // ms
  triggerTtlMs?: number; // ms; armed lifetime (capped ~30d)
  /**
   * Tie the TP/SL to the entry order (`submitOrderTrigger`) instead of the position: they close at
   * most what the entry filled, never an older position, and go if the entry leaves the book
   * unfilled. Their size can then not be 0. Perp markets only.
   * Each must reach the market's minimum order value at its limit price (size × limit), or the node
   * refuses that exit and the entry still goes. A stop's limit lies past its trigger, so check that.
   */
  tiedToEntry?: boolean;
}

/**
 * Build ONE transaction that places an entry order and arms its TP/SL together.
 * With either trigger present it batches `submitOrder` + `submitTrigger`(s) via
 * `submitBatch` under a shared deadline; with neither it's a plain `submitOrder`.
 *
 * Triggers close the entry position: opposite side, `reduceOnly`,
 * `grouping: "position"` (so a partial fill — and the eventual close — keep the
 * triggers consistent), size = entry size × `sizeFraction`. With `tiedToEntry` they are tied to
 * the entry order instead.
 */
export function buildOrderWithTriggers(p: OrderWithTriggersParams): PodTxRequest {
  const deadline = p.deadline ?? Date.now() + FAR_MS;
  // Align once and hand the same size to entry and triggers: flooring only inside
  // `buildSubmitOrder` would leave a whole-size trigger one lot over the position.
  const size = p.lotSize ? alignSize(p.size, p.lotSize) : p.size;
  const order = buildSubmitOrder({
    orderbookId: p.orderbookId,
    side: p.side,
    orderType: p.orderType,
    price: p.price,
    size,
    tickPrecision: p.tickPrecision,
    lotSize: p.lotSize,
    auctionIntervalUs: p.auctionIntervalUs,
    reduceOnly: p.reduceOnly,
    ioc: p.ioc,
    deadline,
    ttl: p.orderTtl,
  });
  const closeSide: "buy" | "sell" = p.side === "buy" ? "sell" : "buy";
  const trigLeg = (t: OrderTrigger, triggerType: "take_profit" | "stop_loss") =>
    buildSubmitTrigger({
      orderbookId: p.orderbookId,
      side: closeSide,
      size: scaleSize(size, t.sizeFraction ?? 1, p.lotSize),
      triggerType,
      triggerPrice: t.triggerPrice,
      limitPrice: t.limitPrice,
      slippageBps: t.slippageBps,
      ioc: t.ioc,
      grouping: "position",
      reduceOnly: true,
      parentOrder: p.tiedToEntry ? 0 : undefined, // the entry is leg 0
      tickPrecision: p.tickPrecision,
      lotSize: p.lotSize,
      auctionIntervalUs: p.auctionIntervalUs,
      deadline,
      ttlMs: p.triggerTtlMs,
    });
  const legs: PodTxRequest[] = [order];
  if (p.takeProfit) legs.push(trigLeg(p.takeProfit, "take_profit"));
  if (p.stopLoss) legs.push(trigLeg(p.stopLoss, "stop_loss"));
  return legs.length === 1 ? order : buildSubmitBatch(legs);
}

/**
 * Protective bound for a market order: the worst price it may fill at. A CLOB
 * market order's `price` IS its slippage bound, so submit at the reference
 * price padded by `slippageBps` (buy pays up to +bps, sell accepts down to
 * −bps) — tight enough to protect, loose enough to actually cross.
 */
export function protectivePrice(price: bigint, side: "buy" | "sell", slippageBps: number): bigint {
  // 10,000 or more would put a sell's bound at or below zero.
  if (!(slippageBps >= 0 && slippageBps < 10_000)) throw new RangeError(`slippageBps must be in [0, 10000), got ${slippageBps}`);
  const bps = BigInt(Math.trunc(slippageBps));
  const SCALE = 10_000n;
  return (price * (side === "buy" ? SCALE + bps : SCALE - bps)) / SCALE;
}

export interface ClosePositionParams {
  orderbookId: MarketId;
  /** The position's current side (long → close with a sell; short → buy). */
  side: "long" | "short";
  /** Position size magnitude to close (1e18). */
  size: bigint;
  /** Current mark price (1e18) — the protective price is derived from it. */
  price: bigint;
  /** Slippage bound in basis points for the market close. Default {@link CLOSE_SLIPPAGE_BPS} (5%). */
  slippageBps?: number;
  tickPrecision?: bigint;
  /** Market `lot_size`. A partial close is a fraction of the position and lands off the
   * lot grid for most fractions; flooring leaves at most one lot open, which `reduceOnly`
   * already makes the safe direction. */
  lotSize?: bigint;
  auctionIntervalUs?: number;
  deadline?: number; // ms; pass a shared value when batching closes
}

/**
 * Close (flatten) a perp position: a reduce-only **market** order on the
 * opposite side for the full size. A market order's `price` is a slippage
 * bound, so it's set to mark ∓ `slippageBps` (sell accepts lower, buy pays
 * higher) to guarantee it crosses and fills. `reduceOnly` guarantees it only
 * shrinks the position, never flips it. Batch several with
 * {@link buildSubmitBatch} (shared `deadline`) to close everything in one tx.
 */
export function buildClosePosition(p: ClosePositionParams): PodTxRequest {
  const closeSide = p.side === "long" ? "sell" : "buy";
  const price = protectivePrice(p.price, closeSide, p.slippageBps ?? CLOSE_SLIPPAGE_BPS); // tick-aligned in build
  return buildSubmitOrder({
    orderbookId: p.orderbookId,
    side: closeSide,
    orderType: "market",
    price,
    size: p.size < 0n ? -p.size : p.size,
    reduceOnly: true,
    tickPrecision: p.tickPrecision,
    lotSize: p.lotSize,
    auctionIntervalUs: p.auctionIntervalUs,
    deadline: p.deadline,
  });
}

/** A transaction receipt (the fields a consumer typically needs). */
export interface TxReceipt {
  /** `success` when the tx executed (status `0x1`); `reverted` on `0x0`. */
  status: "success" | "reverted";
  transactionHash: Hash;
  /** The height the tx was sequenced at, or `null` when it is in no block —
   * `submitSolutions` and an intent whose auction tick has not
   * run yet. A null height is not a pending state: the receipt is still final. */
  blockNumber: bigint | null;
  gasUsed: bigint;
}

/**
 * Poll `eth_getTransactionReceipt` until a receipt exists, then report whether
 * the tx executed or reverted. A hash from {@link sendRawTransaction} only means the
 * node accepted the tx into its pool — it is NOT yet confirmed. Await this to
 * know the on-chain outcome. Throws on timeout. Like the rest of this module
 * it's transport-only (raw JSON-RPC), so it needs no viem client.
 */
export async function waitForReceipt(
  rpcUrl: string,
  hash: Hash,
  opts?: { fetch?: typeof fetch; timeoutMs?: number; pollMs?: number },
): Promise<TxReceipt> {
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const pollMs = opts?.pollMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await tryRpc<{
      status: string;
      transactionHash: Hash;
      blockNumber?: string | null;
      gasUsed: string;
    } | null>(rpcUrl, "eth_getTransactionReceipt", [hash], { fetch: opts?.fetch });
    if (r) {
      return {
        status: r.status === "0x1" ? "success" : "reverted",
        transactionHash: r.transactionHash,
        blockNumber: r.blockNumber == null ? null : BigInt(r.blockNumber),
        gasUsed: BigInt(r.gasUsed),
      };
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for receipt ${hash}`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// --- mint faucet (test environments — node/src/mint.rs) ----------------------
//
// Anyone may mint tokens to any address when the node's `minting_allowed` flag
// is set (and its mint-admin list is empty). Mint txs are gas-exempt and the
// signer is irrelevant — only the recipient matters — so this signs with a
// fresh throwaway key per call; no wallet, no funds, no delegation needed.

/** The Mint contract (`node/src/mint.rs`). */
export const MINT_ADDRESS: Address = "0x00000000000000000000000000000000000fFFFf";
/** The native USD (cash) token — `trading/src/constants.rs` NATIVE_ADDRESS. */
export const NATIVE_USD_ADDRESS: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const MINT_ABI = parseAbi([
  "function mint(address to, (address token, uint256 amount)[] tokens, uint128 deadline)",
]);

export interface MintParams {
  rpcUrl: string;
  /** Chain id for the tx; fetched via `eth_chainId` when omitted. */
  chainId?: number;
  to: Address;
  /** 1e18-scaled amounts; `token` defaults to the native USD (cash) token. */
  tokens: Array<{ token?: Address; amount: bigint }>;
  /** Called with the tx hash once the node accepts it (before confirmation). */
  onSubmitted?: (hash: Hash) => void;
  fetch?: typeof fetch;
}

/** Mint tokens to `to` and wait for the receipt. Throws {@link PodTxRevertError}
 * on rejection (e.g. "Minting is disabled") and Error on on-chain revert. */
export async function mint(p: MintParams): Promise<TxReceipt> {
  const doFetch = p.fetch ?? fetch;
  const read = (method: string) => rpc<string>(p.rpcUrl, method, [], { fetch: doFetch });
  const chainId = p.chainId ?? Number(await read("eth_chainId"));
  const maxFeePerGas = BigInt(await read("eth_gasPrice"));
  const signer = privateKeyToAccount(generatePrivateKey());
  const data = encodeFunctionData({
    abi: MINT_ABI,
    functionName: "mint",
    args: [
      p.to,
      p.tokens.map((t) => ({ token: t.token ?? NATIVE_USD_ADDRESS, amount: t.amount })),
      // Only bounds how long the node holds the intent; it executes in the first batch after it finalizes.
      BigInt(Date.now() + 60_000) * 1000n,
    ],
  });
  const serialized = await signer.signTransaction({
    to: MINT_ADDRESS, data, value: 0n, chainId, type: "eip1559",
    maxFeePerGas, maxPriorityFeePerGas: 0n, gas: 1_000_000n, nonce: 0,
  });
  const hash = await sendRawTransaction(p.rpcUrl, serialized, { fetch: doFetch });
  p.onSubmitted?.(hash);
  const receipt = await waitForReceipt(p.rpcUrl, hash, { fetch: doFetch });
  if (receipt.status === "reverted") throw new Error(`mint reverted on-chain (${hash.slice(0, 10)}…)`);
  return receipt;
}

// --- waitlist deposit + withdraw (canary — real USDC on the source chain) ----
//
// Canary environments fund accounts with a real USDC deposit on the source
// chain (Arbitrum One) instead of the faucet: approve the waitlist contract to
// spend the USDC, call its `deposit`, and the bridge credits the pod account
// once the deposit confirms. Pure encoding like the CLOB builders above — sign
// and send the returned calls with a wallet connected to the *source* chain.

const ERC20_ABI = parseAbi(["function approve(address spender, uint256 value)"]);

const WAITLIST_ABI = parseAbi([
  "function deposit(address token, uint256 amount, address from, address to, address callContract, uint256 reserveBalance, bytes permit)",
  "function withdraw(uint256 depositId, address token, uint256 amount, address from, address to, address callContract, uint256 reserveBalance)",
]);

/** An unsigned call on the source chain — spread into
 * `walletClient.sendTransaction`; gas and fees are left to the wallet. */
export interface SourceChainCall {
  to: Address;
  data: Hex;
  value: bigint;
}

/** ERC-20 `approve(spender, amount)` — step 1 of a waitlist deposit, so the
 * waitlist contract can pull the USDC. */
export function buildApprove(token: Address, spender: Address, amount: bigint): SourceChainCall {
  return {
    to: token,
    data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender, amount] }),
    value: 0n,
  };
}

export interface WaitlistDepositParams {
  /** The waitlist contract on the source chain. */
  waitlist: Address;
  /** The deposited ERC-20; `amount` is in its base units (USDC: 6 decimals). */
  token: Address;
  amount: bigint;
  /** Depositor — must hold `amount` and have approved the waitlist for it. */
  from: Address;
  /** pod recipient of the bridged credit; defaults to `from`. */
  to?: Address;
  /** Where the credit lands on pod; defaults to the CLOB (trading balance). */
  callContract?: Address;
  /** Waitlist parameter; defaults to 10000, the value the waitlist expects. */
  reserveBalance?: bigint;
  /** EIP-2612-style permit blob; defaults to none (`0x`). */
  permit?: Hex;
}

/** Waitlist `deposit(...)` — step 2, once the {@link buildApprove} tx has
 * confirmed. The pod credit arrives asynchronously via the bridge relayer. */
export function buildWaitlistDeposit(p: WaitlistDepositParams): SourceChainCall {
  return {
    to: p.waitlist,
    data: encodeFunctionData({
      abi: WAITLIST_ABI,
      functionName: "deposit",
      args: [p.token, p.amount, p.from, p.to ?? p.from, p.callContract ?? CLOB_ADDRESS, p.reserveBalance ?? 10_000n, p.permit ?? "0x"],
    }),
    value: 0n,
  };
}

/** Arguments for {@link buildWaitlistWithdraw}. Every field is required — see the
 * builder for why none of them may be defaulted. */
export interface WaitlistWithdrawParams {
  /** The waitlist contract on the source chain — the one the deposit went to. */
  waitlist: Address;
  /** The contract's id for the deposit being taken back out. One call per
   * deposit: the waitlist deliberately has no batch withdrawal. */
  depositId: bigint;
  token: Address;
  amount: bigint;
  /** The depositing address — only it may withdraw, so it must also be the
   * sender of this call. */
  from: Address;
  to: Address;
  callContract: Address;
  reserveBalance: bigint;
}

/** Waitlist `withdraw(...)` — takes a confirmed deposit back out on the source
 * chain, undoing a {@link buildWaitlistDeposit}.
 *
 * Unlike the deposit builder, this one defaults nothing, and must not start to.
 * The waitlist keeps only a *hash* of the deposit's argument set and recomputes
 * it here, so an argument that merely looks right — `to` filled in from `from`,
 * the usual `callContract`, a tidied `reserveBalance` — hashes to something else
 * and reverts, and the user pays gas for the failure. The caller reads all seven
 * verbatim from the waitlist API's `/v1/waitlist/me` response and passes them
 * straight through: no fallbacks, no normalising, no lowercasing. */
export function buildWaitlistWithdraw(p: WaitlistWithdrawParams): SourceChainCall {
  return {
    to: p.waitlist,
    data: encodeFunctionData({
      abi: WAITLIST_ABI,
      functionName: "withdraw",
      args: [p.depositId, p.token, p.amount, p.from, p.to, p.callContract, p.reserveBalance],
    }),
    value: 0n,
  };
}

// --- withdrawals (ADR 0042) --------------------------------------------------
//
// `Bridge.withdraw` settles on L1 in ONE transaction: the CLOB balance is
// debited and N−F validators sign the L1 claim at solution execution. Nothing is
// credited to a pod account on the way, so `tx.value` is zero for every token,
// native included, and MAX is the whole withdrawable balance.
//
// Two fields mean something different from the same-named ones elsewhere:
//   - `recipient` is an address on the CLAIM chain, not on pod.
//   - `amount` stays in pod's 18 decimals but must be a whole number of
//     claim-chain units; size it with `maxWithdrawable` from `codec/bridge.ts`,
//     because this builder rounds nothing of its own.

export interface WithdrawParams {
  /** Pod-side token address (native USD for cash). */
  token: Address;
  /** Recipient on the **claim chain**. */
  recipient: Address;
  /** 1e18-scaled, and a whole number of claim-chain units. */
  amount: bigint;
  /**
   * Auction interval in microseconds (`market.auctionIntervalMs * 1000`).
   *
   * **Required, unlike the order builders'.** Admission refuses a deadline that
   * is not a multiple of it, and the default here is a far-future timestamp with
   * no reason to land on one — so an optional interval would silently produce a
   * transaction that is rejected unless the clock happened to be aligned, and
   * the rare one that slipped through would be stranded a decade out.
   */
  auctionIntervalUs: number;
  deadline?: number; // ms; default far future
}

export function buildWithdraw(p: WithdrawParams): PodTxRequest {
  const nowUs = BigInt(Date.now()) * 1000n;
  const deadline = alignDeadline(us(p.deadline, nowUs + FAR_US), BigInt(p.auctionIntervalUs));
  const data = encodeFunctionData({
    abi: BRIDGE_ABI,
    functionName: "withdraw",
    args: [p.token, p.recipient, p.amount, deadline],
  }) as Hex;
  return { to: BRIDGE_ADDRESS, data, value: 0n, type: "eip1559", maxPriorityFeePerGas: 0n, gas: 1_000_000n };
}

/**
 * Deterministic order id: `keccak256(abi.encode(signer, nonce, sequence))`,
 * matching the engine (`trading/src/lib.rs`). `sequence` is the 0-based index
 * of the intent within a `submitBatch` (0 for a single-intent tx). Needs the
 * nonce, so it's only known up-front in managed mode; in advisory mode reconcile
 * by `tx` from the `pod_orders_v2` stream instead.
 */
export function deriveOrderId(signer: Address, nonce: number, sequence = 0): Hash {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint64" }, { type: "uint32" }],
      [signer, BigInt(nonce), sequence],
    ),
  ) as Hash;
}

export {
  createDelegatedWallet, delegationTypedData, PodDeliveryUnknownError,
  type CreateDelegatedWalletParams, type DelegatedWallet, type DelegationTypedData,
} from "./delegation.js";
