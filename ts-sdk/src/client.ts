import type {
  ActivityQuery, Address, BackstopTransfer, Balances, Bar, BridgeConfig, Hash, Market,
  MarketId, PositionsSnapshot, Resolution, Status, TimeRange, Trigger, TriggersQuery, TxExplorer,
  OrdersQuery, Withdrawal,
} from "./types/public.js";
import { PodRestClient } from "./transport/rest.js";
import { PodWsClient, type WebSocketCtor } from "./transport/ws.js";
import {
  BaseResource, combineResources, derivedResource, type Resource, type SnapshotSlot, type SnapshotStore,
} from "./stores/resource.js";
import {
  balancesSource, bridgeConfigSource, marketsSource, orderbookSource, positionsSource,
  statusSource, triggersSource, type MarketsCache, type SyncContext,
} from "./sync/sources.js";
import { withdrawalsSource } from "./sync/withdrawals.js";
import { bridgeCapacity, bridgeTokenFor, type BridgeCapacity } from "./codec/bridge.js";
import { fetchBridgeUsage } from "./transport/claim.js";
import { CandleSeries, candleTailFrom, fetchCandleHistory } from "./sync/candles.js";
import { OrderHistory } from "./sync/orders.js";
import { ActivityHistory, type ActivityView } from "./sync/activity.js";
import { enrichPositions } from "./sync/positions-live.js";
import { fetchPositionSummary, type PositionEnd, type PositionSummary } from "./sync/position-summary.js";
import { fetchPnlHistory, streamPnlHistory, PnlHistoryCache, type PnlHistory, type PnlHistoryChunk, type PnlHistoryQuery } from "./sync/pnl-history.js";

export interface PodTradeClientOptions {
  restUrl: string;
  wsUrl: string;
  /** Node JSON-RPC HTTP endpoint — needed only for tx features (e.g. mint). */
  rpcUrl?: string;
  /** JSON-RPC endpoint on the bridge's claim chain (where withdrawals pay out) — needed
   * only for {@link PodTradeClient.bridgeLimits}. */
  claimRpcUrl?: string;
  fetch?: typeof fetch;
  WebSocket?: WebSocketCtor;
  reconnect?: { maxDelayMs?: number; idleTimeoutMs?: number };
  /** Periodic REST re-alignment for positions (ms). Default 60_000; 0 disables. */
  positionResyncMs?: number;
  /** Periodic REST re-poll of market 24h stats (ms). Default 30_000; 0 disables. */
  marketResyncMs?: number;
  /**
   * Periodic REST reconcile (ms) of orders, activity, withdrawals, candles and
   * triggers, which repairs what the stream missed. Default 60_000; 0 disables.
   */
  historyResyncMs?: number;
  /**
   * Optional persistence for the static markets list (localStorage-backed in a
   * browser), so market-keyed UI mounts instantly on repeat visits. Key it per
   * backend environment — the list differs between them.
   */
  marketsCache?: MarketsCache;
  /**
   * Optional persistence for last-known snapshots of the markets (with their
   * prices and stats), and per account of live positions, balances, triggers and
   * orders — read back through `Resource.lastKnown()`, so a host can still show
   * something while the backend is unreachable. Key it per backend environment.
   */
  snapshots?: SnapshotStore;
}

interface Destroyable { destroy(): void }

export class PodTradeClient {
  readonly rest: PodRestClient;
  readonly ws: PodWsClient;
  private readonly ctx: SyncContext;
  private readonly cache = new Map<string, Destroyable & object>();
  private readonly rpcUrl?: string;
  private readonly claimRpcUrl?: string;
  private readonly fetchFn?: typeof fetch;
  private readonly snapshots?: SnapshotStore;

  constructor(opts: PodTradeClientOptions) {
    this.rpcUrl = opts.rpcUrl;
    this.claimRpcUrl = opts.claimRpcUrl;
    this.snapshots = opts.snapshots;
    this.fetchFn = opts.fetch;
    this.rest = new PodRestClient({ restUrl: opts.restUrl, fetch: opts.fetch });
    this.ws = new PodWsClient({
      wsUrl: opts.wsUrl,
      WebSocket: opts.WebSocket,
      maxDelayMs: opts.reconnect?.maxDelayMs,
      idleTimeoutMs: opts.reconnect?.idleTimeoutMs,
    });
    this.ctx = {
      rest: this.rest,
      ws: this.ws,
      positionResyncMs: opts.positionResyncMs ?? 60_000,
      marketResyncMs: opts.marketResyncMs ?? 30_000,
      historyResyncMs: opts.historyResyncMs ?? 60_000,
      marketsCache: opts.marketsCache,
    };
  }

  connect(): void { this.ws.connect(); }

  /**
   * Re-seed an account's cached resources (positions, balances, triggers —
   * and anything derived from them). For out-of-band mutations the streams
   * don't announce (e.g. a mint, or a trigger update — `pod_triggers` only
   * pushes on ticks with order activity); stream-covered state needs no
   * manual refresh. Address-case-insensitive: resources may have been created
   * under a checksummed address while callers pass the wire's lowercase form.
   */
  refresh(account: Address): void {
    const want = new Set(["positions", "balances", "triggers"].map((k) => `${k}:${account.toLowerCase()}`));
    for (const [key, r] of this.cache) {
      if (want.has(key.toLowerCase()) && r instanceof BaseResource) r.refresh();
    }
  }

  /**
   * Faucet mint (test environments where the node sets `minting_allowed`):
   * credit `to` — by default straight into the CLOB — wait for the receipt,
   * then refresh the account's cached resources, since a mint emits no account
   * tick and would otherwise only appear on the next periodic resync. Mint txs
   * are gas-exempt and signer-irrelevant (signed by a one-shot throwaway key
   * inside the SDK), so no wallet or delegation is needed. Requires `rpcUrl`
   * in the client options; the /write entry is loaded on demand.
   */
  async mint(
    to: Address,
    tokens: Array<{ token?: Address; amount: bigint }>,
    opts?: { onSubmitted?: (hash: string) => void },
  ): Promise<{ transactionHash: string }> {
    if (!this.rpcUrl) throw new Error("PodTradeClient.mint requires `rpcUrl` in the client options");
    const { mint } = await import("./write/index.js");
    const receipt = await mint({
      rpcUrl: this.rpcUrl,
      to,
      tokens,
      onSubmitted: opts?.onSubmitted,
      fetch: this.fetchFn,
    });
    this.refresh(to);
    return receipt;
  }

  close(): void {
    this.pnlCaches.clear();
    for (const r of this.cache.values()) r.destroy();
    this.cache.clear();
    this.ws.close();
  }

  private slot<T>(key: string, stampOf?: (value: T) => number | undefined): SnapshotSlot<T> | undefined {
    return this.snapshots && { store: this.snapshots, key: key.toLowerCase(), stampOf };
  }

  private memo<T extends Destroyable & object>(key: string, make: () => T): T {
    const hit = this.cache.get(key);
    if (hit) return hit as T;
    const made = make();
    this.cache.set(key, made);
    return made;
  }

  get status(): Resource<Status> {
    return this.memo("status", () => new BaseResource(statusSource(this.ctx)));
  }

  get markets(): Resource<Market[]> {
    return this.memo("markets", () => new BaseResource(marketsSource(this.ctx), this.slot("markets")));
  }

  market(id: MarketId): Resource<Market> {
    return this.memo(`market:${id}`, () =>
      derivedResource(this.markets, (list) => list?.find((m) => m.id === id)) as BaseResource<Market>,
    );
  }

  orderbook(id: MarketId, opts?: { depth?: number }): Resource<import("./types/public.js").Orderbook> {
    const depth = opts?.depth;
    return this.memo(`orderbook:${id}:${depth ?? ""}`, () =>
      new BaseResource(orderbookSource(this.ctx, id, depth)),
    );
  }

  positions(account: Address): Resource<PositionsSnapshot> {
    return this.memo(`positions:${account}`, () =>
      new BaseResource(positionsSource(this.ctx, account), this.slot<PositionsSnapshot>(`positions:${account}`, (s) => s.timestampUs)),
    );
  }

  /**
   * Positions with mark-driven fields (uPnL, notional, equity, account value,
   * withdrawable) kept live off the market stream between snapshots, and
   * re-aligned to the backend on every snapshot / periodic REST resync.
   */
  livePositions(account: Address): Resource<PositionsSnapshot> {
    return this.memo(`livePositions:${account}`, () => {
      const positions = this.positions(account);
      const markets = this.markets;
      return combineResources([positions, markets], () => {
        const snap = positions.get();
        if (!snap) return undefined;
        return enrichPositions(snap, markets.get() ?? []);
      }, this.slot<PositionsSnapshot>(`livePositions:${account}`, (s) => s.timestampUs)) as BaseResource<PositionsSnapshot>;
    });
  }

  triggers(account: Address, _query?: TriggersQuery): Resource<Trigger[]> {
    return this.memo(`triggers:${account}`, () =>
      new BaseResource(triggersSource(this.ctx, account), this.slot(`triggers:${account}`)),
    );
  }

  /** Live spot holdings + native cash. */
  balances(account: Address): Resource<Balances> {
    return this.memo(`balances:${account}`, () =>
      new BaseResource(balancesSource(this.ctx, account), this.slot<Balances>(`balances:${account}`, (b) => b.timestampUs)),
    );
  }

  /**
   * Static bridge config: the claim chain, and each bridged token's L1 address,
   * decimals and withdraw window (ADR 0033 §5). Everything a client needs to
   * build an admissible withdrawal — see `maxWithdrawable` / `checkWithdrawAmount`.
   *
   * Re-seeded on reconnect rather than fetched once: an operator can change the
   * token set or the limits under a long-lived tab, and a stale window would
   * quietly offer amounts the node now refuses.
   */
  get bridgeConfig(): Resource<BridgeConfig> {
    return this.memo("bridgeConfig", () => new BaseResource(bridgeConfigSource(this.ctx)));
  }

  /**
   * What the bridge can take right now, exchange-wide, for a bridged token (the first one by
   * default): `deposit` for money coming in, `claim` for withdrawals paying out, each in the
   * claim chain's decimals with `resetsAt` while the day's window still runs. The config comes
   * from {@link bridgeConfig}; the usage is read fresh every call, since another account's
   * transfer changes it, and judged by the claim chain's clock. Needs `claimRpcUrl`.
   */
  async bridgeLimits(podToken?: Address, opts?: { signal?: AbortSignal }): Promise<{ deposit: BridgeCapacity; claim: BridgeCapacity }> {
    if (!this.claimRpcUrl) throw new Error("bridgeLimits needs the client's claimRpcUrl");
    const config = await this.bridgeConfig.ready();
    if (!config.claimChainId) throw new Error("this node has no bridge configured");
    const token = podToken ? bridgeTokenFor(config, podToken) : config.tokens[0];
    if (!token) throw new Error(podToken ? `${podToken} is not bridged` : "the bridge has no tokens");
    const usage = await fetchBridgeUsage(this.claimRpcUrl, config.sourceContract, token.l1Token,
      { fetch: this.fetchFn, signal: opts?.signal, chainId: config.claimChainId });
    return {
      deposit: bridgeCapacity(usage.deposit, usage.blockTime, usage.minAmount),
      claim: bridgeCapacity(usage.claim, usage.blockTime, usage.minAmount),
    };
  }

  /**
   * This account's terminal withdrawal outcomes, newest first — live off
   * `pod_withdrawals`, gap-filled over REST on every reconnect.
   *
   * Scoped to the **debited** account.
   */
  withdrawals(account: Address): Resource<Withdrawal[]> {
    return this.memo(`withdrawals:${account}`, () =>
      new BaseResource(withdrawalsSource(this.ctx, account)),
    );
  }

  /** Explorer view of a transaction by hash. One-shot. */
  transaction(hash: string): Promise<TxExplorer> {
    return this.rest.transaction(hash);
  }

  backstopTransfers(account: Address): Resource<BackstopTransfer[]> {
    return this.memo(`backstop:${account}`, () =>
      new BaseResource<BackstopTransfer[]>((h) => {
        let alive = true;
        this.rest.backstopTransfers(account)
          .then((p) => { if (alive) h.set(p.transfers); })
          .catch((e) => h.fail(e));
        return () => { alive = false; };
      }),
    );
  }

  /**
   * PnL change over a past window, sampled at up to `points` (default and
   * maximum 500) evenly spaced batch ticks, starting at 0 at `from`, with the
   * absolute account value at each point where the node serves the activity
   * feed. Folded backwards from the live snapshot over the account's fills,
   * backstop sweeps and money movements. Requires `rpcUrl`.
   */
  pnlHistory(account: Address, query: PnlHistoryQuery): Promise<PnlHistory> {
    return fetchPnlHistory(this.pnlDeps("pnlHistory", account), account, query);
  }

  /**
   * {@link pnlHistory} delivered as it is built: chunks newest first, the
   * first ones small (10, 20, 40 points) and then 50, each yielded once its
   * fills are in. Points are relative to the current tick; the oldest chunk
   * arrives last with `done`.
   */
  pnlHistoryStream(account: Address, query: PnlHistoryQuery): AsyncGenerator<PnlHistoryChunk> {
    return streamPnlHistory(this.pnlDeps("pnlHistoryStream", account), account, query);
  }

  /** Per-account cache of fills and ticks, shared by every window size and
   * refresh; only uncovered ranges are fetched again. */
  private readonly pnlCaches = new Map<Address, PnlHistoryCache>();

  /**
   * The position `end` names — the one an order closed, or the one open in a market —
   * read from the account's activity up to `maxPages` pages of 2000 rows back (see
   * `positionSummaryOf`). Undefined when its first fill is further back than that, or
   * there is no such position. A closed one no longer changes, so a found answer is
   * kept; a miss or a failed read is asked again, as the close may not be indexed yet.
   * An open one is read afresh, as its next fill changes it.
   */
  positionSummary(account: Address, end: PositionEnd, maxPages?: number): Promise<PositionSummary | undefined> {
    if (!("closeOrderId" in end)) return fetchPositionSummary(this.ctx.rest, account, end, maxPages);
    const key = `${account.toLowerCase()}:${end.closeOrderId.toLowerCase()}:${maxPages ?? ""}`;
    let p = this.closedPositions.get(key);
    if (!p) {
      p = fetchPositionSummary(this.ctx.rest, account, end, maxPages);
      p.then((s) => { if (!s) this.closedPositions.delete(key); }, () => this.closedPositions.delete(key));
      this.closedPositions.set(key, p);
    }
    return p;
  }
  private readonly closedPositions = new Map<string, Promise<PositionSummary | undefined>>();

  private pnlDeps(method: string, account: Address) {
    if (!this.rpcUrl) throw new Error(`PodTradeClient.${method} requires \`rpcUrl\` in the client options`);
    let cache = this.pnlCaches.get(account);
    if (!cache) this.pnlCaches.set(account, cache = new PnlHistoryCache());
    return { rest: this.rest, rpcUrl: this.rpcUrl, fetch: this.fetchFn, cache };
  }

  candles(id: MarketId, resolution: Resolution, range?: TimeRange): CandleSeries {
    const series = this.memo(`candles:${id}:${resolution}`, () =>
      new CandleSeries(this.ctx, id, resolution, range),
    );
    if (range) series.setWindow(range);
    return series;
  }

  /**
   * Closed bars for a window — a one-shot read, not a live resource.
   *
   * Chart history belongs here rather than on a `CandleSeries`: series are
   * memoised per (market, resolution) and shared with whatever else is watching
   * that market, so a history read that waited on the series' loading state
   * could be resolved by an unrelated load finishing and report "no bars" for a
   * window whose own pages were still in flight. This read owns its request:
   * it resolves with the window's bars or rejects.
   */
  candleHistory(id: MarketId, resolution: Resolution, range: TimeRange): Promise<Bar[]> {
    return fetchCandleHistory(this.ctx.rest, id, resolution, range);
  }

  /**
   * The bars the live tick fold currently holds inside `range`, the forming
   * bucket included — the other half of `candleHistory`, which can only ever
   * return closed bars because REST withholds the open bucket.
   *
   * A chart asking for a window that reaches "now" on a market whose only
   * activity is in that bucket has no closed history at all, and answering it
   * "no bars" makes the chart latch the range as empty. Both datafeeds fall
   * back to this instead.
   *
   * Subscribes for the wait rather than calling `ready()`, which both starts the
   * resource without registering a listener (nothing would ever stop its WS fold
   * again) and resolves on the empty seed — see `candleTailFrom`.
   */
  async candleTail(
    id: MarketId,
    resolution: Resolution,
    range: TimeRange,
    timeoutMs = 1_500,
  ): Promise<Bar[]> {
    // No range: this must not call setWindow on a series someone else is live on.
    const series = this.candles(id, resolution);
    const release = series.subscribe(() => {});
    try {
      return await candleTailFrom(series, range, timeoutMs);
    } finally {
      release();
    }
  }

  /**
   * One account's whole activity as rows, newest first (ADR 0057): one feed per
   * account, and a query is a view on it (`activity(account).view(query)`).
   *
   * `orders` is a separate stream (`pod_orders_v2`), with its own cursor and its
   * own row shape — not this feed narrowed to orders. It is to be retired in
   * favour of this one, so new code should start here.
   */
  activity(account: Address): ActivityHistory;
  activity(account: Address, query?: ActivityQuery): ActivityView;
  activity(account: Address, query?: ActivityQuery): ActivityView {
    const feed = this.memo(`activity:${account.toLowerCase()}`, () => new ActivityHistory(this.ctx, account));
    return query ? feed.view(query) : feed;
  }

  orders(account: Address, query?: OrdersQuery): OrderHistory {
    const key = `orders:${account}:${query ? JSON.stringify(query) : ""}`;
    return this.memo(key, () => new OrderHistory(this.ctx, account, query, this.slot(key)));
  }
}
