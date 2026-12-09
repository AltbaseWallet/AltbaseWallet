# Altbase Wallet 0.1.17 source export

This export contains the public wallet source and the source of its separate coin and feature modules. Altbase Coin (ALTB) is integrated into the wallet as a core part of the Altbase ecosystem.

Generated application packages, credentials, wallet profiles and locally maintained private source are outside this export. The pinned development dependency packages in `vendor` are retained for reproducible builds.

The main repository uses Git submodules for coin packages, Mining, the native host and SDK. The workspace export contains those source directories for review. See `CHANGELOG.md` for release changes and `README.md` for build requirements.
