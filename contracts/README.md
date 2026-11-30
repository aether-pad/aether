# Contracts (placeholder)

> **Nothing here runs yet.** These files are a starting point for agent vaults
> on EVM chains. There is no implementation, nothing is deployed on any chain,
> and nothing has been audited. Do not send money to any address that claims
> to be an Aether vault contract: there are none.

**These are not the launch contracts.** The Aether contracts that coins are
launched on (sixteen launch types, a 50% / 30% / 20% split of every trade fee
between the coin's launch type, the platform and the Aether hot wallet) are a
separate set. They are being deployed on Elysium first, and their source and
addresses are published separately, not in this folder. This folder is about
something else: a vault that would hold an agent's money on an EVM chain.

Today the Mac agent trades on paper on BNB Chain and Solana, with live trading
on Solana only (never run). On Solana the vault is a set of wallets made from
your recovery phrase, and the fence around them is enforced by the agent on
your Mac (`core/src/vault`). On EVM chains the agent has an address and can
only read its balance. For it to trade there with real money, the same fence
has to live on the chain itself, so it holds even if the Mac is compromised.
That is what these contracts are for.

Not to be confused with `shared/contract.ts`, which is the list of calls
between the agent and the desktop.

## Planned chains

| Chain | Chain id | Status | Addresses |
| --- | --- | --- | --- |
| Elysium | 99901 | Coming soon (first) | none |
| BNB Chain | 56 | Coming soon | none |
| HyperEVM | 999 | Coming soon | none |
| Base | 8453 | Coming soon | none |
| Other EVM chains | | Later | none |

[`deployments.json`](deployments.json) is where addresses will be listed once
a contract is live and its source is verified on the chain's explorer. Every
address in it is empty today.

## What is here

| File | What it is | State |
| --- | --- | --- |
| [`interfaces/IAetherVault.sol`](interfaces/IAetherVault.sol) | One vault per person. Holds the money. The owner is the only way out; the agent has its own key with a daily limit and an end date. | Interface only |
| [`interfaces/IAetherGuard.sol`](interfaces/IAetherGuard.sol) | The list of routers and launchpads, and the functions on them, that a vault's agent key may call. | Interface only |

## The rules the contracts have to keep

These come from the Solana vault and from [the security model](../docs/SECURITY.md).

- **The owner is the only way out.** Withdrawals need the owner's key. The
  agent key cannot withdraw, and cannot send tokens or approvals to an address
  that is not on the guard's list.
- **The agent key is small.** It can call allowed targets, inside a daily
  limit, until a date the owner set. It cannot change the owner, the guard,
  the limit or its own end date.
- **Either key can stop it.** The owner or the agent can pause the vault. Only
  the owner can start it again.
- **No upgrades behind your back.** A vault's code does not change after it is
  deployed. A new version means a new vault that you move to yourself.
- **Dry runs first.** As on Solana, the agent simulates every call before
  sending it, and real money stays off until you arm it at the Mac.

## Before any of this is real

1. Write the implementations and their tests.
2. Run them on test networks with the agent.
3. An outside audit, published here.
4. Deploy, verify the source on each explorer, and list the addresses in
   `deployments.json`.

Until step 4 is done for a chain, that chain is not supported.
