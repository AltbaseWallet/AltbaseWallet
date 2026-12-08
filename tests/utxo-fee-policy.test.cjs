'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { bundle } = require('./bundle-helper.cjs')

test('a low node relay estimate cannot reduce the Peercoin consensus fee', async () => {
  let nodeRate = 0.00002
  const { coinTxService } = await bundle('src/services/coinTxService.ts', {
    'utils/addressVariants': {
      addressVariantsFromLegacyAddress: async () => [],
      legacyAddressForNativeScript: async (address) => address,
    },
    'utils/utxoTransactionProof': {
      assertProvenUtxo: () => {},
      verifiedTransactionOutputs: () => [],
    },
    'services/coinApiService': {
      coinApiService: {
        getFeeRate: async () => ({ feerate: nodeRate, relayFee: nodeRate / 2 }),
      },
    },
    'services/nativeCoreService': {
      nativeCoreService: {
        estimateFee: async ({ feeRatePerKb, satsPerCoin, nIn, nOut }) =>
          Math.ceil(Math.round(feeRatePerKb * satsPerCoin) * (10 + 148 * nIn + 34 * nOut) / 1000),
      },
    },
  })

  const estimate = (coinId, scale) => coinTxService.estimateFee(coinId, {}, scale, 1, 2, { force: true })
  assert.equal((await estimate('peercoin', 1_000_000)).coin, '0.00226')
  assert.equal((await coinTxService.estimateMinimumRelayFee('peercoin', 1_000_000)).coin, '0.00226')
  assert.equal((await estimate('bitcoin', 100_000_000)).coin, '0.00000452')

  nodeRate = 0.02
  assert.equal((await estimate('peercoin', 1_000_000)).coin, '0.00452')
})
