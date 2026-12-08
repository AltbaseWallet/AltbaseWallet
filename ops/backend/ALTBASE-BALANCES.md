# Altbase Coin balances

The wallet gateway reads `altbase_getBalance` for available ALTB and `altbase_getLockedBalance` for locked ALTB. It adds those atomic amounts for the wallet total. Both methods must be served by the verified Cyprus-1 mainnet node.

Start the gateway's node with `--node.index-address-utxos` so it builds the address lock index while processing blocks. A node started without this index can return zero locked ALTB even when the explorer shows confirmed rewards waiting to mature.

For a node that already processed blocks without the index, sync a separate data directory from genesis with the flag enabled. Compare chain ID, genesis and canonical head hashes across Prime, Region and Zone at a common height. Compare a funded address's available ALTB and outstanding locked rewards with the canonical chain before switching the gateway or promoting the rebuilt databases. Keep the existing databases available for rollback during the switch.

Check the locked and available fields independently after the switch. A standard mining reward becomes available 500 zone blocks after its credit block. Lock maturity moves funds between those two fields.
