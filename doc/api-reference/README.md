# Getting Started

Pod provides an Ethereum-like interface, so developers can use existing toolchains and wallets out of the box - `ethers.js`, `viem`, `web3.py`, `alloy`, `cast`, or any EVM-compatible library. No new SDKs or custom clients required.

```javascript
import { ethers } from "ethers";

const provider = new ethers.JsonRpcProvider("https://staging-rpc.podtestnet.dev");
const balance = await provider.getBalance("0xYourAddress");
```

{% cards %}
{% card title="Fund your wallet" href="https://staging-app.podtestnet.dev" %}
Get testnet tokens with the Mint button in the app
{% endcard %}
{% card title="Explorer" href="https://staging-app.podtestnet.dev" %}
View transactions in the app
{% endcard %}
{% endcards %}

## Network Configuration

{% tabs %}
{% tab title="Testnet" %}
| Property        | Value                                                        |
| --------------- | ------------------------------------------------------------ |
| Name            | `pod`                                                        |
| RPC             | `https://staging-rpc.podtestnet.dev`                         |
| Chain ID        | `129302`                                                     |
| Explorer        | `https://staging-app.podtestnet.dev`                         |
| Currency Symbol | `USD`                                                        |
| EVM Version     | `Prague` (Ethereum block 22,431,084, Released May 7th, 2025) |
{% endtab %}

{% tab title="Mainnet" %}
| Property        | Value                                                        |
| --------------- | ------------------------------------------------------------ |
| Name            | `pod`                                                        |
| RPC             | `https://brahma.pod.network`                                 |
| WebSocket       | `wss://brahma.pod.network`                                   |
| Chain ID        | `1293`                                                       |
| Explorer        | `https://app.exotic.xyz/explorer`                            |
| Status Page     | `https://status.pod.network`                                 |
| Currency Symbol | `USD`                                                        |
| EVM Version     | `Prague` (Ethereum block 22,431,084, Released May 7th, 2025) |
{% endtab %}
{% endtabs %}

## Next Steps

{% hint style="info" %}
**Transaction hashes as identifiers.** Pod often uses the **transaction hash** — the value returned by `eth_sendRawTransaction` when the transaction was submitted — as the identifier for the entity that transaction created. For example, a bridge withdrawal's claim proof is fetched by the withdrawal tx hash.

A bridge withdrawal follows this rule: it is always its own transaction, so that transaction's hash is its identity — what its outcome is reported under, and what its claim proof is fetched by at `GET /v1/bridge/withdrawals/by-id/{tx_hash}`. Withdrawals made before this design carry a computed id in the same field, served by the same lookups; only current ones are real transaction hashes, so do not feed a historical value to `eth_getTransactionByHash`.

**Exception — orderbook orders and transfers.** A resting order is identified by a computed `order_id = keccak256(abi.encode(signer, nonce, sequence))`, **not** its `submitOrder` tx hash, because one transaction can carry several intents. A `transfer` is keyed the same way, as a `transfer_id`, and that is what its outcome is reported under on `pod_transfers`. The orderbook precompile's `cancel(orderbookId, canceledOrder, …)`, `update(orderbookId, updatedOrder, …)`, and `getOrders(orderbookId, orderIds)` all take this `order_id`; `GET /v1/clob/orders/{account}` returns it as `order_id` (and the originating tx hash separately as `tx_hash`). See the [Orderbook precompile](applications-precompiles/orderbook.md) for details.
{% endhint %}

Pod supports standard Ethereum RPC methods under the `eth_` namespace, with a few differences due to Pod's blockless architecture. Pod also introduces additional namespaces for protocol-specific and orderbook functionality:

* [**JSON-RPC**](json-rpc/README.md) - Standard `eth_` methods and Pod-specific `pod_` extensions. The `ob_` orderbook data methods are deprecated.
* [**REST API**](rest/README.md) - Markets, orderbook data, account history and the explorer.
* [**Precompiles**](applications-precompiles/README.md) - Enshrined applications and internal protocol operations exposed as precompile contracts, callable via `eth_call` and `eth_sendRawTransaction`.
