// Raw JSON shapes exactly as the indexer emits them (REST `/clob/*` and the
// `pod_*` WebSocket channels). snake_case; numerics are 1e18-scaled decimal
// strings; timestamps are microseconds (in `*_us` fields, or bare on candle/
// orderbook). Decoders in ../codec/decode.ts convert these to ../types/public.

import type { Hex, OrderEventKind } from "./public.js";

export type WireDecimal = string; // 1e18-scaled integer as a decimal string

export interface WireStatus {
  solution_now: number; // micros
}

export interface WireMarketStatic {
  id: Hex;
  name: string;
  /** Open, not an enum: a newer node's value must not be a type error. */
  status: "active" | (string & {});
  base_token_address: Hex;
  quote_token_address: Hex;
  base_token_symbol: string;
  quote_token_symbol: string;
  base_token_name: string;
  quote_token_name: string;
  market_type: "spot" | "perp";
  auction_interval_us: number;
  maker_fee: WireDecimal;
  taker_fee: WireDecimal;
  tick_precision: WireDecimal; // 1e18-scaled price increment (decimal string)
  lot_size: WireDecimal; // 1e18-scaled size increment
  min_notional: WireDecimal; // 1e18-scaled notional floor ("0" = none)
  max_leverage: number;
  /** Initial-margin rate as the engine charges it (maintenance is half of
   * it); absent on older nodes. */
  initial_margin?: WireDecimal;
  funding_window_us: number; // funding-accrual divisor (micros)
}

export interface WireMarketDynamics {
  orderbook_id: Hex;
  last_clearing_price: WireDecimal;
  volume_24h: WireDecimal;
  high_24h: WireDecimal;
  low_24h: WireDecimal;
  price_change_24h: number; // bps
  oracle_price?: WireDecimal | null;
  mark_price?: WireDecimal | null;
  funding_rate?: WireDecimal | null;
  funding_index?: WireDecimal | null;
  /** The index positions settle against; pairs with a position's
   * `funding_basis`. Absent on older nodes, and until the market's first perp
   * batch after a node start. */
  funding_settling_index?: WireDecimal | null;
  funding_last_updated_us?: number | null;
  open_interest?: WireDecimal | null;
  /** Omitted while that side of the book is empty, and on older nodes. */
  best_bid?: WireDecimal | null;
  best_ask?: WireDecimal | null;
  /** `(best_bid + best_ask) / 2`, rounded down; omitted unless both sides are present. */
  mid?: WireDecimal | null;
}

/** pod_markets push uses `orderbook` instead of `orderbook_id`. */
export interface WireMarketDynamicsPush extends Omit<WireMarketDynamics, "orderbook_id"> {
  orderbook: Hex;
  timestamp?: number;
}

export interface WireMarketStatsPage {
  solution_now: number;
  markets: WireMarketDynamics[];
}

export interface WireCandle {
  timestamp: number; // micros
  open: WireDecimal;
  close: WireDecimal;
  high: WireDecimal;
  low: WireDecimal;
  volume: WireDecimal;
  quote_volume: WireDecimal;
}

/** GET /clob/candles envelope: candles + continuation metadata. */
export interface WireCandlesEnvelope {
  candles: WireCandle[]; // newest-first
  resolution: string;
  range: { from_us: number; to_us: number } | null; // oldest->newest bucket returned
  solution_now_us: number; // indexer's newest indexed deadline
}

/** pod_candles per-tick hint. */
export interface WireCandleTick {
  orderbook: Hex;
  timestamp_us: number;
  price: WireDecimal;
  volume: WireDecimal;
}

export interface WireOrder {
  orderbook_id?: Hex;
  /** The order endpoints say "perpetual" where `/clob/markets` says "perp". */
  market_type?: "spot" | "perp" | "perpetual";
  kind: string;
  order_id: Hex;
  tx_hash: Hex;
  bidder: Hex;
  nonce: number;
  order_type: "limit" | "market";
  status: string;
  price: WireDecimal;
  initial_size: WireDecimal; // signed
  filled_base_amount: WireDecimal;
  filled_quote_amount: WireDecimal;
  fee: WireDecimal;
  deadline: number | string; // micros
  end: number | string; // micros
  included_batch?: number | string; // micros; batch-inclusion time (REST order history)
  effective_price?: WireDecimal | null;
  side?: "buy" | "sell";
  reduce_only?: boolean;
  ioc?: boolean;
  direction?: string;
  realized_pnl?: WireDecimal; // signed, perp only
  grouping?: WireDecimal;
  trigger_type?: string | null;
  invalid_reason?: string;
}

/** `/v2/clob/orders` and `pod_activity_v2` rows: v1 renamed, without fills, with `details`. */
export interface WireOrderV2 extends Omit<WireOrder, "price" | "initial_size" | "effective_price" | "end" | "invalid_reason"> {
  limit_price: WireDecimal;
  size: WireDecimal; // signed
  avg_fill_price: WireDecimal;
  expires_at: string; // micros
  /** The engine's reason on `invalid`, `ttl`/`ioc` on `expired`. */
  details?: string;
}

export interface WireOrdersPage {
  orders: (WireOrder | WireOrderV2)[];
  next_cursor: string | null;
  total_count: number;
  solution_now: number;
}

export interface WireTickSnapshot {
  volume: WireDecimal;
}

export interface WireOrderbook {
  orderbook_id?: Hex;
  clob_id?: Hex;
  buys: Record<string, WireTickSnapshot>; // decimal price string -> tick
  sells: Record<string, WireTickSnapshot>;
  buys_count: number;
  sells_count: number;
  grouping_precision: WireDecimal;
  timestamp: number; // micros
  new_orders_count: number;
  clearing_price?: WireDecimal | null;
  oracle_price?: WireDecimal | null;
  funding_rate?: WireDecimal | null;
  funding_index?: WireDecimal | null;
  funding_last_updated?: number | null;
}

export interface WireSpotPosition extends WireSpotHolding {
  kind: "spot";
}

export interface WirePerpPosition {
  kind: "perp";
  orderbook_id: Hex;
  side: "long" | "short";
  size: WireDecimal;
  notional: WireDecimal;
  entry_price: WireDecimal;
  mark_price: WireDecimal;
  margin: WireDecimal;
  leverage: WireDecimal;
  funding_accrued: WireDecimal;
  /** `Σ settling_index × Δsize`; absent on older nodes. */
  funding_basis?: WireDecimal;
  /** `Σ clearing × Δsize`; absent on older nodes. */
  cost_basis?: WireDecimal;
  entry_funding: WireDecimal;
  liquidation_price: WireDecimal;
  unrealized_pnl: WireDecimal;
  realized_pnl: WireDecimal;
}

export type WirePosition = WireSpotPosition | WirePerpPosition;

export interface WirePositionsSnapshot {
  positions: WirePosition[];
  total_unrealized_pnl: WireDecimal;
  total_realized_pnl: WireDecimal;
  perps_equity: WireDecimal;
  account_value: WireDecimal;
  cash: WireDecimal;
  withdrawable_cash: WireDecimal;
  net_deposits: WireDecimal;
  timestamp?: number;
}

export interface WireSpotHolding {
  orderbook_id: Hex;
  base_symbol: string;
  quote_symbol: string;
  balance: WireDecimal;
  free_balance: WireDecimal;
  locked_balance: WireDecimal;
  cost_basis: WireDecimal;
  mark_price: WireDecimal;
  unrealized_pnl: WireDecimal;
  realized_pnl: WireDecimal;
}

export interface WireBalances {
  balances: WireSpotHolding[];
  cash: WireDecimal;
  withdrawable_cash: WireDecimal;
  net_deposits: WireDecimal;
  timestamp?: number;
}

export interface WireTrigger {
  orderbook_id: Hex;
  order_id: Hex;
  tx_hash: Hex;
  bidder: Hex;
  nonce: number;
  size: WireDecimal; // signed
  limit_price: WireDecimal;
  trigger_price: WireDecimal;
  trigger_type: string;
  reduce_only: boolean;
  ioc: boolean;
  deadline: number | string;
  end: number | string;
}

export interface WireTriggersPage {
  triggers: WireTrigger[];
  total_count: number;
  next_cursor: string | null;
  timestamp?: number;
}

export interface WireBackstopTransfer {
  orderbook_id?: Hex;
  size: WireDecimal;
  cash: WireDecimal;
  mark_price: WireDecimal;
  equity: WireDecimal;
  /** Crystallized by the forced close; `"0"` on the terminal cash sweep. */
  realized_pnl?: WireDecimal;
  timestamp_us: number;
}

export interface WireBackstopPage {
  backstop_transfers: WireBackstopTransfer[];
  total_count: number;
  solution_now: number;
}

// --- pod_orders_v2 push (ADR 0029) ---
//
// One notification is one frame: everything that happened to one orderbook in one
// auction batch. The book and the batch are named once, orders created in the
// batch appear once in `orders`, and `events` are transitions referencing them.
// Optional fields are omitted at their default rather than sent, so each absence
// means something specific — noted per field.

export interface WireOrdersFrame {
  /** The orderbook these actions happened on; constant for the frame. */
  book?: Hex;
  /** Deadline (micros) of the batch the actions **landed in**. Half of the resume cursor; `book` is the other half. */
  batch: number;
  /**
   * Owner addresses, indexed by `orders[].a` and by events that name an order by
   * `id`. Omitted when the subscription names exactly one account — decode on
   * this field, not on the filter that was sent.
   */
  accts?: Hex[];
  orders: WireOrderEntity[];
  events: WireOrderEvent[];
}

/** An order as admitted: the facts that do not change. Its status is implied by the events. */
export interface WireOrderEntity {
  id: Hex;
  /** Creating transaction, or its parent `submitBatch` envelope. */
  tx: Hex;
  book?: Hex;
  /** Index into the frame's `accts`; present iff `accts` is. */
  a?: number;
  n: number;
  px: WireDecimal;
  /** Signed size: the sign carries the side, so there is no side field. */
  sz: WireDecimal;
  /** TTL expiry (micros). **Omitted means the order never expires.** */
  end?: number;
  /** **Omitted means user-signed.** */
  kind?: string;
  /** **Omitted means a limit order.** */
  type?: "market";
  /** Omitted means false. */
  reduce_only?: boolean;
  /** Omitted means false. */
  ioc?: boolean;
  /** Omitted unless the order is a fired trigger's synthetic. */
  trigger?: string;
  /** Omitted when ungrouped. */
  grouping?: string;
}

/**
 * One transition, discriminated by `k`. Every event names its order by exactly
 * one of `o` (an index into this frame's `orders`) or `id` (resting from an
 * earlier batch, owned by `accts[a]`).
 *
 * Kinds are open: unknown values of `k` must be ignored rather than rejected, so
 * this is a plain shape with per-kind optional fields rather than a union that
 * would make an unrecognised kind unrepresentable.
 */
export interface WireOrderEvent {
  k: OrderEventKind | (string & {});
  o?: number;
  id?: Hex;
  a?: number;
  /** `reject`: why the engine dropped the order. `modify_reject`: detail the `code` cannot carry. */
  why?: string;
  /** `expire`: why the order expired. */
  expr?: "ttl" | "ioc";
  /**
   * `modify_reject`: index into `accts` for the account that *asked*, which is not
   * necessarily the order's owner — hence not `a`. On `not_order_owner` the requester
   * is precisely who does not own it.
   */
  by?: number;
  /** `modify_reject`: the price that was asked for. */
  req_px?: WireDecimal;
  /** `modify_reject`: the size that was asked for, unsigned. */
  req_sz?: WireDecimal;
  /** `modify_reject`: the stable reason identifier — branch on this, not on `why`. */
  code?: string;
  /** `fill`: base filled by **this** fill. */
  b?: WireDecimal;
  /** `fill`: quote filled by this fill. */
  q?: WireDecimal;
  /**
   * Total base filled over the order's life so far.
   *
   * Carried by `fill`, `cancel` and `expire` alike (ADR 0029 §4.1): a terminated
   * order reports what it had filled, as an explicit zero rather than an omission,
   * so absence never has to be read as zero. Optional only because this one shape
   * covers every kind — `new`, `reject` and `modify` have no totals to report.
   */
  tb?: WireDecimal;
  /** Total quote filled so far; travels with `tb`. */
  tq?: WireDecimal;
  /** Total fee charged so far; travels with `tb`. */
  tf?: WireDecimal;
  /** `fill` only: this fill's fee. */
  f?: WireDecimal;
  /**
   * The terminal status an event closed the order with. On `fill`, only on the fill that
   * closed it. On `cancel`, only when the engine removed the order rather than the owner.
   */
  st?: WireTerminalStatus;
  /**
   * `fill` on a perp market: the owner's position after this fill, signed and
   * 1e18-scaled. Omitted on spot, which has no position.
   *
   * The position *before* is not sent because it is derivable — `pa - sign(sz) * b`,
   * the same arithmetic the engine used to produce the pair — and the transition
   * between the two is what says whether the fill opened, added to, reduced, closed
   * or flipped the position.
   */
  pa?: WireDecimal;
  /** `fill`: PnL realized by this fill alone, signed and 1e18-scaled; absent when it closed nothing. */
  pnl?: WireDecimal;
  /** `modify`: the price after the change. */
  px?: WireDecimal;
  /** `modify`: the size after the change, as an **unsigned magnitude**. */
  sz?: WireDecimal;
  /** `modify`: the order's new end (micros). **Present only when the update moved it.** */
  end?: number;
}

export interface WirePositionsPush {
  account: Hex;
  data: WirePositionsSnapshot;
}

export interface WireTriggersPush {
  account: Hex;
  triggers: WireTrigger[];
  total_count: number;
  next_cursor: string | null;
  timestamp?: number;
}

// --- bridge / withdrawals (ADR 0033) ---

export interface WireBridgeToken {
  pod_token: Hex;
  l1_token: Hex;
  decimals: number;
  /** Hex-encoded U256, in claim-chain decimals. */
  min: string;
  max: string;
}

export interface WireBridgeConfig {
  claim_chain_id: number;
  source_contract: Hex;
  version: number;
  tokens: WireBridgeToken[];
}

/** `pod_withdrawals` delivers an ARRAY of these per tick; the REST backfill
 * serves the identical shape, so a backfilled outcome is indistinguishable
 * from one that arrived live. */
export interface WireWithdrawal {
  tx_hash: Hex;
  withdrawer: Hex;
  to: Hex;
  token: Hex;
  /** Hex-encoded U256 in pod's 18 decimals — the amount as signed. */
  amount: string;
  /** Omitted (not null) when the withdrawal is claimable. */
  error?: string | null;
  timestamp_us: number;
}

export interface WireWithdrawalsPage {
  withdrawals: WireWithdrawal[];
  timestamp: number; // micros, newest tick whose outcomes the answering node can serve
}

/** `GET /v1/bridge/withdrawals/by-id/{id}`. Nested rather than flattened because
 * `WithdrawalUpdate` carries a u128 and serde's `flatten` cannot round-trip one.
 *
 * `status` is always present, but it is NOT what a consumer decides on: `proof`
 * takes precedence, including over a `status` this build has never seen, so an
 * unfamiliar label cannot veto a certificate attached to the same response.
 * `proof` is omitted (never null) until one can be assembled. `fetchClaimStatus`
 * carries the full precedence. */
export interface WireWithdrawalDetail {
  withdrawal: WireWithdrawal;
  status: "claimable" | "pending" | "refused";
  proof?: { claim_hash?: Hex | null };
}

// --- account activity (ADR 0057) ---
//
// REST pages and `pod_activity` frames are `{ "<batch micros>": [entry, ...] }`; absent fields are absent, never null.

export interface WireBackstopMoney {
  /** Absent on the terminal cash sweep, which belongs to no market. */
  book?: Hex;
  sz: WireDecimal; // signed
  cash: WireDecimal; // signed
  mark: WireDecimal;
  eq: WireDecimal; // signed
  pnl: WireDecimal; // signed
}

export interface WireBridgeMoney {
  tx: Hex;
  idx: number;
  tok: Hex;
  amt: WireDecimal; // signed
  err?: string;
}

export interface WireTransferMoney {
  id: Hex;
  /** The receiver when `amt` is negative, the sender otherwise. */
  cp: Hex;
  tok: Hex;
  amt: WireDecimal; // signed
  err?: string;
}

type WireTerminalStatus =
  | "filled" | "canceled" | "margin_canceled" | "self_trade_canceled" | "expired" | "post_only_refused" | "settled";

/**
 * An unknown `k` from a newer node is dropped by the decoder; it is not in this union
 * because an open member would defeat narrowing on the known ones.
 */
export type WireActivityEntry =
  | ({ k: "order" } & (WireOrder | WireOrderV2))
  | {
      k: "fill";
      id: Hex;
      book: Hex;
      b: WireDecimal;
      q: WireDecimal;
      tb?: WireDecimal;
      tq?: WireDecimal;
      tf?: WireDecimal;
      f?: WireDecimal;
      st?: WireTerminalStatus;
      pa?: WireDecimal;
      pnl?: WireDecimal;
    }
  | {
      k: "modify";
      id: Hex;
      book: Hex;
      px: WireDecimal;
      sz: WireDecimal;
      old_px: WireDecimal;
      old_sz: WireDecimal;
      /** The order's new end (micros). **Present only when the update moved it.** */
      end?: number;
    }
  | {
      k: "termination";
      id: Hex;
      book: Hex;
      st: Exclude<WireTerminalStatus, "filled">;
      expr?: "ttl" | "ioc";
    }
  | ({ k: "backstop" } & WireBackstopMoney)
  /** `sz` is the position before the close (signed); `px` the frozen settlement price. */
  | { k: "settlement"; book: Hex; sz: WireDecimal; px: WireDecimal; pnl: WireDecimal }
  | ({ k: "bridge_transfer" } & WireBridgeMoney)
  | ({ k: "transfer" } & WireTransferMoney)
  | { k: "modify_reject"; id: Hex; book: Hex; px: WireDecimal; sz: WireDecimal; why: string }
  | { k: "cancel_reject"; id: Hex; book: Hex; why: string };

/** Entries by batch (micros, decimal string key); the stream sends one key per message. */
export type WireActivityFrame = Record<string, WireActivityEntry[]>;

export interface WireActivityPage {
  activity: WireActivityFrame;
  /** Pass back as `to` for the next, older page; null when the window is exhausted. */
  next: string | null;
  solution_now: number; // micros
}

/** One `/clob/fills/{account}` row: a fill of one order in one batch. */
export interface WireFillRow {
  orderbook_id: Hex;
  order_id: Hex;
  initial_size: WireDecimal; // signed: the order's side
  base_amount: WireDecimal;
  quote_amount: WireDecimal;
  timestamp: number; // micros, the batch deadline
  price: WireDecimal;
}

/** One `/clob/solutions` row: a market's tick. */
export interface WireSolutionRow {
  orderbook_id: Hex;
  timestamp: number; // micros
  clearing_price?: WireDecimal;
  mark_price: WireDecimal;
  funding_index?: WireDecimal;
}
