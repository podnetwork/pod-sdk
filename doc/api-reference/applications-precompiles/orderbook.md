# Orderbook

The **Orderbook precompile** is the on-chain execution surface for native markets — both **spot** and **perpetual**. The same contract, calls, and balances are shared across both market types; a market's behavior is determined by the `MarketType` set at creation.

Use it for **placing/canceling/updating orders**, **moving funds between accounts**, **opening leveraged perpetual positions**, **arming take-profit / stop-loss triggers**, and **reading balances and order state**.

{% hint style="info" %}
**Orderbook precompile address:** `0x50d0000000000000000000000000000000000002`
{% endhint %}

{% hint style="warning" %}
**All timestamps sent to the orderbook are in microseconds**, not milliseconds or seconds. This applies to every `deadline` and `ttl` on this precompile.
{% endhint %}

{% hint style="info" %}
**Orders are identified by a computed `order_id`, not the tx hash.** A resting order is keyed by

```text
order_id = keccak256(abi.encode(address signer, uint64 nonce, uint32 sequence))
```

where `signer` is the address that signed the transaction (for a [delegated](#delegation-envelope) order, use the delegate's address and nonce; the master still owns the order), `nonce` is the `submitOrder` transaction's nonce, and `sequence` is the intent's position inside a `submitBatch` envelope (`0` for a standalone `submitOrder`). Wherever a call references an existing order — `cancel(canceledOrder, …)` and `update(updatedOrder, …)` — pass this `order_id`. You can compute it yourself with the formula above, or read it back from `GET /v1/clob/orders/{account}`, which returns it as `order_id` (the originating `submitOrder` tx hash is exposed separately as `tx_hash`).
{% endhint %}

{% hint style="warning" %}
**`deadline`** is the latest batch the intent is allowed to be included in — the intent can land in any batch up to and including the one whose end matches `deadline`. It must be aligned to the market's `auction_interval` (a multiple of it), or the validator rejects the intent with `"CLOB validation failed: Deadline is not aligned to auction interval"`. Compute it as:

```text
deadline = ceil((now + LAG) / auction_interval) * auction_interval
```

`LAG` is the headroom you add to `now` so the intent reaches enough validators before its target batch. It is capped at **10 minutes**; aim for **at least 1 minute** under normal conditions, smaller when you want to target a specific upcoming batch.

The alignment rule applies to **every deadline-bearing call** on this precompile — `transfer` as much as orders, cancels, updates and triggers. All of them pass through the same validator check, so an unaligned transfer deadline is rejected just like an unaligned order deadline.

See [Batch Deadline](../../protocol/orderbook.md#batch-deadline) in the protocol reference for the full discussion of `deadline` semantics and the trade-offs around `LAG`.
{% endhint %}

### Order flags

`submitOrder` carries an order's boolean properties in a single `uint8 flags` bitfield rather than one `bool` argument per property. OR together the bits you want; `0` is a plain resting limit order.

| Bit | Value  | Flag          | Meaning                                                                                                                                     |
| --- | ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | `0x01` | `REDUCE_ONLY` | The order may only reduce the submitter's existing position. Perp markets only.                                                              |
| 1   | `0x02` | `IOC`         | Immediate-or-cancel: whatever does not match in the order's batch is cancelled at the end of it instead of resting on the book.              |
| 2   | `0x04` | `POST_ONLY`   | Refused if it crosses the book left by the previous batch; otherwise an ordinary order. See [Post-only orders](#post-only-orders).           |

Combinations are checked when the intent is validated:

* `IOC | POST_ONLY` is **rejected** (`post-only order cannot be immediate-or-cancel`) — an IOC order never rests, so it has nothing to post.
* `POST_ONLY` on a `Market` order is **rejected** (`post-only is not valid for a market order`) — a market order has no resting price, so it has nothing to post at.
* `REDUCE_ONLY | POST_ONLY` is fine, as is any other combination.
* Market orders must set `IOC` (`market orders must be immediate-or-cancel`).

{% hint style="warning" %}
**Bits 3–7 must be zero.** Calldata carrying a flag bit the network does not recognise is rejected, not masked off — so an intent is never executed with a property silently dropped from it. Future order properties arrive as new bits here rather than as another overload.
{% endhint %}

{% hint style="info" %}
**`submitOrder` is overloaded, and only the `flags` form is current.** Encode against the exact signature — the selector differs per overload:

| Signature                                                                             | Selector     | Status                                                                                                                              |
| ------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `submitOrder(bytes32,int256,uint256,uint8,uint128,uint128,uint8)`                      | `0x1e416275` | **Current.** The `flags` form; the only one that can request post-only.                                                              |
| `submitOrder(bytes32,int256,uint256,uint8,uint128,uint128,bool,bool)`                  | `0x435f7e71` | Deprecated. The old `reduceOnly, ioc` pair, still accepted; equivalent to setting bit 0 from `reduceOnly` and bit 1 from `ioc`.                         |

The `flags` overload can only be decoded by nodes that ship it, so a client that must also work against a network running an older build can keep emitting the deprecated `bool, bool` form — it is accepted unchanged, and it simply cannot request post-only.

`submitTrigger` still takes `bool reduceOnly, bool ioc` and has no `flags` argument, so a trigger's synthetic order cannot be post-only. `submitOrderTrigger` takes only `bool ioc`, so its orders cannot be post-only either.
{% endhint %}

### Post-only orders

A post-only order is meant to **add** liquidity, not take liquidity that was already resting. Set `POST_ONLY` (`0x04`) in `flags`.

Because pod matches in discrete batch auctions rather than on arrival, the check is made against the book as it stood **before** the batch, not against other orders that arrive in the same batch:

> **A post-only order is refused if it crosses the book left by the previous batch.** Otherwise it is an ordinary order: it can trade in the batch that admitted it, including as a taker against other orders that arrived in that batch.

What that means in practice:

* "Crosses" compares against the previous batch's best opposite price: a buy at or above the best ask, or a sell at or below the best bid (equal prices match). Your own resting orders count, and so do orders that are cancelled or expire in the same batch.
* If it crosses, the order never rests on the book. It is reported with the terminal status `post_only_refused`, which is distinct from `canceled` so you can tell a refusal from a cancel you sent yourself. A refusal is never partial; on spot markets the escrow is refunded.
* If it does not cross, it is admitted like any other limit order. If it matches orders that arrived in the same batch, it fills, and that fill pays the taker fee, since maker and taker are decided by the batch an order was included in. Whatever is left rests and is a maker from the next batch on.
* Two post-only orders admitted in the same batch that cross only each other are **not** refused: neither crossed the previous book, so they trade with each other.

**Amendments are checked the same way.** An `update` that re-queues a post-only order — a price change, or a size increase — is checked against the book as it stood before the batch. If the new price crosses it, the update is rejected with code `post_only_would_cross` and the order is cancelled. An update that only *decreases* the size keeps its queue priority and is never checked.

### Moving an order's end

`updateV2` is `update` plus a `ttl`, so one call can reprice or resize an order and move its end. The end may move later or earlier. The `ttl` value sets the new end:

* `0` keeps the order's current end. The update then acts like `update`: it changes only the price and the size.
* A value below ten years, in microseconds, is a duration from the batch that includes the update.
* A larger value is an absolute timestamp, in microseconds.

Queue place follows the rule for `update`: an update that only moves the end, or moves it and decreases the size, keeps the order's place; a price change or a size increase sends it to the back of its level.

An update that moves the end is refused, and the order left as it was, when the new end is less than one `auction_interval` after the batch that includes the update: `Order TTL is too short`.

The refusal reaches `pod_orders_v2` and `pod_activity` as a `modify_reject` with code `unspecified` and the message in `why`. When an update moves the end, the `modify` event of `pod_orders_v2` and `pod_activity`, the activity history, and the `modified` update of `pod_orders` carry the new end.

### Triggers tied to an order

`submitOrderTrigger` arms a take-profit or a stop-loss that is tied to one of your orders on a perp market. That order is the parent. Use tied triggers as the exits of an entry order. They never close more than the entry filled, also when you already hold a position on the same market.

The parent and its tied triggers form a group. The orders that the triggers place when they fire are the group orders. The group has a budget: the size that the parent filled, less the size that the group orders filled.

#### Parent order

The parent must be an order that you placed, on the same orderbook and on the opposite side of the trigger. It must rest on the book, or arrive in the same batch as the trigger. An immediate-or-cancel order can be a parent if it arrives in the same batch. To tie a trigger to an order that already rests, pass its `order_id`. Earlier fills of that order count. In a `submitBatch`, you can pass the position of the parent instead (see [Batch envelope](#batch-envelope)).

#### Size and budget

A tied trigger is always reduce-only. The `size` that you send is the most that the trigger can close of the parent's fills. When the trigger fires, it closes the part of those fills that it did not close yet, up to the budget. If the parent still rests, the trigger stays armed with the `size` that is left. `updateTrigger` sets the size that is left, not the total. For example, a trigger of 5 fires 2 and has 3 left. If you then update it with size 5 while the parent rests, it can close 7 in total.

Only a fill of a group order uses the budget, so a take-profit order that rests without a fill does not reduce the stop-loss. When a group order fills, the other group orders shrink to the budget that is left. The armed triggers shrink too, once the parent left the book.

#### Minimum order value

A new tied trigger must reach the minimum order value. Its value is the size times the limit price. Fills can later take a tied trigger or a group order below the minimum. It still works, and you can still change its price or make it larger, also if the new value stays below the minimum.

An update is refused when the new value is below the minimum and one of these is true:

- The value before the update was at or above the minimum.
- The update makes the size smaller.

If you raise the value to the minimum or above, you cannot take it back below.

#### When triggers are removed

A parent leaves the book when it fills in full, when you cancel it, or when it expires. These events remove tied triggers and group orders:

| Event | Result |
| --- | --- |
| The parent leaves the book without a fill. | Its triggers are removed. |
| The parent leaves the book after a fill. | Each trigger stays for the part of the fills that it did not close yet, up to the budget. |
| The budget reaches zero after the parent left the book. | The triggers and the group orders are removed. |
| Your position closes or changes side. | The group orders are removed. Triggers whose parent left the book are removed too, unless a fill of the parent opened the new position. Triggers whose parent still rests stay armed. |

{% hint style="warning" %}
A stop-loss does not carry over to your next position. If you close the position after the parent left the book, its tied triggers are removed. Send new triggers with the next entry.
{% endhint %}

If you close only a part of your position yourself, the budget does not change. The exits can then close a part of an older position, up to the budget. They never flip your position.

Example: you are long 5. You send a buy of 10 with a take-profit and a stop-loss of 10 each.

1. The buy fills 4. You are long 9.
2. The stop-loss fires and its order sells 4. You are long 5, and the stop-loss has 6 left.
3. The buy fills its last 6 and leaves the book. You are long 11, and both triggers have size 6.
4. The take-profit fires and its order sells 6. The stop-loss is removed, and you keep your long 5.

#### Refusals

The node rejects the transaction when `size` is zero, when the market is not a perp market, or when `parentOrder` is below 2^32 outside a `submitBatch`. If such a trigger is part of a `submitBatch`, the node rejects the whole batch, the entry order included. Other refusals happen when the batch executes. They arrive as events on `pod_orders_v2`, and the other calls of a `submitBatch` still execute:

| Case | Event | `code` |
| --- | --- | --- |
| The parent is not one of your orders on this orderbook, or it already left the book. | `trigger_reject` | `trigger_parent_not_found` |
| The trigger is on the same side as the parent. | `trigger_reject` | `trigger_parent_same_side` |
| `updateTrigger` sets the size to zero. | `trigger_modify_reject` | `trigger_attached_size_zero` |
| `updateTrigger` sets a size above the budget after the parent left the book. | `trigger_modify_reject` | `group_order_above_budget` |
| `update` grows a group order above the budget. | `modify_reject` | `group_order_above_budget` |
| `updateTrigger` breaks the rule for the [minimum order value](#minimum-order-value). The node usually rejects the transaction before this. | `trigger_modify_reject` | `notional_below_minimum` |
| `update` of a group order breaks the same rule. | `modify_reject` | `notional_below_minimum` |

#### Order ids

`GET /v1/clob/triggers/{account}`, `ob_getTriggers` and `pod_triggers` return the parent as `parent_order_id`. The first group order of a trigger has the `order_id` of the trigger. A trigger can fire again while its parent fills. Each later order has the id `keccak256(abi.encode(bytes32 triggerId, uint32 fires))`, where `fires` is the number of earlier fires.

### Account max leverage

`setMaxLeverage` sets your own max leverage on one perp market. Each perp market has a `max_leverage`, and `leverage` must be from 1 to that value. Your setting can only lower the leverage that the market allows.

The setting applies at the start of the batch that includes it, before that batch matches orders. From then on, an order that opens or grows your position on that market needs an initial margin of `1 / leverage` times its notional. Orders that reduce or close the position are not limited. For example, take an account with 100 USD of equity and no other positions. With a setting of 5, it can hold at most 500 USD of notional on that market.

If you already hold a position on the market, the node restates the `margin` of the position at the new rate. The `leverage` of the position changes with it. Maintenance margin, liquidation and the withdrawable balance keep the market's rate. Thus a lower setting does not make a position liquidatable, and it does not lock more of your balance.

There is no call that removes the setting. To lift the cap, set `leverage` to the market's `max_leverage`. The setting is a fixed number. If the market's `max_leverage` rises later, your limit stays at the value that you set.

Settings are not ordered by nonce. When several settings for one market run, the last one to run stays.

You can send `setMaxLeverage` on its own, as a `submitBatch` sub-intent, inside `delegated`, and as a [multisig inner call](multisig.md#inner-calls).

#### Your current setting

An applied setting has no event. Read it from the `max_leverage` list of `GET /v1/clob/positions/{account}` or `ob_getPositions`. Each entry has an `orderbook_id` and a `max_leverage`. A market where you never sent a setting is absent from the list.

#### Refusals

The node rejects the transaction when:

- the market is not a perp market: `max leverage applies to perp markets only`
- `leverage` is 0 or above the market's `max_leverage`: `leverage <n> outside 1..=<max>`

When the batch executes, the node can refuse a setting for other reasons. The refusal arrives on `pod_orders_v2` as a `leverage_reject` event. In the event, `n` is the nonce of your transaction, `lev` is the leverage that you asked for, and `code` and `why` give the reason. You keep your previous setting. For example, a setting from an account that has no balance on the orderbook gets `unspecified`.

### Transfers between accounts

`transfer` moves `amount` of `token` from the signer's balance to another account's balance. Both sides are accounts on Pod, so the funds stay on the network and the recipient can trade them immediately.

The call is **global, not orderbook-bound**: it names no `orderbookId`, because the balance it moves is shared across every market. It works standalone and as a `submitBatch` sub-intent.

**What is checked before attestation.** The transaction is rejected outright — it never lands — when:

* `amount` is zero.
* `recipient` is the signer. It would burn a nonce and move nothing.
* `recipient` is the zero address. Burning has to be deliberate, not a typo.
* `recipient` is a system precompile.
* `deadline` is unaligned to the auction interval, or points at a batch that has already executed.

The sender's balance is deliberately **not** checked there: pending fills can raise it before the batch executes. It is checked against the withdrawable balance when the batch executes, and a transfer the balance does not cover is reported as a failed outcome rather than rejected as a transaction.

{% hint style="warning" %}
**`transfer` cannot be delegated.** It is refused as the inner call of a `delegated` wrapper, and refused again when it appears inside a `delegated(submitBatch([…]))`. Pinning the recipient to the master — what makes a delegated call safe elsewhere — would force a self-transfer here, which moves nothing, so the envelope is refused instead. Allowing it would make a leaked delegate key worth as much as a leaked master key for the whole spendable balance.
{% endhint %}

**Following a transfer.** Every transfer has an id derived exactly like an `order_id`, so you can compute it before you submit:

```text
transfer_id = keccak256(abi.encode(address signer, uint64 nonce, uint32 sequence))
```

`sequence` is the intent's position inside a `submitBatch` envelope, `0` for a standalone `transfer`. A transfer has no receipt of its own — it settles inside the solver's `submitSolutions` transaction — so this channel is the only place its fate appears:

| Surface                                              | Use                                                                                                                                                                                                                        |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eth_subscribe("pod_transfers", { account, since })` | Live outcomes, one array per tick. `account` matches **either** side, so a recipient hears the credit as readily as a sender hears the debit. Each entry carries `transfer_id`, `from`, `to`, `token`, `amount` (18 decimals), `error` and `timestamp_us`. |

`error` is absent when the funds moved, and otherwise names why they did not:

* `insufficient_balance` — the sender's withdrawable balance did not cover it when the batch executed.
* `recipient_not_resident` — the recipient's account was not resident when the tick ran, so the credit had nowhere to land.
* `not_included` — the solver left the intent out of the solution its deadline pointed at.

All three mean **nothing moved on either side**. The nonce is spent either way, so retrying means a new transaction, which gets a new `transfer_id`.

### Batch envelope

`submitBatch` packs several single-intent calls (1–64) into a single signed transaction that lands atomically in one auction tick. Each entry in `inner` is the full ABI-encoded calldata of a single-intent function on **this** precompile (`submitOrder`, `cancel`, `update`, `submitTrigger`, `submitOrderTrigger`, `transfer`, …) — encoded exactly as a standalone call, including its 4-byte selector. Every sub-intent **must carry the same `deadline`** (the uniform-deadline invariant), and nested batches are rejected. For the full rules and a worked example, see [Submit a batch order](../guides/submit-a-batch-order.md).

A `submitOrderTrigger` sub-intent can name its parent by position: a `parentOrder` below 2^32 names the sub-intent at that position of the same batch. That sub-intent must be a `submitOrder` on the same orderbook, or the batch is rejected. You then do not have to know the nonce before you sign. See [Tie the triggers to the entry order](../guides/submit-a-batch-order.md#tie-the-triggers-to-the-entry-order).

### Delegation envelope

`delegated` lets a **delegate** key perform an orderbook call on behalf of a **master** account. The transaction is signed by the delegate; `signature` is the master's 65-byte `r ‖ s ‖ v` EIP-712 signature over `DelegationAuth { delegate, validUntil }` (domain `{ name: "pod delegation", version: "1", chainId }`), where `delegate` must equal the transaction's signer, and `inner` is the full ABI-encoded calldata of the wrapped call, including its 4-byte selector. The certificate is verified statelessly on every transaction — no registration, no on-chain state — and the intent is accepted only while `validUntil >= deadline` of the inner call (both in microseconds).

The inner intent is **owned by the master** (balances, resting-order owner, cancel/update target) while its `order_id` keys on the delegate (the tx signer). Any deadline-bearing call can be wrapped — single intents or a whole `submitBatch` — but `submitSolutions`, the market-lifecycle calls (`createMarket`, `disableMarket`, `settleMarket`, `updateMarketOracle`, `transferMarket`), and nested `delegated` are rejected, and so is `transfer`, both directly and inside a wrapped `submitBatch` (see [Transfers between accounts](#transfers-between-accounts)). Delegated calls are gas-exempt. For the concept and security model see [Key Delegation](../../protocol/key-delegation.md) in the protocol reference; for a worked example see [Delegate a trading key](../guides/delegate-a-trading-key.md).

### Market lifecycle

Markets are created, halted, settled, re-pointed at their price feeds and handed to a new owner with five **admin-only** calls on this precompile. `createMarket` may be sent by any address on the network's market-admin allowlist and makes the signer the market's **owner**; the other four are accepted only from that owner, and only while it is still on the allowlist. All five carry a `deadline` like every other intent, ride the solver's solutions, and are applied inside a batch, so every node moves the market through the same states at the same tick.

| Call | Effect |
| --- | --- |
| `createMarket(params, deadline, liveAt)` | Mints a market from a self-describing `MarketParams`. The orderbook id is **assigned by the protocol** (a counter) and returned as `bytes32`; nothing lets the caller pick it. The market is born `pending` at `deadline` and goes `active` at the first batch at or after `liveAt` that has seen an oracle price (spot markets flip unconditionally). |
| `disableMarket(orderbookId, deadline, disableAt)` | Schedules a halt. `disableAt` must be tick-aligned and at least the network's minimum notice past `deadline`. Until it, the book trades normally so users can exit; from that tick the market is `disabled` and **every** intent on it is refused. Resting orders and positions stay where they are, and the oracle price of the halt tick is captured as the settlement price. |
| `settleMarket(orderbookId, deadline)` | Closes a `disabled` market: every resting order is refunded and every position closed at the captured settlement price. The market stays listed as `settled` for history. Disable to settle is one-way; a "revived" market is a new `createMarket`. |
| `updateMarketOracle(orderbookId, deadline, oracleSpec, midSources)` | Rebinds the feeds of an `active` or `pending` market without touching orders or positions. `oracleSpec` is the comma-separated `<source>/<asset>` list with the first entry primary; empty is legal only for spot. A perp created against a feed that never served a price stays `pending` until this call points it at one. |
| `transferMarket(orderbookId, deadline, newOwner)` | Makes `newOwner` the market's owner, keeping its id, orders and positions. `newOwner` must be a non-zero address on the market-admin allowlist, so a market cannot be handed to an address that could not manage it. There is no accept step: the new owner does not sign anything. Any status can be transferred, including `disabled` (the new owner then settles it). |

`GET /v1/clob/markets` reports every market with its `owner`, its lifecycle `status` (`pending`, `active`, `disabled`, `settled`), plus `live_at_us`, `disable_at_us` and `settlement_price` when they apply, so a client can hide a halted book or warn users during a notice window.

{% hint style="warning" %}
**Intents due after a scheduled halt are refused up front.** Once `disable_at` is set, any order, cancel or update on that book whose `deadline` lies past the halt is rejected at submission with `market disables at …: an intent with deadline … could never execute`. Bots that stamp long deadlines should shorten them, or drop the book, as soon as `disable_at` appears, and a `submitBatch` that spans several books fails as a whole when one sub-intent trips this rule.
{% endhint %}

The lifecycle calls cannot be wrapped in `delegated` or carried inside `submitBatch`, and they pay flat gas with no exemption. A [multisig](multisig.md#market-admin) on the allowlist sends each one as the inner call of a call that its members sign.

### Solidity interface (ABI)

```solidity
/**
 * @title Orderbook
 * @notice A central limit order book for trading assets.
 * @dev Handles order placement, cancellation, and fund management.
 */
contract Orderbook {

    enum Side { Buy, Sell }
    enum OrderType { Limit, Market }
    enum MarketType { Spot, Perp }

    // Trigger kind for a TP/SL trigger (perp markets only).
    enum TriggerType { TakeProfit, StopLoss }

    // Exposure-association for a trigger.
    // None: standalone — removed only by a user cancel, TTL expiry, or its own fire.
    // Asset: binds the trigger to the asset the market type implies — on perp
    //        markets the venue cancels the armed trigger (and any resting synthetic
    //        order it already produced) at the end of the batch in which the
    //        bidder's position on the pair reaches size 0; on spot markets it
    //        cancels the armed trigger when the bidder's base-asset holdings hit 0.
    //        A `submitOrderTrigger` trigger reports Asset, but it stays armed while
    //        its parent order rests.
    //        (Renamed from `Position`; same ABI value — older nodes report it as
    //        `position` in RPC responses.)
    enum TriggerGrouping { None, Asset }

    // --- Order Management ---

    // Bits of `submitOrder`'s `flags` argument. OR together the ones you want;
    // 0 is a plain resting limit order. Bits 3-7 are unassigned and MUST be
    // zero — a node rejects calldata carrying a flag bit it does not know
    // rather than ignoring it. New order properties become a new bit here.
    uint8 constant REDUCE_ONLY = 0x01; // perp markets only
    uint8 constant IOC         = 0x02;
    uint8 constant POST_ONLY   = 0x04;

    /**
     * Submits a new order to the orderbook.
     * The direction of the trade (Bid/Ask) is determined by the sign of the size.
     * @param orderbookId The unique identifier of the specific market (e.g., ETH-USDC).
     * @param size The size of the order. Positive (+) for Buy/Bid, Negative (-) for Sell/Ask.
     * @param price The limit price for the order.
     * @param orderType The order type (Limit or Market).
     * @param deadline The timestamp limit for this order to be included in a batch in microseconds. Must be a multiple of the market's `auction_interval`.
     * @param ttl The "Time To Live" duration in microseconds; how long the order remains active in the book.
     * @param flags Bitfield of the order's properties — REDUCE_ONLY, IOC, POST_ONLY (see above).
     *        IOC | POST_ONLY is rejected, as is POST_ONLY on a Market order.
     */
    function submitOrder(
        bytes32 orderbookId,
        int256 size,
        uint256 price,
        OrderType orderType,
        uint128 deadline,
        uint128 ttl,
        uint8 flags
    ) public {}

    /**
     * @notice Deprecated: the pre-`flags` form of `submitOrder`, kept so calldata
     *         written against it still decodes. It cannot request POST_ONLY.
     *         Equivalent to the current form with bit 0 set from `reduceOnly`
     *         and bit 1 from `ioc`.
     */
    function submitOrder(
        bytes32 orderbookId,
        int256 size,
        uint256 price,
        OrderType orderType,
        uint128 deadline,
        uint128 ttl,
        bool reduceOnly,
        bool ioc
    ) public {}

    /**
     * @notice Cancels an existing open order.
     * @param orderbookId The unique identifier of the market the order belongs to.
     * @param canceledOrder The `order_id` of the order to cancel — the computed
     *        `keccak256(abi.encode(signer, nonce, sequence))`, also returned as `order_id` by
     *        `GET /v1/clob/orders/{account}`. This is NOT the `submitOrder` tx hash.
     * @param deadline The Unix timestamp after which this cancellation request is invalid in microseconds. Must be a multiple of the market's `auction_interval`.
     */
    function cancel(
        bytes32 orderbookId,
        bytes32 canceledOrder,
        uint128 deadline
    ) public {}

    /**
     * @notice Updates an existing open order.
     * @param orderbookId The unique identifier of the market the order belongs to.
     * @param updatedOrder The `order_id` of the order to update — the computed
     *        `keccak256(abi.encode(signer, nonce, sequence))`, also returned as `order_id` by
     *        `GET /v1/clob/orders/{account}`. This is NOT the `submitOrder` tx hash.
     * @param newSize The new size for the order.
     * @param newPrice The new price for the order.
     * @param token The token used to cover any additional collateral required by the update.
     * @param deadline The Unix timestamp after which this update is invalid in microseconds. Must be a multiple of the market's `auction_interval`.
     */
    function update(
        bytes32 orderbookId,
        bytes32 updatedOrder,
        uint256 newSize,
        uint256 newPrice,
        address token,
        uint128 deadline
    ) public {}

    /**
     * @notice Updates an existing open order, and can move its end. Like `update`
     *         without `token`, plus `ttl`.
     * @param orderbookId The unique identifier of the market the order belongs to.
     * @param updatedOrder The `order_id` of the order to update, as for `update`.
     * @param newSize The new size for the order.
     * @param newPrice The new price for the order.
     * @param deadline The Unix timestamp after which this update is invalid in microseconds. Must be a multiple of the market's `auction_interval`.
     * @param ttl The order's new end in microseconds, read like `submitOrder`'s `ttl`:
     *        below ten years it is a duration from the batch that includes the update,
     *        otherwise an absolute timestamp. `0` keeps the order's end.
     */
    function updateV2(
        bytes32 orderbookId,
        bytes32 updatedOrder,
        uint256 newSize,
        uint256 newPrice,
        uint128 deadline,
        uint128 ttl
    ) public {}

    // --- Data Retrieval ---

    /**
     * @notice Token balance for an account, as a signed integer.
     * @param token The address of the token to check.
     * @param account The address of the account to check.
     * @return Native USD: cash adjusted for unsettled funding (negative if the account is underwater).
     *         Other tokens: the raw spot balance.
     */
    function balanceOf(address token, address account) public view returns (int256) {}

    /**
     * @notice Withdrawable balance for an account.
     * @param token The address of the token to check.
     * @param account The address of the account to check.
     * @return Native USD: perps equity minus reserved initial margin (never negative).
     *         Other tokens: the raw spot balance (no margin deducted).
     */
    function withdrawableBalance(address token, address account) public view returns (uint256) {}

    // --- Fund Management ---

    /**
     * @notice Moves tokens from the caller's balance to another account's
     *         balance. Both sides are accounts on Pod.
     * @dev Global rather than orderbook-bound: the balance it moves is shared
     *      across every market, so there is no `orderbookId`. Valid standalone
     *      and as a `submitBatch` sub-intent, but **never** under `delegated` —
     *      including inside a delegated `submitBatch`. Rejected before
     *      attestation when `amount` is zero, when `recipient` is the caller,
     *      the zero address or a system precompile, or when `deadline` is
     *      unaligned or already executed. The caller's balance is checked at
     *      execution instead, so an insufficient balance arrives as a
     *      `pod_transfers` outcome rather than as a rejected transaction. See
     *      "Transfers between accounts" above.
     * @param token The address of the token to move.
     * @param recipient The account to credit, on Pod.
     * @param amount The amount to move, in Pod's 18 decimals. Must be non-zero.
     * @param deadline The latest batch this intent may be included in, in microseconds. Must be a multiple of the market's `auction_interval`.
     */
    function transfer(
        address token,
        address recipient,
        uint256 amount,
        uint128 deadline
    ) public {}

    // --- Account settings (perp markets only) ---

    /**
     * @notice Sets the caller's own max leverage on a perp market. See
     *         "Account max leverage" above.
     * @dev Rejected before attestation on a spot market, or when `leverage` is
     *      outside 1 to the market's `max_leverage`. Applies at the start of
     *      the batch that includes it, and limits only orders that open or grow
     *      a position. There is no unset. To lift the cap, set the market's
     *      `max_leverage`.
     * @param orderbookId The unique identifier of the perp market.
     * @param leverage The new max leverage, from 1 to the market's `max_leverage`.
     * @param deadline The latest batch this intent may be included in, in microseconds. Must be a multiple of the market's `auction_interval`.
     */
    function setMaxLeverage(
        bytes32 orderbookId,
        uint32 leverage,
        uint128 deadline
    ) public {}

    // --- TP/SL triggers (perp markets only) ---

    /**
     * @notice Arms a take-profit / stop-loss trigger on a perp market.
     * @dev The trigger rests on the venue until it fires, is cancelled, or its TTL
     *      expires. It fires when the pair's mark price crosses `triggerPrice` in the
     *      direction implied by the order side (sign of `size`) and `triggerType`:
     *
     *        | Side | Type       | Fires when             |
     *        |------|------------|------------------------|
     *        | Buy  | TakeProfit | mark price <= trigger  |
     *        | Buy  | StopLoss   | mark price >= trigger  |
     *        | Sell | TakeProfit | mark price >= trigger  |
     *        | Sell | StopLoss   | mark price <= trigger  |
     *
     *      On firing the venue emits a synthetic limit order (price `limitPrice`,
     *      size `size`) that is admitted into the matching batch like any other order.
     * @param orderbookId The unique identifier of the perp market.
     * @param size The signed base amount of the order produced when the trigger fires.
     *        Positive (+) for Buy/long, negative (-) for Sell/short.
     * @param limitPrice The limit price of the synthetic order produced when the trigger fires.
     * @param triggerPrice The mark-price threshold that fires the trigger.
     * @param triggerType TakeProfit or StopLoss.
     * @param grouping Whether the trigger is bound to the bidder's exposure on the pair (see TriggerGrouping).
     * @param deadline The latest batch this intent may be included in, in microseconds. Must be a multiple of the market's `auction_interval`.
     * @param ttl The "Time To Live" duration in microseconds; how long the armed trigger remains active.
     * @param reduceOnly If true, the synthetic order will only reduce an existing position.
     * @param ioc If true, the synthetic order is Immediate-Or-Cancel: any unmatched portion is cancelled at the end of the batch it fires in.
     */
    function submitTrigger(
        bytes32 orderbookId,
        int256 size,
        uint256 limitPrice,
        uint256 triggerPrice,
        TriggerType triggerType,
        TriggerGrouping grouping,
        uint128 deadline,
        uint128 ttl,
        bool reduceOnly,
        bool ioc
    ) public {}

    /**
     * @notice Arms a take-profit / stop-loss trigger tied to an order of the
     *         caller, its parent. See "Triggers tied to an order" above.
     * @dev Perp markets only. Always reduce-only, on the other side of the parent.
     * @param orderbookId The unique identifier of the perp market.
     * @param parentOrder The `order_id` of the parent. Inside a `submitBatch`, a value
     *        below 2^32 names the `submitOrder` sub-intent at that position.
     * @param size The signed base amount: the most the trigger can close of the parent's fills.
     *        Opposite in sign to the parent's size. Must be non-zero.
     * @param limitPrice The limit price of the order produced when the trigger fires.
     * @param triggerPrice The mark-price threshold that fires the trigger.
     * @param triggerType TakeProfit or StopLoss.
     * @param deadline The latest batch this intent may be included in, in microseconds. Must be a multiple of the market's `auction_interval`.
     * @param ttl The "Time To Live" duration in microseconds; how long the armed trigger remains active.
     * @param ioc If true, the order produced when the trigger fires is Immediate-Or-Cancel.
     */
    function submitOrderTrigger(
        bytes32 orderbookId,
        bytes32 parentOrder,
        int256 size,
        uint256 limitPrice,
        uint256 triggerPrice,
        TriggerType triggerType,
        uint128 deadline,
        uint128 ttl,
        bool ioc
    ) public {}

    /**
     * @notice Cancels an armed trigger.
     * @param orderbookId The unique identifier of the market the trigger belongs to.
     * @param triggerOrder The `order_id` of the trigger to cancel — the computed
     *        `keccak256(abi.encode(signer, nonce, sequence))`, also returned as `order_id`
     *        by `GET /v1/clob/triggers/{account}`. This is NOT the `submitTrigger` tx hash.
     * @param deadline The latest batch this intent may be included in, in microseconds. Must be a multiple of the market's `auction_interval`.
     */
    function cancelTrigger(
        bytes32 orderbookId,
        bytes32 triggerOrder,
        uint128 deadline
    ) public {}

    /**
     * @notice Updates an armed trigger. The `grouping` mode is immutable and cannot be changed.
     * @param orderbookId The unique identifier of the market the trigger belongs to.
     * @param triggerOrder The `order_id` of the trigger to update — the computed
     *        `keccak256(abi.encode(signer, nonce, sequence))`, also returned as `order_id`
     *        by `GET /v1/clob/triggers/{account}`. This is NOT the `submitTrigger` tx hash.
     * @param newSize The new signed base amount of the order produced when the trigger fires.
     * @param newLimitPrice The new limit price of the synthetic order.
     * @param newTriggerPrice The new mark-price threshold that fires the trigger.
     * @param deadline The latest batch this intent may be included in, in microseconds. Must be a multiple of the market's `auction_interval`.
     */
    function updateTrigger(
        bytes32 orderbookId,
        bytes32 triggerOrder,
        int256 newSize,
        uint256 newLimitPrice,
        uint256 newTriggerPrice,
        uint128 deadline
    ) public {}

    // --- Batch envelope ---

    /**
     * @notice Carries multiple single-intent calls in one signed transaction.
     * @dev Each `inner[i]` is the full ABI-encoded calldata of one of the other
     *      single-intent functions on this contract — `submitOrder`, `cancel`,
     *      `update`, `submitTrigger`, `submitOrderTrigger`, `cancelTrigger`,
     *      `updateTrigger`, `setMaxLeverage`, or `transfer`. The whole envelope is atomic: it lands in a
     *      single auction tick, so every sub-intent must carry the **same**
     *      `deadline`. Constraints (enforced at validation):
     *      - 1 to 64 sub-intents (the cap is configurable by the operator).
     *      - All sub-intents share one `deadline` (uniform-deadline invariant).
     *      - Nested batches are rejected — `inner[i]` may not itself be a `submitBatch`.
     * @param inner The ABI-encoded calldata of each sub-intent, in order.
     */
    function submitBatch(bytes[] calldata inner) public {}

    // --- Market lifecycle (admin-only; see "Market lifecycle" above) ---

    /**
     * @notice Full self-describing market definition for `createMarket`. The
     *         perp-only fields are ignored for `MarketType.Spot`.
     * @dev `oracleSpec` is the comma-separated `"<source>/<asset>"` list with the
     *      first entry primary; required for `Perp`, empty for `Spot`.
     *      `midSources` are external mid-price feeds and may be empty. Durations
     *      are microseconds; amounts and prices are 1e18-scaled.
     */
    struct MarketParams {
        address baseToken;
        address quoteToken;
        string baseSymbol;
        string quoteSymbol;
        string baseName;
        string quoteName;
        MarketType marketType;
        uint256 tickPrecision;
        uint256 lotSize;
        uint256 minNotional;
        uint256 maxPrice;
        uint256 maxPositionSize;
        string oracleSpec;
        string[] midSources;
        // -- perp-only --
        uint32 maxLeverage;
        int32 interestRate;
        uint32 maxFundingRate;
        uint32 maxPremium;
        uint32 markPriceClamp;
        uint64 fundingWindowMicros;
        uint64 emaWindowMicros;
        uint256 impactNotional;
    }

    /**
     * @notice Creates a market owned by the signer, who must be a market admin.
     * @dev The orderbook id is protocol-assigned and returned; it is never chosen
     *      by the caller. `deadline` is the inclusion batch (microseconds) that
     *      creates the market in `pending` status; `liveAt` (>= `deadline`,
     *      tick-aligned) is the batch from which it may go `active` — at the
     *      first executed batch at/after it that has seen an oracle price, or
     *      unconditionally for a spot market.
     */
    function createMarket(
        MarketParams calldata params,
        uint128 deadline,
        uint128 liveAt
    ) public returns (bytes32) {}

    /**
     * @notice Schedules a halt of `orderbookId`. Owner-only.
     * @dev `disableAt` must be tick-aligned and at least the network's minimum
     *      notice past `deadline`. The book trades normally until the halt; from
     *      that batch every intent on it is refused and the oracle price is
     *      captured as the settlement price.
     */
    function disableMarket(bytes32 orderbookId, uint128 deadline, uint128 disableAt) public {}

    /**
     * @notice Settles a `disabled` market: refunds every resting order and closes
     *         every position at the captured settlement price. Owner-only.
     */
    function settleMarket(bytes32 orderbookId, uint128 deadline) public {}

    /**
     * @notice Rebinds the oracle feeds of an `active` or `pending` market.
     *         Owner-only.
     * @dev `oracleSpec` is the comma-separated `"<source>/<asset>"` list, first
     *      entry primary; empty is legal only for a spot market, a perp must keep
     *      one. Orders, positions and the mark price are untouched.
     */
    function updateMarketOracle(
        bytes32 orderbookId,
        uint128 deadline,
        string calldata oracleSpec,
        string[] calldata midSources
    ) public {}

    /**
     * @notice Makes `newOwner` the owner of `orderbookId`. Owner-only.
     * @dev `newOwner` must be a non-zero market admin. Orders, positions and
     *      the orderbook id are untouched.
     */
    function transferMarket(bytes32 orderbookId, uint128 deadline, address newOwner) public {}

    // --- Delegation envelope ---

    /**
     * @notice Performs an orderbook call on behalf of a master account. The
     *         transaction is signed by the delegate; the master's authorization
     *         travels inside the call and is verified on every transaction.
     * @dev `signature` is the master's 65-byte `r‖s‖v` EIP-712 signature (v = 27/28)
     *      over `DelegationAuth { address delegate; uint64 validUntil; }` with domain
     *      `{ name: "pod delegation", version: "1", chainId }`, where `delegate` must
     *      equal the transaction's signer. Constraints (enforced at validation):
     *      - `validUntil` must be >= the inner call's `deadline` (both microseconds).
     *      - `inner` must be a deadline-bearing call — a single intent or a
     *        `submitBatch`. `submitSolutions`, the market-lifecycle calls
     *        (`createMarket`, `disableMarket`, `settleMarket`,
     *        `updateMarketOracle`, `transferMarket`), and nested `delegated` are rejected; view
     *        functions cannot be wrapped.
     *      - `transfer` is rejected, both as `inner` and inside a wrapped
     *        `submitBatch`: a delegate must not be able to name the recipient.
     *      The inner intent is owned by `master` (balances, resting-order owner,
     *      cancel/update target), while its `order_id` keys on the delegate
     *      (the tx signer). Delegated calls are gas-exempt.
     * @param master The account the wrapped call is performed on behalf of.
     * @param validUntil Expiry of the delegation certificate, in microseconds.
     * @param signature The master's 65-byte EIP-712 signature authorizing the delegate.
     * @param inner The full ABI-encoded calldata of the wrapped call, including its selector.
     */
    function delegated(
        address master,
        uint64 validUntil,
        bytes calldata signature,
        bytes calldata inner
    ) public {}
}
```
