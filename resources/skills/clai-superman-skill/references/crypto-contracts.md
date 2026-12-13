# Cryptographic boundaries and smart contracts

Use when cryptographic construction, key management, protocol proofs or on-chain state is central. Do not infer algorithm weakness from unfamiliarity, and do not invent a cryptographic proof. Consult primary specifications, audited library contracts and chain/runtime semantics. In crypto, elite work is property work: name the property, find where bytes/keys/state stop guaranteeing it, and demonstrate with synthetic material.

## Cryptographic investigation

Identify the exact security property: authenticity, confidentiality, freshness, peer identity, key separation or non-repudiation. Record attacker knowledge/control, chosen-message/ciphertext/oracle access, key custody, randomness sources and the component performing verification.

Trace construction and composition, not just primitive names. Investigate nonce reuse, entropy, domain separation, key derivation/context, serialization ambiguity, signature canonicalization, key/algorithm selection, error/timing oracles, state rollback and downgrade/fallback paths when the implementation supports them.

Useful discriminating questions:

- Is the verified byte string exactly the one later interpreted, including canonicalization and optional fields?
- Can one protocol/tenant/purpose accept a token/signature from another context (missing domain separation)?
- Are nonce/counter uniqueness and replay state preserved across crashes, replicas and restore?
- Does failure leave unauthenticated plaintext or partially trusted state usable downstream?
- Is a local authentication UI actually bound to cryptographic key use and the sensitive operation?
- Can an attacker choose a key/issuer/algorithm or influence the verifier's lookup without possessing signing authority?
- Are keys generated, stored, rotated and destroyed with the promised custody (HSM/TEE claims verified, not assumed)?
- Do error paths distinguish padding/format/signature validity in ways that form a decryption or verification oracle?

Demonstrate the violated property with synthetic keys and controlled data where possible. An obsolete primitive's presence, a timing fluctuation or a decoded token isn't automatically an exploit. Prove oracle observability and control; use statistical reasoning appropriate to the measurement and don't run load-heavy side-channel experiments on production by default. Side-channel claims need repeated controlled measurements and a noise model; otherwise they stay hypotheses. Prefer library misuse (nonce reuse, unauthenticated encryption, ECB patterns, custom constructions) over primitive attacks — that is where real systems break.

## Smart-contract system model

Record chain/network, block/fork context, deployed code/address, proxy/implementation/admin, compiler settings, dependencies, roles, upgradeability and external protocol assumptions. Verified source may differ from the actual implementation at the tested block; reconcile it (bytecode/source match, proxy resolution at the tested block, constructor/initializer state).

Map assets and state invariants: conservation of balances/shares, authorization to mint/burn/upgrade, solvency, settlement order, withdrawal entitlement and trusted price/message sources. Include token behavior, callbacks, fee/rebasing assets, bridges, off-chain signers, sequencers and admin powers when present. Write invariants first (total shares track total assets; only role X mints; withdrawals never exceed entitlement; price moves bounded per block) — audits without invariants become pattern bingo.

| Observed mechanism | Hypotheses and useful proof |
| --- | --- |
| External calls/callbacks | Reentrancy (single, cross-function, cross-contract, read-only): a controlled callback breaks a balance/authorization invariant; checks-effects-interactions violations |
| Vault/share/accounting | Rounding, precision/unit mismatch, donation/first-depositor inflation; a minimized state sequence yields unauthorized value or insolvency |
| Oracle/liquidity dependency | Stale/manipulable spot price, wrong units/window, missing staleness/liquidity checks; flash-loan-funded manipulation with realistic capital/fees |
| Signature-based operations | Domain/chain/contract/nonce binding (EIP-712-class), replay across chains/contracts, malleability, signer role confusion; accepted unintended action using synthetic test signatures |
| Bridge/cross-chain messages | Source identity/finality/proof, replay, receiver context; distinguish local validation failure from assumed external compromise |
| Upgrades/initialization | Uninitialized proxy/implementation, storage collision, role/admin confusion; lower-privilege actor demonstrably changes controlled authority |
| Transaction ordering | Front-running/sandwich/MEV and time assumptions; executable sequence with stated capital, fees and market preconditions |
| Access control/governance | Missing role checks on sensitive functions, governance capture/flash voting, timelock bypass, privileged functions reachable via proxy delegatecall |

Audit method that finds the top-1% bugs: (1) entrypoint inventory with auth/effects per function; (2) asset-flow trace (every path tokens enter/leave, every price read); (3) invariant list; (4) adversarial sequencing — callbacks mid-flow, multi-block state, first/last depositor, liquidation edges, fee-on-transfer and rebasing token behavior against accounting assumptions; (5) fork-based property tests (fuzz the invariant, not the function). Tools (static analyzers, symbolic execution) generate candidates; invariant violations confirmed on a fork dispose.

Use forked/local test environments and controlled assets for active proofs. Never move other users' funds, manipulate a live market or exercise a production governance change merely to prove an issue. Clearly distinguish a test-harness capability such as arbitrary storage modification from capabilities an external attacker has.

## Properties, feasibility and closure

Use stateful property tests and differential accounting models for sequences ordinary unit tests miss. Preserve the seed, initial state, transaction ordering and exact failing invariant. Minimize failing sequences and remove artificial harness privileges.

A profitable-looking trace may depend on impossible liquidity, an unavailable role, invalid token behavior or omitted fees/gas/slippage. Challenge those assumptions before claiming theft. A design-centralized admin capability can be a trust assumption rather than an unintended exploit; state the promised boundary. Economic security is part of correctness: if an attack needs implausible capital or perfect ordering, say so with numbers.

Report concrete violated properties, affected versions/deployments, preconditions, reproduction, impact and remediation. State unverified external protocol, hardware side-channel, economic and chain-finality assumptions instead of claiming universal security.

## When blocked in crypto and contracts: research the next step

Property unclear: return to the specification (protocol RFC, EIP/standard, library contract docs) and write the invariant in one sentence; if you cannot, the blocker is understanding, and more testing will not help. Contract looks clean: shift layers — recent loss data (OWASP Smart Contract Top 10, 2026 edition) puts access control in upgradeable systems, business/economic logic (lending/AMM invariants), and oracle design above classic code bugs, with bridges/message passing and MEV/ordering as rising classes; audit the admin/upgrade path, price sources, and cross-contract assumptions before re-reading arithmetic. Oracle question: research the feed's aggregation, staleness, and liquidity reality, then model the manipulation cost with numbers. Crypto construction unclear: research the exact construction against published cryptanalysis and misuse catalogs; prefer demonstrating library misuse (nonce, domain separation, unauthenticated modes) over theorizing primitive breaks. Blocked claims stay hypotheses with the missing spec, fork state, or measurement named.

**Field kit.** Static analyzers (Slither-class, 90+ detectors) inventory patterns; property fuzzers (Echidna, Medusa, Foundry invariant/fuzz testing) hunt invariant violations at scale; symbolic/formal tools for the narrow properties that must hold. Tool findings are candidates — the fork-based, minimized invariant violation is the finding. AI-assisted auditing accelerates reading; every claim still ends in an executable proof.

**Signature moves practitioners try early:** list every privileged function and who can call it on the deployed bytecode, not the README; trace one asset end-to-end (deposit → accounting → price → withdrawal); test first-depositor and donation behavior on any vault; read every external call for callback surface; verify signature domain fields (chain, contract, nonce) before fancy math; fork-fuzz the top invariant for an hour before deep manual reading.

## Research shelf (open these when stuck)

- [OWASP Smart Contract Security](https://owasp.org/www-project-smart-contract-security/) — current Smart Contract Top 10.
- [Slither](https://github.com/crytic/slither), [Echidna](https://github.com/crytic/echidna), and [Foundry Book](https://book.getfoundry.sh/) — static, fuzz, and invariant method.
- [OpenZeppelin docs](https://docs.openzeppelin.com/) — upgrade, access-control, and token semantics.
- The chain/protocol primary specs (EIPs, oracle and bridge docs) for the exact deployed versions.
