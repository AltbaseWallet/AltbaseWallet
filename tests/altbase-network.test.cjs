'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { Worker } = require('node:worker_threads')
const { bundle } = require('./bundle-helper.cjs')
const network = require('../ops/backend/altbaseNetwork.json')
const miningRuntime = () => import('../modules/mining/dist/src/runtime-bundle.js')

const address = '0x0050af0000000000000000000000000000000000'
const hash = '0x' + '1a'.repeat(32)
const sha = value => createHash('sha256').update(value).digest()
const rpcResult = {
  altbase_chainId: '0x' + network.chainId.toString(16),
  altbase_getBlockByNumber: { hash: network.genesisHash },
  altbase_blockNumber: '0x8',
  net_peerCount: '0x1',
  altbase_getBalance: '0x3',
  altbase_getLockedBalance: '0x2',
}

function adapterFixture({ rpc = {}, rpcErrors = {}, indexedHeight = 8, missing = false, rows } = {}) {
  const module = { exports: {} }
  const source = fs.readFileSync(path.join(__dirname, '../ops/backend/altbaseRpc.cjs'), 'utf8')
  class RpcError extends Error {
    constructor(message, { status }) {
      super(message)
      this.status = status
    }
  }
  vm.runInNewContext(source, {
    module, AbortSignal, fetch,
    require(id) { return id === './altbaseNetwork.json' ? network : { RpcError } },
  })
  const calls = []
  const request = async (url, options) => {
    if (options.method === 'POST') {
      const { id, method } = JSON.parse(options.body)
      calls.push(method)
      if (Object.hasOwn(rpcErrors, method)) return Response.json({ jsonrpc: '2.0', id, error: rpcErrors[method] })
      return Response.json({ jsonrpc: '2.0', id, result: Object.hasOwn(rpc, method) ? rpc[method] : rpcResult[method] })
    }
    if (url.endsWith('/api/explorer/network')) return Response.json({ network: { chainId: rpcResult.altbase_chainId }, indexedHeight })
    if (url.endsWith('/api/explorer/blocks/0')) return Response.json({ hash: network.genesisHash })
    if (missing) return new Response(null, { status: 404 })
    return Response.json({ items: rows ?? [{
      hash, currency: 'ALTB', kind: 'reward', to: address.toUpperCase(), value: '0.000000000000000003',
      status: 'locked', confirmations: 1, blockHeight: 8, timestamp: '2026-12-07T17:00:00Z',
    }] })
  }
  return { adapter: module.exports.createAltbaseRpcAdapter({ request }), calls }
}

test('Altbase adapter pins chain identity, preserves atomic balances, and maps indexed rewards', async () => {
  const { adapter, calls } = adapterFixture()
  const result = await adapter.getBalance(address)
  assert.equal(result.balance, '5')
  assert.equal(result.balance_spendable, '3')
  assert.equal(result.immature, '2')
  const history = await adapter.getHistory(address)
  assert.equal(history.transactions[0].vin[0].coinbase, 'reward')
  assert.equal(history.transactions[0].vout[0].value, '0.000000000000000003')
  assert.equal(history.transactions[0].vout[0].scriptPubKey.addresses[0], address)
  assert.equal(history.deltas[0].satoshis, '3')
  assert.equal(history.deltas[0].height, 8)
  assert.equal(calls.filter(method => method === 'altbase_chainId').length, 1)
  await assert.rejects(adapter.getBalance('0x0080' + '00'.repeat(18)), /ALTB account address/)
})

test('Altbase history reports indexed transaction amounts and block positions exactly once', async () => {
  const second = '0x' + '1b'.repeat(32), third = '0x' + '1c'.repeat(32)
  const other = '0x0060af0000000000000000000000000000000000'
  const base = { currency: 'ALTB', value: '0.25', fee: '0.000015', timestamp: '2026-12-07T17:00:00Z', kind: 'transfer' }
  const outgoing = { ...base, hash, status: 'confirmed', blockHeight: 7, from: address, to: other }
  const { adapter } = adapterFixture({ rows: [outgoing, outgoing,
    { ...base, hash: second, from: other, to: address, status: 'pending', blockHeight: null },
    { ...base, hash: third, from: address, to: other, status: 'failed', blockHeight: 8 },
  ] })
  const history = await adapter.getHistory(address)
  assert.deepEqual(Array.from(history.txids), [hash, second, third])
  assert.deepEqual(Array.from(history.deltas, row => [row.height, row.satoshis]).flat(), [7, '-250015000000000000', 8, '-15000000000000'])
  assert.equal(history.mempool[0].satoshis, '250000000000000000')
  assert.equal(history.transactions[0].confirmations, 2)
  assert.equal(history.transactions[1].confirmations, 0)
  assert.equal(history.transactions[2].status, 'failed')
  assert.equal(history.transactions[2].vout[0].value, '0')
})

test('wrong genesis, malformed balances and lagging history fail instead of returning verified zeros', async () => {
  await assert.rejects(adapterFixture({ rpc: { altbase_getBlockByNumber: { hash } } }).adapter.getBalance(address), /genesis/)
  await assert.rejects(adapterFixture({ rpc: { altbase_getBalance: null } }).adapter.getBalance(address), /invalid quantity/)
  await assert.rejects(adapterFixture({ indexedHeight: 7, missing: true }).adapter.getHistory(address), /has not reached/)
  assert.equal((await adapterFixture({ missing: true }).adapter.getHistory(address)).txids.length, 0)
})

test('Altbase refuses a broadcast prepared for a previous genesis before calling RPC', async () => {
  const { adapter, calls } = adapterFixture({ rpc: { altbase_gasPrice: '0x1', altbase_sendRawTransaction: hash } })
  await assert.rejects(adapter.broadcastTx('0x0102'), { status: 409 })
  await assert.rejects(adapter.broadcastTx('0x0102', { genesisHash: hash }), { status: 409 })
  assert.deepEqual(calls, [])
  const sent = await adapter.broadcastTx('0x0102', { genesisHash: network.genesisHash })
  assert.equal(sent.txid, hash)
  assert.equal(calls.at(-1), 'altbase_sendRawTransaction')
})

test('Altbase returns the gas estimate and signing reserve separately', async () => {
  const { adapter } = adapterFixture({
    rpc: { altbase_gasPrice: '0x3', altbase_getTransactionCount: '0x0', altbase_estimateGas: '0x73e4' },
  })
  const noRecipient = await adapter.getAccountTxContext({ from: address })
  assert.equal(noRecipient.estimatedGasUsed, undefined)
  const context = await adapter.getAccountTxContext({ from: address, to: address, value: '0x1' })
  assert.equal(context.estimatedGasUsed, '29668')
  assert.equal(context.gasLimit, '60000')
  assert.equal(context.feeSatoshis, '180000')
})

test('Altbase reports an unfunded amount as a preflight error instead of a node failure', async () => {
  const context = { from: address, to: address, value: '0x1' }
  const rpc = { altbase_gasPrice: '0x1', altbase_getTransactionCount: '0x0' }
  const failedEstimate = message => adapterFixture({ rpc, rpcErrors: { altbase_estimateGas: { code: -32000, message } } })
    .adapter.getAccountTxContext(context)
  await assert.rejects(failedEstimate('err: insufficient funds for gas * price + value: have 0 want 1'), {
    status: 422, message: 'Insufficient balance for the amount and network fee',
  })
  await assert.rejects(failedEstimate('The node cannot estimate gas while it is syncing'), { status: 502 })
})

test('Altbase outgoing balance uses the estimated execution cost while signing with a separate gas reserve', async () => {
  const { formatQuai, parseQuai } = await import('quais')
  const gasPrice = 2869150752n
  const ctx = { chainId: network.chainId, genesisHash: network.genesisHash, nonce: 0,
    gasLimit: '60000', estimatedGasUsed: '29668', gasPrice: String(gasPrice) }
  const expectedFee = units => formatQuai(BigInt(units) * gasPrice)
  let signed, prepared
  const { quaiWalletService } = await bundle('src/services/quaiWalletService.ts', {
    quais: { Zone: { Cyprus1: '0x00' }, getAddress: value => value, formatQuai, parseQuai,
      QuaiHDWallet: { fromPhrase: () => ({ getNextAddressSync: () => ({ address }),
        async signTransaction(tx) { signed = tx; return 'fixture-transaction' },
      }) },
      QuaiTransaction: { from: () => ({ hash }) },
    },
    'services/coinApiService': { atomicAmountToBigInt: BigInt, coinApiService: {
      getAccountTxContext: async () => ctx,
      getAccountFeeEstimate: async () => ({ gasPrice: String(gasPrice) }),
      getBalance: async () => ({ balance_spendable: '3000000000000000000' }),
      broadcast: async () => hash,
    } },
    'utils/quaiAddress': { isValidQuaiAddress: () => true, isValidAltbaseAddress: () => true },
    'utils/quaiDebugLog': { quaiDebugLog: () => undefined },
  })
  const send = () => quaiWalletService.send({ coinId: 'altbase', mnemonic: 'local fixture',
    fromAddress: address, toAddress: address, amountCoin: '0.25', maxFeeCoin: expectedFee(60000),
    onPrepared: tx => { prepared = tx },
  })
  let result = await send()
  assert.equal(signed.gasLimit, 60000n)
  assert.equal(prepared.feeCoin, expectedFee(29668))
  assert.equal(result.feeCoin, expectedFee(29668))
  delete ctx.estimatedGasUsed
  result = await send()
  assert.equal(result.feeCoin, expectedFee(21000).replace(/0+$/, ''))
})

test('paused pool and untrusted endpoints cannot start a CPU miner', async () => {
  const { createAltbaseCpuMiner, stratumEndpoint } = await miningRuntime()
  assert.equal(stratumEndpoint('stratum+tcp://unrelated.example:3335'), null)
  assert.equal(stratumEndpoint('stratum+tcp://user@pool.altbase.io:3335'), null)
  assert.equal(stratumEndpoint('stratum+tcp://pool.altbase.io:3335').port, 3335)
  const miner = createAltbaseCpuMiner({
    fetchPool: async () => Response.json({
      coin: 'altbase', chainId: network.chainId, genesisHash: network.genesisHash, status: 'paused', stratum: ['stratum+tcp://pool.altbase.io:3335'],
    }),
    spawn() { throw new Error('No worker may start while paused') },
  })
  assert.equal((await miner.status()).poolStatus, 'paused')
  await assert.rejects(miner.start(address), /pool is unavailable/)
})

test('three ALTB CPU threads share one Stratum connection, submit distinct valid shares and stop', { timeout: 12_000 }, async t => {
  const { createAltbaseCpuMiner } = await miningRuntime()
  const cpuThreads = 3
  const notify = ['fixture', '00'.repeat(32), 'aabb', 'eeff', [], '00000001', '1d00ffff', '495fab29', true]
  const sockets = new Set()
  const verified = new Set()
  const noncePartitions = new Set()
  let connections = 0
  const server = net.createServer(socket => {
    connections++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    let data = ''
    const send = message => socket.write(JSON.stringify(message) + '\n')
    socket.on('data', chunk => {
      data += chunk
      let end
      while ((end = data.indexOf('\n')) >= 0) {
        const message = JSON.parse(data.slice(0, end))
        data = data.slice(end + 1)
        const { method, params, id } = message
        if (method === 'mining.subscribe') send({ id, result: [[], '11223344', 4] })
        if (method === 'mining.authorize') {
          assert.equal(params[0], address)
          send({ id, result: true })
          send({ method: 'mining.set_difficulty', params: [1e-10] })
          send({ method: 'mining.notify', params: notify })
        }
        if (method === 'mining.submit') {
          assert.equal(params[0], address)
          assert.equal(params[1], 'fixture')
          const header = Buffer.concat([
            Buffer.from('01000000' + '00'.repeat(32), 'hex'),
            sha(sha(Buffer.from('aabb11223344' + params[2] + 'eeff', 'hex'))),
            Buffer.from('29ab5f49ffff001d', 'hex'),
            Buffer.from(params[4], 'hex').reverse(),
          ])
          const digest = BigInt('0x' + sha(sha(header)).reverse().toString('hex'))
          assert.ok(digest <= (1n << 224n) * 10_000_000_000n)
          const share = params.slice(1).join(':')
          assert.ok(!verified.has(share), 'a job and nonce must only be submitted once')
          verified.add(share)
          noncePartitions.add(parseInt(params[4], 16) % cpuThreads)
          send({ id, result: true })
        }
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let worker
  const miner = createAltbaseCpuMiner({
    availableThreads: () => cpuThreads,
    fetchPool: async () => Response.json({
      coin: 'altbase', chainId: network.chainId, genesisHash: network.genesisHash, status: 'ready', stratum: ['stratum+tcp://pool.altbase.io:3335'],
    }),
    spawn(options) {
      assert.equal(options.cpuThreads, cpuThreads)
      worker = new Worker(path.join(__dirname, '../modules/mining/dist/src/altbase-cpu-worker.cjs'), {
        workerData: { ...options, host: '127.0.0.1', port: server.address().port },
      })
      return worker
    },
  })
  t.after(async () => {
    await miner.stop()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  for (const invalid of [0, -1, 1.5, '2', cpuThreads + 1]) {
    await assert.rejects(miner.start({ address, cpuThreads: invalid }), /logical CPU threads/)
  }
  assert.equal((await miner.status()).maxCpuThreads, cpuThreads)
  assert.equal((await miner.start({ address, cpuThreads })).cpuThreads, cpuThreads)
  const receipt = await new Promise((resolve, reject) => {
    worker.on('error', reject)
    worker.on('message', data => {
      if (data.phase === 'failed') reject(Error(data.error))
      if (data.accepted > 0 && data.hashrate > 0 && noncePartitions.size === cpuThreads) resolve(data)
    })
  })
  assert.equal(receipt.phase, 'mining')
  assert.equal(connections, 1)
  assert.equal(noncePartitions.size, cpuThreads)
  const stopped = once(worker, 'exit')
  await miner.stop()
  await stopped
  assert.equal((await miner.status()).phase, 'idle')
  assert.equal(miner.isActive(), false)
})
