# PublicNode account modules — FullNode 0.1.3
Later corrections, restored Altbase Wallet branding, module 0.1.1 icons and the new audit are documented in [AUDIT-ICONS-2026-09-26.md](AUDIT-ICONS-2026-09-26.md). The icon implementation described below is historical.

Implementation and verification on 2026-09-26. This supersedes the implementation status in `PUBLICNODE-CHECKS-2026-09-24.md`. Work is confined to AltbaseFullNode. The original Altbase project, real wallet profiles and protected wallet source were not read or changed. Nothing was published; no real transfer was signed, submitted, repeated or confirmed.

## Implemented behavior

- Separate EVM, SOL and TRX packages. The EVM package provides Ethereum, BNB Smart Chain, Polygon and Arbitrum One. Six descriptors coexist with the 33 existing compatibility modules.
- Chain-checked PublicNode RPC transport with normal TLS validation, a bounded deadline, explicit unavailable states and exact atomic integers. Native balance readiness is independent of incomplete token discovery.
- Native assets, ERC-20, SPL/Token-2022, TRC-20 and TRC-10 balance readers. Manual contract/mint import works with network-specific identity validation. Solana preserves known non-associated token accounts when owner indexing is denied.
- Each network is an ordinary row in the main coin list. A downward arrow expands its token rows directly beneath it; all six networks start collapsed. There are no separate large dashboard token panels. Each arrow acts independently, supports keyboard activation and preserves imported tokens across collapse/navigation. The expanded list contains the manual contract form. Local spam heuristics hide suspected spam by default, with explicit per-token visibility overrides, token receive/send navigation and seven interface languages. Names/symbols are sanitized. An icon never marks a token as trusted.
- Exact transfer previews and MAX without floating-point atomic fees. Fees are displayed in the network's native coin; Solana ATA rent is separate. EVM gas estimation includes a displayed 25% ceiling; Tron resource estimates conservatively ignore free/staked resources. Prepared transactions stay in the module worker, expire and are consumed once. Signatures are created only by the explicit final send operation. Unknown submissions retain the locally computed transaction ID and are never automatically retried. Receipt checks use read operations.
- Backend catalog installation/update support; see [MODULE-DELIVERY.md](MODULE-DELIVERY.md). The live production catalog remains unconfigured and unpublished.

## Token icons: only after explicit contract import

The owner's final requirement is **no preloaded token image catalog and no icon requests during startup, discovery or balance refresh**. The `importAsset` action first verifies the token through PublicNode, then requests one PNG using its network and canonical contract/mint address:

`https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/<network>/assets/<contract>/logo.png`

BNB Smart Chain maps to `smartchain`; the other folders are `ethereum`, `polygon`, `arbitrum`, `solana` and `tron`. TRC-10 identifiers use the numeric ID. Lookup never uses a ticker or name. The logo source receives only this public token identity, not the user's wallet address, balances or key material. It requires no registration, API key, Altbase image server or backend image storage.

Downloaded PNGs have a 256 KiB byte limit, 512×512 input limit and bounded decompression. They are CRC-checked, reduced to at most 128×128 and re-encoded from pixels; remote SVG/HTML, redirects, trailing content and malformed images are rejected. The sanitized image is cached on the user's computer in `<FullNode profile>/coin-plugin-data/<network>/token-icons/<identity-sha256>.png`. The renderer reads it through the local `altbase-coin://tokens/…` protocol. Re-adding the same contract uses the cache without another download.

A missing or unavailable catalog image gives a deterministic local identicon without affecting the verified balance. Automatically discovered contracts also retain an identicon until explicitly imported. Not every token is listed in the public logo repository; its absence cannot be solved by an ERC-20 balance RPC. There is no bundled token image library and no scheduled bulk image fetch.

Sources: [Trust Wallet repository layout](https://developer.trustwallet.com/developer/new-asset/repository_details.md), [public assets repository](https://github.com/trustwallet/assets), [PNG decoder](https://github.com/pngjs/pngjs).

Live image checks in Electron fetched logos for public USDC/USDT fixture contracts on all six networks and verified an offline cache hit. Evidence: `local-checks/account-modules/token-icons-live-2026-09-26.json`, completed 19:59:03 UTC. Test caches were temporary and are not included in the application or module archives.

The final Linux and Windows resource trees were checked independently: each of the six account packages contains only its manifest, executable JavaScript and native-network SVG. Bundled token images: **zero**. Evidence: `local-checks/account-modules/no-preloaded-token-icons-2026-09-26.json`, 20:18:34 UTC.

## Confirmed provider issues and fixes

1. Arbitrum historical/numerically pinned balance reads returned HTTP 403; the `finalized` balance tag also failed. Current-state `latest` reads succeeded. EVM balance and token reads now explicitly use current state; they do not claim finality. Receipt finality is checked separately.
2. Solana requests hit different validators: `getSlot(finalized)` reported slot 450770242 while `getBalance(finalized)` returned context slot 450770217. Setting one validator's current slot as another request's `minContextSlot` caused RPC -32016. Current reads validate an explicit context with a bounded 150-slot skew; larger lag or missing context fails instead of becoming zero.
3. The earlier custom HTTPS agent and honest User-Agent fixes remain. TLS verification was not disabled.

Read-only integrated checks use public burn/system addresses in temporary profiles. The first run's failures are retained in `integrated-publicnode-2026-09-26.json`; after the fixes all six native reads passed in `integrated-publicnode-fixed-2026-09-26.json` (19:36:59–19:37:34 UTC). Actual USDC metadata/balance, SPL mint data and TRC-10/TRC-20 reads were exercised. The final compiled module check in `integrated-publicnode-final-2026-09-26.json` also passed for all six networks, starting 20:00:49 UTC. Observed native-read heights: Ethereum 26063880, BSC 124201202, Polygon 94498483, Arbitrum 509180948, Solana finalized slot 450775951 and Tron 86593471. SPL ATA-only zero remains explicitly partial; it is not a verified complete owner inventory.

## Accepted PublicNode limits and additional explicit boundaries

- EVM RPC does not enumerate every token held by an address. The watcher samples transfers in the latest two blocks, using separate single-block requests. It can miss transfers between polls or while the app is closed; historical completeness is never asserted. Imported/known contracts are checked directly.
- PublicNode's anonymous Solana owner-index routes can return 403 or require a personal token. Known mint accounts and associated accounts remain readable. A partial inventory or an ATA-only result is labelled partial, including when its observed amount is zero.
- Tron RPC exposes native/TRC-10 account data but is not a complete TRC-20 address indexer. Import TRC-20 contracts manually.
- Tokens are refreshed in rotating batches of four, at most once per 30 seconds, with a local limit of 500 identities per address. Old amounts retain their observation time; errors/staleness are visible. This is a bounded wallet poller, not a full-chain indexer.
- PublicNode does not provide general token prices, logos or a complete spam classification feed. Fiat totals exclude tokens/unpriced assets, and an entirely unpriced nonzero portfolio is not displayed as USD zero. Local spam heuristics are not a guarantee against every malicious token.
- Sending advanced Token-2022 extensions (transfer fees/hooks/confidential/non-transferable layouts) is explicitly rejected. Balances remain visible. SPL sends currently require one unlocked token account that can cover the amount and support up to 100 known accounts per mint. Ordinary native/SPL/TRC/ERC-20 paths were checked offline; no mainnet transfer was attempted.
- TronWeb's native/TRC-10 builder accepts JavaScript integer amounts; values above `Number.MAX_SAFE_INTEGER` atomic units are rejected instead of rounded. TRC-20 uint256 transfer amounts remain exact strings.
- Complete address history is unavailable through this implementation. Local submitted transaction IDs and their read-only status checks are shown separately.
- Full macOS packaging is blocked by missing staged Darwin native host/compatibility runtimes. The three JavaScript module archives are portable; this does not establish a working macOS application.

## Verification evidence

- `tests-final-2026-09-26.log`: 108 offline tests pass, including prior elliptic/BitGo/CKB/JoyID/Nexa regression tests, exact amounts, signing on public vectors, SPL account isolation/rent/extensions, TRC-20 serialization, false/malformed reads, package verification and on-demand logo behavior.
- `account-gui-1790453715067/result.json`, completed 20:15:29 UTC: full rendered application with an isolated profile and compiled module factories. All six networks are ordinary coin rows, collapsed by default; only the selected row expands, keyboard activation works and imported tokens/icons survive collapse. The 580-pixel viewport has no horizontal overflow. Automatic fixture discovery, incomplete-data indicators, hidden spam/override, native/token MAX, native fee and unavailable-state preservation passed. The manually added public USDC contract fetched its actual PNG from GitHub and rendered it in the row. Icon requests: zero before import, one after two explicit imports and repeated expansion. Zero confirmation clicks, signatures, broadcasts or send calls. Screenshots include `coin-rows-collapsed.png`, `contract-import-downloads-icon.png` and `tokens-expanded-narrow-window.png` in that evidence directory.
- `build-final-2026-09-26.log`: Linux build, TypeScript and Vite passed, pinned to CPU 0 with single-worker build settings.
- Dependencies retain the audited local elliptic and CKB patches. The PNG dependency is pinned to 7.0.0. Latest installation audit reports nine low and no moderate/high/critical findings.

## Final local builds

Version **0.1.3** was built and packaged on Linux with CPU affinity fixed to core 0 and single-worker build settings. Both Linux and Windows ASARs contain the new coin-row disclosure bundle and package version 0.1.3. No application or module was uploaded.

- Linux packaged application: `local-checks/packaged-1790453776207/result.json`, passed 20:16:19 UTC. Actual packaged main process, 33 compatibility plus six account modules, isolated profile, vault health, native host, runtime fixture discovery and icons passed.
- Windows package: `local-checks/windows-package-check.json`, passed 20:16:17 UTC. All 79 PE32+ x64 binaries and 70 retained compatibility runtime resources validated; Windows secp prebuild present, Linux addon excluded, no protected source names in the ASAR or runtime tree.
- Windows application under Wine and Xvfb: `local-checks/windows-app-1790453777586/result.json`, passed 20:17:10 UTC. Full EXE, compatibility bridge, vault round trip, 39 modules, bare DLL discovery without rebuilding, invalid ABI isolation, module replacement with retained scan data, icons and read-only fixture balance/fee/MAX passed. Application hashes before and after DLL installation/update match. No transaction operations or renderer HTTP requests occurred.
- The first Wine attempt on the normal desktop timed out at the module page and logged D3D/ANGLE initialization failures: `local-checks/windows-app-1790453595871/failure.json` and `launch.log`. The successful rerun used an isolated Xvfb display. Test launches use `--no-sandbox` because of this host's Electron sandbox setup; production launch settings were not changed. Native Windows execution was not tested in this run.
- Targeted lint, TypeScript and production renderer build passed. Vite retains its existing large-chunk warning. `local-checks/account-modules/dependency-audit-2026-09-26.json` reports nine low and zero moderate/high/critical findings.

Local deliverables are `artifacts/Altbase-FullNode-Windows-x64-v0.1.3.zip`, `artifacts/Altbase-FullNode-Linux-x64-v0.1.3.tar.gz` and the three portable modules under `artifacts/account-modules-0.1.0/`. Preserve the complete extracted application directory. Exact byte sizes and SHA-256 hashes are recorded in `local-checks/account-modules/artifacts-2026-09-26.json` and `artifacts/FullNode-v0.1.3-SHA256SUMS.txt`.

Final archive integrity passed at 20:19:20 UTC: all Windows ZIP entry CRCs are valid, and the ASAR extracted from each archive hashes identically to the tested unpacked application. Evidence: `local-checks/account-modules/archive-integrity-2026-09-26.json`.

Full macOS binaries remain blocked by the missing staged Darwin host and compatibility resources. Production module delivery still needs an owner catalog URL/public key and hosted signed catalog as documented in `MODULE-DELIVERY.md`. These local checks do not claim native Windows/macOS execution, production catalog deployment or live transfers.
