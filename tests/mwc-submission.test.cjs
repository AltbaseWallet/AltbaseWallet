'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { base58check } = require('@scure/base')
const { generateMnemonic } = require('@scure/bip39')
const { wordlist } = require('@scure/bip39/wordlists/english')
const { secp256k1 } = require('@noble/curves/secp256k1')
const { sha256 } = require('@noble/hashes/sha256')
const { createRuntime } = require('../modules/mwc/runtime/index.cjs')
const { bundle } = require('./bundle-helper.cjs')

const txid = '09' + 'ab'.repeat(32)
const owner = base58check(sha256).encode(Buffer.concat([
  Buffer.from([1, 69]), secp256k1.getPublicKey(Buffer.alloc(32, 1), true),
]))

async function fixture(t, post = async () => {}, recovery) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'altbase-mwc-fixture-'))
  const calls = []
  let startups = 0
  const createOwnerRpc = () => ({
    initialize: async () => {},
    close() {},
    async call(method, params) {
      calls.push(method)
      if (method === 'create_wallet') return {}
      if (method === 'scan') {
        assert.equal(params.delete_unconfirmed, false)
        await recovery?.scan?.()
        return {}
      }
      if (method === 'open_wallet') return 'fixture-token'
      if (method === 'get_mqs_address') return { public_key: owner }
      if (method === 'get_updater_messages') return []
      if (method === 'retrieve_summary_info') {
        await recovery?.summary?.()
        return [true, { last_confirmed_height: 50, total: '1000000000', amount_currently_spendable: '1000000000',
          amount_immature: '0', amount_awaiting_confirmation: '0' }]
      }
      if (method === 'init_send_tx' && params.args.estimate_only) return { fee: '1000' }
      if (method === 'init_send_tx') {
        assert.equal(params.args.send_args.post_tx, false)
        assert.equal(params.args.send_args.finalize, true)
        return { fee: '1000', amount: params.args.amount, tx: { body: { kernels: [{ excess: txid }] } } }
      }
      if (method === 'post_tx') return post()
      throw Error('Unexpected MWC RPC fixture call')
    },
  })
  const runtime = createRuntime({ baseDir: directory, binary: '/never-executed', nodeUrl: 'https://offline.invalid',
    getNetwork: async () => ({ blocks: 50 }), createOwnerRpc, onDiagnostic: recovery?.diagnostic,
    spawn() {
      const child = new EventEmitter()
      const startup = ++startups
      child.exitCode = null
      child.stdin = new EventEmitter()
      child.stdin.end = () => {
        if (startup === 2 && recovery?.failMqsStartup) child.exitCode = 1
      }
      child.kill = () => { child.exitCode = 0; child.emit('exit', 0) }
      return child
    },
  })
  t.after(async () => { await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }) })
  await runtime.derive({ mnemonic: generateMnemonic(wordlist) })
  if (recovery) return { runtime, calls }
  for (let attempt = 0; attempt < 100; attempt++) {
    const snapshot = await runtime.snapshot({ address: owner, network: { blocks: 50 }, includeHistory: false })
    if (!snapshot.syncing) return { runtime, calls, params: { fromAddress: owner, toAddress: owner, amountCoin: '0.5', maxFeeCoin: '0.000002' } }
    await delay(5)
  }
  throw Error('MWC fixture did not finish setup')
}

test('MWC retries a failed recovery read in the open wallet and waits for a verified balance', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let scanAttempts = 0
  let summaryAttempts = 0
  let failures = 0
  const { runtime, calls } = await fixture(t, undefined, {
    scan: () => { if (++scanAttempts === 1) throw Error('Fixture scan connection closed') },
    summary: () => { if (++summaryAttempts === 1) throw Error('Fixture summary connection closed') },
    diagnostic: ({ event }) => { if (event === 'scan-failed') failures++ },
  })
  const read = () => runtime.snapshot({ address: owner, network: { blocks: 50 }, includeHistory: false })
  const waitFor = async (condition) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await read()
      if (condition(current)) return current
      await delay(5)
    }
    throw Error('MWC recovery fixture did not reach the expected state')
  }
  const unavailable = await waitFor(() => failures === 1)
  assert.equal(unavailable.syncing, true)
  assert.equal(unavailable.balance, undefined)
  assert.equal((await read()).syncing, true)
  assert.equal(scanAttempts, 1)
  now += 60_001
  await waitFor(() => failures === 2)
  assert.equal(scanAttempts, 2)
  assert.equal((await read()).balance, undefined)
  now += 60_001
  const verified = await waitFor(current => !current.syncing)
  assert.equal(verified.balance.balance, '1000000000')
  assert.equal(scanAttempts, 2)
  assert.equal(calls.filter(method => method === 'post_tx').length, 0)
})

test('MWC recovers the balance when the MQS listener fails to start', async t => {
  const diagnostics = []
  const { runtime, calls } = await fixture(t, undefined, {
    failMqsStartup: true,
    diagnostic: ({event}) => diagnostics.push(event),
  })
  let snapshot
  for (let attempt = 0; attempt < 100; attempt++) {
    snapshot = await runtime.snapshot({address:owner,network:{blocks:50},includeHistory:false})
    if (!snapshot.syncing) break
    await delay(5)
  }
  assert.equal(snapshot.syncing,false)
  assert.equal(snapshot.balance.balance,'1000000000')
  assert.ok(diagnostics.includes('mqs-start-failed'))
  assert.equal(calls.filter(method => method === 'scan').length,1)
  assert.equal(calls.filter(method => method === 'post_tx').length,0)
})

test('MWC finalizes without posting, then posts its prepared transaction at most once', async t => {
  const { runtime, calls, params } = await fixture(t)
  const prepared = await runtime.prepare(params)
  assert.equal(prepared.txid, txid)
  assert.equal(calls.filter(method => method === 'post_tx').length, 0)
  assert.deepEqual(await runtime.broadcastPrepared(prepared), prepared)
  await assert.rejects(runtime.broadcastPrepared(prepared), error => error.txid === txid && error.uncertain === true)
  assert.equal(calls.filter(method => method === 'post_tx').length, 1)
})

test('MWC retains the kernel identifier after a lost response and never retries the submission', async t => {
  const { runtime, calls, params } = await fixture(t, async () => { throw Error('Fixture relay timeout') })
  const prepared = await runtime.prepare(params)
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(runtime.broadcastPrepared(prepared), error => error.txid === txid && error.uncertain === true)
  }
  assert.equal(calls.filter(method => method === 'post_tx').length, 1)
})

test('MWC renderer keeps its kernel before sending and preserves an uncertain relay response', async () => {
  const calls = []
  const { createLocalWalletEngine } = await bundle('src/wallet-engines/sdk/localWalletEngine.ts', {}, {
    window: { altbaseWallet: { coinSdk: async request => {
      calls.push(request.method)
      return request.method === 'prepare' ? { ok: true, result: { txid, amountCoin: '0.5', feeCoin: '0.000001' } }
        : { ok: false, error: 'Fixture response lost', txid, uncertain: true }
    } } },
  })
  const engine = createLocalWalletEngine('mwc-local')
  const input = { coin: { id: 'mwc' }, fromAddress: owner, toAddress: owner, amountCoin: '0.5' }
  await assert.rejects(engine.send({ ...input, onPrepared: async () => { throw Error('Unavailable checkpoint') } }), /checkpoint/)
  assert.deepEqual(calls, ['prepare'])
  calls.length = 0
  await assert.rejects(engine.send({ ...input, onPrepared: async value => {
    assert.equal(value.txid, txid)
    calls.push('checkpoint')
  } }), error => error.txid === txid && error.uncertain === true)
  assert.deepEqual(calls, ['prepare', 'checkpoint', 'broadcastPrepared'])
})

test('MWC history shows the transfer amount and fee independently', async () => {
  const { mapHistoryResponseToTransactions } = await bundle('src/services/coinApiService.ts', {
    'services/storageService': { storageService: { get: (_key, fallback) => fallback } },
    'utils/quaiDebugLog': { coinDebugLog() {}, coinDebugLogError() {}, quaiDebugLog() {}, quaiDebugLogError() {} },
  })
  const [send] = mapHistoryResponseToTransactions({
    deltas: [{ txid, satoshis: '-500001000', height: 50 }],
    transactions: [{ txid, vin: [{ address: owner, value: '0.500001' }], fee: '0.000001', confirmations: 1 }],
  }, 'mwc', owner, 1_000_000_000)
  assert.equal(send.amount, '0.5')
  assert.equal(send.fee, '0.000001')
  assert.equal(send.status, 'confirmed')
})
