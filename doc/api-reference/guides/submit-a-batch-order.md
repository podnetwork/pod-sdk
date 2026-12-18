# Submit a batch order

This guide shows how to send several intents in a single signed transaction using the orderbook's `submitBatch` envelope. A common use is to place an entry order together with its take-profit and stop-loss triggers atomically, so they all target the same auction tick.

For the envelope's rules and constraints, see [Batch envelope](../applications-precompiles/orderbook.md#batch-envelope) in the Orderbook precompile reference. See the [Orderbook precompile reference](../applications-precompiles/orderbook.md) for the timestamp unit, deadline-alignment, and TTL rules that apply to every call below.

Each entry in `inner` is the full ABI-encoded calldata of a single-intent call (`submitOrder`, `submitTrigger`, etc.), and **every sub-intent must carry the same `deadline`** so the whole envelope lands in one tick.

## Steps

1. ABI-encode each single-intent call (entry order, take-profit trigger, stop-loss trigger).
2. Pass them as the `inner` array to `submitBatch`.

The example opens a 5 NVDA long at $140 and arms two asset-grouped (position-bound), reduce-only triggers — a take-profit that sells at $160 and a stop-loss that fires at $120.

A stop fires once the mark is already past its trigger, so a limit at the trigger would rest on the wrong side of the book and not fill. The stop-loss below takes a limit 5% past its trigger ($114) and `ioc`: it fills within that bound like a market order, and cancels whatever a gap leaves unfilled. The take-profit keeps its limit at the trigger, which the mark has reached when it fires.

{% tabs %}
{% tab title="TypeScript (ethers.js)" %}
```typescript
import { ethers } from "ethers";

const provider = new ethers.JsonRpcProvider("https://brahma.pod.network");
const wallet = new ethers.Wallet(PRIVATE_KEY, provider);

const ORDERBOOK = "0x50d0000000000000000000000000000000000002";
const abi = [
  "function submitOrder(bytes32 orderbookId, int256 size, uint256 price, uint8 orderType, uint128 deadline, uint128 ttl, uint8 flags)",
  "function submitTrigger(bytes32 orderbookId, int256 size, uint256 limitPrice, uint256 triggerPrice, uint8 triggerType, uint8 grouping, uint128 deadline, uint128 ttl, bool reduceOnly, bool ioc)",
  "function submitBatch(bytes[] inner)",
];

// `submitOrder` flags bits. `submitTrigger` keeps its two booleans and has no
// flags argument, so a trigger's synthetic order cannot be post-only.
const REDUCE_ONLY = 0x01;
const IOC = 0x02;
const POST_ONLY = 0x04;

const orderbook = new ethers.Contract(ORDERBOOK, abi, wallet);

const nvdaPerpId = "0x0000000000000000000000000000000000000000000000000000000000000001"; // NVDA-USD perp on mainnet

// Deadlines must be an exact multiple of the market's auction interval
// (500 ms on every mainnet market) or validators reject the intent.
const AUCTION_INTERVAL = 500_000n; // microseconds
const deadlineAfter = (lagUs: bigint): bigint =>
  ((BigInt(Date.now()) * 1000n + lagUs + AUCTION_INTERVAL - 1n) / AUCTION_INTERVAL) * AUCTION_INTERVAL;

// One shared deadline for the whole envelope — required by submitBatch.
const deadline = deadlineAfter(10_000_000n);
const ttl = 60n * 1_000_000n;
const size = ethers.parseEther("5"); // +5 NVDA long

// 1. Entry: 5 NVDA long at $140 limit
const entry = orderbook.interface.encodeFunctionData("submitOrder", [
  nvdaPerpId, size, ethers.parseEther("140"), 0 /* Limit */, deadline, ttl, 0 /* flags */,
]);

// 2. Take-profit: sell 5 NVDA when price reaches $160 (reduceOnly, tied to the position)
const takeProfit = orderbook.interface.encodeFunctionData("submitTrigger", [
  nvdaPerpId, -size, ethers.parseEther("160"), ethers.parseEther("160"),
  0 /* TakeProfit */, 1 /* Asset */, deadline, ttl, true, false,
]);

// 3. Stop-loss: when price drops to $120, sell 5 NVDA down to $114 (5% bound), ioc (reduceOnly, tied to the position)
const stopLoss = orderbook.interface.encodeFunctionData("submitTrigger", [
  nvdaPerpId, -size, ethers.parseEther("114"), ethers.parseEther("120"),
  1 /* StopLoss */, 1 /* Asset */, deadline, ttl, true, true,
]);

// Submit all three as one atomic envelope
const tx = await orderbook.submitBatch([entry, takeProfit, stopLoss]);
console.log("Batch tx:", tx.hash);
```
{% endtab %}

{% tab title="Rust (alloy)" %}
```rust
use alloy::providers::ProviderBuilder;
use alloy::signers::local::PrivateKeySigner;
use alloy::sol;
use alloy::sol_types::SolCall;
use alloy::primitives::{U256, I256, FixedBytes};

sol! {
    #[sol(rpc)]
    contract Orderbook {
        enum OrderType { Limit, Market }
        enum TriggerType { TakeProfit, StopLoss }
        enum TriggerGrouping { None, Asset }
        function submitOrder(
            bytes32 orderbookId, int256 size, uint256 price,
            OrderType orderType, uint128 deadline, uint128 ttl,
            uint8 flags
        ) public;
        function submitTrigger(
            bytes32 orderbookId, int256 size, uint256 limitPrice, uint256 triggerPrice,
            TriggerType triggerType, TriggerGrouping grouping, uint128 deadline, uint128 ttl,
            bool reduceOnly, bool ioc
        ) public;
        function submitBatch(bytes[] inner) public;
    }
}

let signer: PrivateKeySigner = PRIVATE_KEY.parse()?;
let provider = ProviderBuilder::new()
    .wallet(signer.clone())
    .on_http("https://brahma.pod.network".parse()?);

let orderbook = Orderbook::new(
    "0x50d0000000000000000000000000000000000002".parse()?,
    &provider,
);

let nvda_perp_id = FixedBytes::left_padding_from(&[1]); // NVDA-USD perp on mainnet
let one_e18 = U256::from(10).pow(U256::from(18));

// Deadlines must be an exact multiple of the market's auction interval
// (500 ms on every mainnet market) or validators reject the intent.
const AUCTION_INTERVAL_US: u128 = 500_000;
let now_us = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)?
    .as_micros();

// One shared deadline for the whole envelope — required by submitBatch.
let deadline = (now_us + 10_000_000).div_ceil(AUCTION_INTERVAL_US) * AUCTION_INTERVAL_US;
let ttl = 60 * 1_000_000;
let size = I256::from_raw(U256::from(5) * one_e18); // +5 NVDA long

// 1. Entry: 5 NVDA long at $140 limit
let entry = Orderbook::submitOrderCall {
    orderbookId: nvda_perp_id,
    size,
    price: U256::from(140) * one_e18,
    orderType: Orderbook::OrderType::Limit,
    // flags — 0 rests on the book; POST_ONLY (0x04) to refuse it if it crosses the book
    deadline, ttl, flags: 0,
}.abi_encode();

// 2. Take-profit: sell 5 NVDA when price reaches $160 (reduceOnly, tied to the position)
let take_profit = Orderbook::submitTriggerCall {
    orderbookId: nvda_perp_id,
    size: -size,
    limitPrice: U256::from(160) * one_e18,
    triggerPrice: U256::from(160) * one_e18,
    triggerType: Orderbook::TriggerType::TakeProfit,
    grouping: Orderbook::TriggerGrouping::Asset,
    deadline, ttl, reduceOnly: true, ioc: false,
}.abi_encode();

// 3. Stop-loss: when price drops to $120, sell 5 NVDA down to $114 (5% bound), ioc (reduceOnly, tied to the position)
let stop_loss = Orderbook::submitTriggerCall {
    orderbookId: nvda_perp_id,
    size: -size,
    limitPrice: U256::from(114) * one_e18,
    triggerPrice: U256::from(120) * one_e18,
    triggerType: Orderbook::TriggerType::StopLoss,
    grouping: Orderbook::TriggerGrouping::Asset,
    deadline, ttl, reduceOnly: true, ioc: true,
}.abi_encode();

// Submit all three as one atomic envelope
let tx = orderbook
    .submitBatch(vec![entry.into(), take_profit.into(), stop_loss.into()])
    .send().await?;
println!("Batch tx: {:?}", tx.tx_hash());
```
{% endtab %}
{% endtabs %}

## Tie the triggers to the entry order

The triggers above are tied to the position, so they can also close a position that you held before the entry. If the entry leaves the book without a fill, they stay armed as long as you have a position or another order on the market. To tie each trigger to the entry order instead, send it with `submitOrderTrigger`. Each trigger then closes only what the entry filled, and is removed if the entry leaves the book without a fill. For the rules, see [Triggers tied to an order](../applications-precompiles/orderbook.md#triggers-tied-to-an-order).

`parentOrder` is the position of the entry in `inner`, here `0`. A tied trigger is always reduce-only, so the call has no `grouping` and no `reduceOnly` argument.

The examples below extend the ones above. Add the `submitOrderTrigger` signature to the ABI, and replace the two trigger encodings.

The stop-loss here is not `ioc`, unlike the one above. When an `ioc` order from a tied trigger does not fill, the size that the trigger fired is spent. That part of the position then has no stop. A stop-loss order that rests can still fill when the price comes back to its limit.

{% tabs %}
{% tab title="TypeScript (ethers.js)" %}
```typescript
// Add to `abi`:
"function submitOrderTrigger(bytes32 orderbookId, bytes32 parentOrder, int256 size, uint256 limitPrice, uint256 triggerPrice, uint8 triggerType, uint128 deadline, uint128 ttl, bool ioc)",
```

```typescript
// The entry is inner[0].
const ENTRY = ethers.ZeroHash;

const takeProfit = orderbook.interface.encodeFunctionData("submitOrderTrigger", [
  nvdaPerpId, ENTRY, -size, ethers.parseEther("160"), ethers.parseEther("160"),
  0 /* TakeProfit */, deadline, ttl, false /* ioc */,
]);

const stopLoss = orderbook.interface.encodeFunctionData("submitOrderTrigger", [
  nvdaPerpId, ENTRY, -size, ethers.parseEther("114"), ethers.parseEther("120"),
  1 /* StopLoss */, deadline, ttl, false /* ioc */,
]);

const tx = await orderbook.submitBatch([entry, takeProfit, stopLoss]);
```
{% endtab %}

{% tab title="Rust (alloy)" %}
```rust
// Add to the `sol!` contract:
function submitOrderTrigger(
    bytes32 orderbookId, bytes32 parentOrder, int256 size, uint256 limitPrice,
    uint256 triggerPrice, TriggerType triggerType, uint128 deadline, uint128 ttl,
    bool ioc
) public;
```

```rust
// The entry is inner[0].
let entry_position = FixedBytes::ZERO;

let take_profit = Orderbook::submitOrderTriggerCall {
    orderbookId: nvda_perp_id,
    parentOrder: entry_position,
    size: -size,
    limitPrice: U256::from(160) * one_e18,
    triggerPrice: U256::from(160) * one_e18,
    triggerType: Orderbook::TriggerType::TakeProfit,
    deadline, ttl, ioc: false,
}.abi_encode();

let stop_loss = Orderbook::submitOrderTriggerCall {
    orderbookId: nvda_perp_id,
    parentOrder: entry_position,
    size: -size,
    limitPrice: U256::from(114) * one_e18,
    triggerPrice: U256::from(120) * one_e18,
    triggerType: Orderbook::TriggerType::StopLoss,
    deadline, ttl, ioc: false,
}.abi_encode();

let tx = orderbook
    .submitBatch(vec![entry.into(), take_profit.into(), stop_loss.into()])
    .send().await?;
```
{% endtab %}
{% endtabs %}
