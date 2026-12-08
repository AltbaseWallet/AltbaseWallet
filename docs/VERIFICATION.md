# Altbase FullNode verification — 2026-09-24

Historical evidence for **0.1.0**. Current Altbase Wallet **0.1.10** binaries, fixes and checksums are documented in the [October 4 audit](AUDIT-2026-10-04.md).

Version: **0.1.0**, separate project based on Altbase Wallet 0.1.9. Linux GUI run: **2026-09-24 09:42:07 UTC** (11:42:07 Europe/Zurich); packaged Linux run: **09:41:20 UTC**. Windows follow-up: **09:54:47 UTC**, full packaged Windows application running under Wine. See [the Windows report](WINDOWS-CHECKS-2026-09-24.md).

## Verified results

| Check | Result | Evidence |
| --- | --- | --- |
| TypeScript and production frontend build | Passed; only the retained legacy bundle size warning remains | [Build log](verification/build.log) |
| Automated tests | **31 passed, 0 failed, 0 skipped**, including Windows executable validation | [Latest test log](verification/windows/tests.log) |
| Runtime catalog | All 33 compatibility manifests and icons load; an empty catalog also works | [GUI result](verification/gui-result.json) |
| New coin without wallet rebuild | Drop a bare native `.so`, refresh, see the coin and its embedded icon | [Module screenshot](verification/installed-native-module.png) |
| Wallet use through generic plugin API | Isolated profile restored, receive address displayed, balance **4.25 TEST**, fee **0.0005 TEST**, MAX **4.2495 TEST** | [Portfolio](verification/portfolio.png), [MAX preview](verification/max-preview.png) |
| Unavailable balance | Prior **4.25 TEST** retained with an unverified indicator; MAX/send preparation disabled | [Failure-state screenshot](verification/unavailable-preserves-balance.png) |
| Packaged application | Actual packaged `electron/main.cjs`, preload, IPC, vault health, 33 compatibility icons, newly installed fixture and native host all work | [Packaged result](verification/packaged-result.json) |
| Failure isolation | Bad ABI/library, duplicate ID, worker crash, request timeout and queued failure are contained | [Test log](verification/tests.log) |
| Update/data lifecycle | Module replacement preserves scan data; removal/reinstallation preserves preferences and cached balance; wallet lock rejects late readiness results | [Test log](verification/tests.log) |
| Send replay | Simulated uncertain send executes the fixture's write exactly once; no automatic retry | [Test log](verification/tests.log) |
| Input validation | Network/coin identity, explicit synchronization state, atomic amount validity, path traversal and symlink escape covered | [Test log](verification/tests.log) |
| Profile encryption | Round trip, wrong password, modified ciphertext/tag/nonce/salt and fresh randomness covered | [Test log](verification/tests.log) |
| Full Windows application | Packaged EXE runs under Wine; 33 compatibility coins plus a dropped DLL, native bridge, vault, balance/fee/MAX and module upgrade verified | [Windows result](verification/windows/app-result.json) |
| Windows dependencies | 79 PE32+ x64 binaries validated; 70 released resources match source hashes; native secp addon loads | [Package checks](verification/windows/package-check.json) |
| Platform packaging guard | Rejects truncated, DOS-only, x86, ARM and wrong-format executables; excludes the Linux secp addon from Windows | [Latest test log](verification/windows/tests.log) |

The GUI test hashes the built JS/CSS, index, Electron main and native host before and after installing the new module. Both hashes are:

```text
af8a2aa7e8ff5933e60ac610b5044a1f77cf17cde8ce1b0a8a9d5f077a30cf71
```

The GUI made **zero send calls**, never pressed a transfer confirmation and blocked real HTTP/HTTPS requests. Native/JavaScript send unit tests use fixtures with invented addresses and no transaction cryptography or network. The GUI recovery phrase was freshly generated in memory for an isolated test profile and is absent from logs, screenshots and reports. Existing user wallets were not opened.

## Delivered files

- Linux x64 application: `artifacts/linux-unpacked/altbase-fullnode` and the complete sibling directory contents.
- Windows x64 application: `artifacts/Altbase-FullNode-Windows-x64-v0.1.0.zip`; unpack and run `Altbase FullNode.exe` with its full directory contents.
- Native host and fixture binaries: `artifacts/plugin-sdk/linux-x64/` and `artifacts/plugin-sdk/win32-x64/`.
- SDK header: `plugin-sdk/altbase_plugin.h`.
- Native/JavaScript example sources: `examples/`.
- Human-readable ABI and installation instructions: [PLUGIN-API.md](PLUGIN-API.md), [README.md](../README.md).
- Artifact checksums: `artifacts/SHA256SUMS`. Verify with `cd artifacts && sha256sum -c SHA256SUMS`.

Selected SHA-256 values:

| File | SHA-256 |
| --- | --- |
| Linux application executable | `86c4ad14174d04fdc9e52537ac386c807ffd2757452190cb8a1fdbb39b02d01e` |
| Linux `resources/app.asar` | `1533638499ee0193a5b1de343275b538815c0b9e9b3443ffd0731cfdc062584b` |
| Linux plugin host | `3268bf3ecb436979a6fd392de4ee2866279ae123251a6ebebad0fcf822c98f28` |
| Windows plugin host | `0294990706865cf79d3417dcbee7af2cfc04478a0b7e23b8ad2b4643d3e106fb` |

Build scripts execute compilation sequentially and pin Linux compiler/build descendants to CPU 0 (`taskset -c 0`, single-worker build settings). GUI test execution is separate from compilation. The Linux application was packaged with publishing disabled.

## Scope and remaining limits

1. **New ABI modules are dynamic; existing coin internals remain a compatibility layer.** The 33 old coins have external descriptors but retain their legacy wallet engines/SDKs. They have not all been rewritten as ABI v1 libraries. Adding a new ABI v1 coin requires no wallet source changes. The test module was genuinely unknown to the compiled coin catalog.
2. **No live coin transaction or full 33-chain balance audit was performed in this task.** Existing Linux compatibility binaries are from the local 0.1.9 release. Node uptime, chain synchronization and existing signers are outside the evidence above.
3. **Native Windows execution remains pending; the full Windows EXE passed under Wine.** The user's Windows machine is powered off (confirmed during this follow-up). SSH at `46.21.250.69:2222` resets before key exchange; `/media/sf_re/Altbase Crypt` is unavailable. This is the external blocker for a native Windows desktop check, not a build dependency blocker. Windows module updates were tested after closing the module workers; replacing an actively loaded DLL is not promised. Full macOS build/execution remains unverified.
4. **New coins supply their own node/backend implementation.** No new server endpoint or blockchain daemon was deployed. The module interface exposes chain operations; it does not create upstream infrastructure. Fiat quotes continue to use the existing pricing service and are not automatically registered for a newly installed coin. The fixture has no market price.
5. **This is a separate profile format.** Legacy encrypted profile files are not directly interchangeable. The application does not migrate the production wallet's profiles or update itself from the production wallet release feed. Native and JavaScript plugins are trusted code, with crash isolation rather than OS access restrictions.
6. **Linux desktop verification used Xvfb and `--no-sandbox`.** The workstation's unpacked Electron sandbox helper is not configured. No system sandbox permissions were modified. Normal sandboxed desktop installation remains a packaging/environment step.

The new vault uses BIP39 through the pinned `@scure/bip39` library, scrypt (N=32768, r=8, p=1), and AES-256-GCM with random salt/nonce and authenticated profile-format context. It authenticates before releasing plaintext. Implementation references: [Node scrypt](https://nodejs.org/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback), [Node cipher API](https://nodejs.org/api/crypto.html#cryptocreatecipherivalgorithm-key-iv-options), [scure-bip39](https://github.com/paulmillr/scure-bip39). Tests verify this implementation's behavior; they are not an independent cryptographic audit.

## Preservation boundaries

The original `/home/user/Documents/Altbase` and `/home/user/Documents/Altbase_GitHub` projects were left unchanged by this task. Existing wallet profiles and scans were not copied, modified or deleted. Protected wallet source and its copies were not opened or included; no `.env` credentials were copied. [Filename inventory](verification/source-boundaries.json) reports zero protected source/credential files in the new project's non-dependency tree. No GitHub publication or server modification was performed.
