'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { bundle } = require('./bundle-helper.cjs')

async function fixture() {
  const storage = new Map(), timestamps = []
  let scope = 'first', failLookup = false, tip = undefined
  const api = await bundle('src/services/privacyBirthService.ts', {
    'services/walletScopeService': { getWalletStorageScope: () => scope },
    'services/storageService': { storageService: {
      get: (key, fallback) => storage.get(key) ?? fallback,
      set: (key, value) => storage.set(key, value),
      remove: key => storage.delete(key),
    } },
    'services/coinApiService': { coinApiService: {
      getNetwork: async () => ({ blocks: tip }),
      getZanoHeightAtTimestamp: async timestamp => {
        timestamps.push(timestamp)
        if (failLookup) throw Error('RPC unavailable')
        return 3_600_000
      },
    } },
  })
  return { ...api, storage, timestamps, setScope: value => { scope = value }, failLookup: value => { failLookup = value }, setTip: value => { tip = value } }
}

test('Zano resolves an existing creation date once and keeps it across wallet restore', async () => {
  const { privacyBirthService: service, storage, timestamps, setScope } = await fixture()
  storage.set('wallet-origin:first', { mode: 'restored', capturedAt: '2026-03-11T00:00:00Z', walletCreatedAt: '2026-03-10' })
  service.markRestoredWallet()
  const [first, second] = await Promise.all([service.getZanoRestoreAnchor(), service.getZanoRestoreAnchor()])
  assert.equal(first.height, 3_599_970)
  assert.equal(second.height, first.height)
  assert.deepEqual(timestamps, [Date.parse('2026-03-09') / 1000])
  service.markRestoredWallet()
  assert.equal((await service.getZanoRestoreAnchor()).height, first.height)
  setScope('other')
  service.markRestoredWallet()
  assert.equal((await service.getZanoRestoreAnchor()).timestamp, undefined)
  assert.equal(await service.restoreStartHeight('zano'), 3_695_000)
})

test('Zano keeps the known date across an RPC failure and retains actual creation height', async () => {
  const { privacyBirthService: service, storage, timestamps, failLookup, setTip } = await fixture()
  storage.set('wallet-origin:first', { mode: 'restored', capturedAt: '2026-03-11T00:00:00Z', walletCreatedAt: '2026-03-10' })
  service.markRestoredWallet()
  failLookup(true)
  const pending = await service.getZanoRestoreAnchor()
  assert.equal(pending.height, undefined)
  assert.equal(pending.timestamp, Date.parse('2026-03-09') / 1000)
  failLookup(false)
  assert.equal((await service.getZanoRestoreAnchor()).height, 3_599_970)
  assert.equal(timestamps.length, 2)
  setTip(3_900_000)
  service.markCreatedWallet()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await service.getZanoRestoreAnchor()).height, 3_899_970)
})

test('manual start works before the old cutoff and invalid calendar days are rejected', async () => {
  const { privacyBirthService: service, isValidWalletCreationDate: valid } = await fixture()
  assert.equal(valid('2026-02-31'), false)
  assert.equal(valid('9999-12-31'), false)
  assert.equal(service.setManualRestoreStartHeight('zano', 2_500_000), 2_500_000)
  assert.equal((await service.getZanoRestoreAnchor()).height, 2_500_000)
  assert.equal(service.setManualRestoreStartHeight('epic', 2_500_000), 3_540_000)
})
