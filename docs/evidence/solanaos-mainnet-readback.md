# SolanaOS and Clawd: finalized Solana mainnet readback

On December 11, 2026, a read-only check queried finalized mainnet Program and ProgramData accounts through Solana RPC and cross-checked the payloads via a second provider. The cluster genesis hash was `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`. The check verified loader ownership, account variants and the pointer from Program to ProgramData, then hashed the complete ELF payload from ProgramData offset 45 with SHA-256. No trailing zeros were trimmed.

| Program | ProgramData | Deployment slot | Finalized observation slot | Bytes |
| --- | --- | ---: | ---: | ---: |
| [SolanaOS Airdrop](https://solscan.io/account/9eqE3S4T8wDNAj2KsoPEJwWTj5ed52h4Wk3jH89VkxgA) | `8oHk2B9nK6xR6XqsAiQQTjhByUAjCBxfGLdsd5sac7pi` | 479459793 | 480056105 | 4208 |
| [SolanaOS p-token](https://solscan.io/account/FBjyjgUgEcmbNQBordCSpNfXVx3TmmeLZT2R7PZwttY4) | `BNn5xhNJe5owzfJVaWaFCo7khdRLtdCn4tbPyWwTKuyq` | 479460912 | 480056104 | 7224 |
| [SolanaOS Bonding Curve v2](https://solscan.io/account/Ce7VhHqg6URfPTLqQHafQuZ2GVjE7mbys2Tq2H8kHvxn) | `E5JF699vecyZBbxSrfCvqmiHS4XgXN7JTTUnq5bt2asi` | 479523924 | 480056003 | 33104 |
| [Clawd PQ Key Registry](https://solscan.io/account/E47J9WGgbnTUE4fi5s9kfeq3cpgCGXV273itGNEA6weW) | `6t1r877ecxBE1aTwUoprFFiRDMNiqdkztDESeYigpiZT` | 479201716 | 480056104 | 77896 |

## Raw SHA-256

- **SolanaOS Airdrop:** `f9582972e31c12d327a5b594e82a478bceb5adc8f88d0aadf7f1256da19d409d`
- **SolanaOS p-token:** `36a21be7e2be37e7aa536006202aa3d0e31042d6672a2ad61348a0e5a35f4b0b`
- **SolanaOS Bonding Curve v2:** `1e0640d74eae4e1764b1c799442d428429e83fcc3e4d5a711c52481e7a689898`
- **Clawd PQ Key Registry:** `b8630c65d17731e4bb15538622cb9f4341b1db394600738be261fdc92c58518c`

## Scope

The Airdrop, custom p-token and installed Curve v2 were built from Lean. The PQ Key Registry was built from Rust and has a separate Lean model. Its [public CI receipt](https://github.com/Solizardking/clawd-chain-sdk/blob/319444d98c3f74130dfec596521c3d33af1e0196/docs/evidence/pq-registry-mainnet-reproduction.md) also reports exact build reproduction; it does not report a correspondence proof or signature verification on-chain.

The historical Curve artifact was 12,232 bytes. The installed v2 observed here was 33,104 bytes, and the later 33,520-byte graduation candidate is different. These entries are observations about installed bytes. They are not Lean Directory rebuilds, proof badges, security audits or release approvals. Upgrades can invalidate the snapshots.

No private source, keys, or program binaries are included in this listing.
