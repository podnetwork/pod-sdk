---
description: >-
  Ask Claude, ChatGPT and other AI apps about exotic's markets, companies and
  accounts. Read-only, no sign-in.
---

# exotic.xyz MCP server

**Last updated:** 14 December 2026

Use exotic in Claude and ChatGPT.

Ask Claude, ChatGPT or another AI app about exotic in plain words, and get answers from exotic's live data: what you can trade, how a market is doing, what the company behind it does, and how an account stands.

| | |
| --- | --- |
| **Works in** | Claude (web, desktop and mobile), ChatGPT, and any app that connects to MCP servers |
| **Server address** | `https://mcp.exotic.xyz/mcp` |
| **Sign-in** | None |
| **What it does** | Reads exotic's markets, prices, order books, company data and public account data |

## What you can ask

### Markets

* What can I trade on exotic?
* Which exotic markets moved most today?
* SK hynix is listed in Seoul. How can it trade on exotic while the Korean exchange is closed?

### Accounts

* Here is my address: `0x…`. How is my account doing, and how close am I to liquidation?
* What did this address trade last week, and what fees did it pay? `0x…`
* Which orders of this address are still waiting? `0x…`

### Research

* Show me SK hynix: price, funding, open interest and what the company does.
* Compare funding rates across the semiconductor markets.
* Chart SK hynix over the last month.

## Connect it

### In Claude

1. Open the exotic.xyz page in [Claude's connector directory](https://claude.com/connectors).
2. Select **Connect**. There is nothing to sign in to.
3. In a new chat, select **+**, then **Connectors**, and check that exotic.xyz is turned on.
4. Ask: _"What can I trade on exotic?"_ The answer should list exotic's markets and their total.

The steps are the same on the web, in the desktop app and on mobile. On a Team or Enterprise plan, an owner of the organisation may need to allow the connector first.

### In ChatGPT

1. Open the exotic.xyz page in [ChatGPT's plugin directory](https://chatgpt.com/plugins).
2. Select **Connect**.
3. In a new chat, select **+**, then choose exotic.xyz.
4. Ask: _"What can I trade on exotic?"_

### In other apps

Add a remote MCP server with this address, and no authentication:

```
https://mcp.exotic.xyz/mcp
```

In Claude Code, for example:

```sh
claude mcp add --transport http exotic https://mcp.exotic.xyz/mcp
```

## What it can and cannot do

* **It reads only.** It never signs, trades, moves money, or prepares or cancels an order. To trade, use exotic itself.
* **It gives no investment advice.** It returns data. It does not say what to buy, sell or hold, and the app's answer is not a recommendation.
* **A market is a perpetual future, not the share.** Its price comes from exotic's order book. While the stock's home exchange is closed, the reference price comes from that order book too, so the price can move when the exchange opens.
* **An account is looked up by its public address.** Account data on pod network is public, so anyone can look up any address, and so can the connector. It never asks for a private key, a seed phrase or a password. Never give these to any app.
* **Answers about how exotic works come from exotic's and pod's published pages.** The connector points the app to them: exotic's terms and privacy policy, and pod's pages on trading, funding, margin and liquidation.

## FAQ

<details>

<summary>Do I need an exotic account?</summary>

No. The connector reads public data and needs no sign-in.

</details>

<details>

<summary>Can it place a trade for me?</summary>

No. It cannot trade, move money or place orders. It can show a market's data so you can decide for yourself on exotic.

</details>

<details>

<summary>Does it tell me what to buy?</summary>

No. It returns data and gives no advice.

</details>

<details>

<summary>Who can see my positions?</summary>

Anyone who knows your address, because account data on pod network is public. The connector reads it only when someone gives the address.

</details>

<details>

<summary>Why does the price on exotic differ from the stock's price on its exchange?</summary>

A market on exotic is a perpetual future with its own order book. Its price follows the stock but is set by trading on exotic, and funding payments keep it close. While the home exchange is closed, exotic keeps trading.

</details>

<details>

<summary>How current is the data?</summary>

The connector reads pod network each time you ask. Each answer says the time of its data.

</details>

<details>

<summary>Does it cost anything?</summary>

exotic charges nothing for the connector. Your AI app's plan decides whether you can use connectors.

</details>

<details>

<summary>The app does not find a company I ask about.</summary>

Ask _"What can I trade on exotic?"_ to see every market. If the company is not in the list, exotic does not list it.

</details>

## Help

* Support: [hello@exotic.xyz](mailto:hello@exotic.xyz)
* exotic's [Terms of Service](https://exotic.xyz/terms.html) and [Privacy and Cookie Policy](https://exotic.xyz/privacy.html)
* How trading works on pod network: [Markets overview](https://docs.v2.pod.network/documentation/markets/markets-overview)
