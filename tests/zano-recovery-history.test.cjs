'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { bundle } = require('./bundle-helper.cjs')

const cached = {
  balance: '0.01',
  spendable: '0.01',
  lastScannedHeight: 3_900_000,
  transactions: [{ txid: 'fixture-receive', type: 'incoming', amount: '0.01', height: 3_880_000 }],
}
const native = {
  ok: true,
  code: 'zano-native-wallet',
  balance: '0',
  spendable: '0',
  lastScannedHeight: 3_940_000,
  transactions: [],
}

async function fixture(cache, response) {
  const { zanoPrivacyWalletService } = await bundle('src/services/privacy/zanoPrivacyWalletService.ts', {
    'services/nativeCoreService': { nativeCoreService: { privacyLightWallet: async () => response } },
    'services/privacyCacheService': { privacyCacheService: { load: async () => cache, saveFromSnapshot: async () => {} } },
    'services/privacyBirthService': { privacyBirthService: {
      getZanoRestoreAnchor: async () => undefined,
      restoreStartHeight: async () => 3_695_000,
    } },
    'utils/quaiDebugLog': { coinDebugLog() {}, coinDebugLogError() {} },
  })
  try {
    return await zanoPrivacyWalletService.getSnapshot('zano', 'offline fixture')
  } finally {
    zanoPrivacyWalletService.resetNativeReadiness('zano')
  }
}

test('Zano keeps a zero with missing cached history unverified at a newer tip', async () => {
  const response = await fixture(cached, native)
  assert.equal(response.code, 'zano-native-wallet-syncing')
  assert.equal(response.cacheHistoryRegression, true)
  assert.equal(response.balance, undefined)
  assert.equal(response.spendable, undefined)
  assert.equal(response.transactions[0].txid, 'fixture-receive')
})

test('Zano accepts an empty new wallet and a confirmed spend with its history', async () => {
  assert.equal((await fixture(null, native)).balance, '0')
  const spent = await fixture(cached, {
    ...native,
    transactions: [
      ...cached.transactions,
      { txid: 'fixture-spend', type: 'outgoing', amount: '0.01', height: 3_930_000 },
    ],
  })
  assert.equal(spent.code, 'zano-native-wallet')
  assert.equal(spent.balance, '0')
  assert.equal(spent.transactions.length, 2)
})
