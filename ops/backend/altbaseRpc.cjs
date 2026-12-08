'use strict'

const { RpcError } = require('../lib/rpc.cjs')
const network = require('./altbaseNetwork.json')

const coin = 'altbase'
const addressPattern = /^0x00[0-7][0-9a-f]{37}$/i
const hashPattern = /^0x[0-9a-f]{64}$/i
const atomsPerCoin = 10n ** BigInt(network.decimals)

function quantity(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) {
    throw new RpcError('Altbase RPC returned an invalid quantity', { status: 502 })
  }
  return BigInt(value)
}

function count(value) {
  const parsed = Number(quantity(value))
  if (!Number.isSafeInteger(parsed)) throw new RpcError('Altbase RPC returned an out-of-range count', { status: 502 })
  return parsed
}

function amount(value) {
  const result = quantity(value)
  const fraction = (result % atomsPerCoin).toString().padStart(network.decimals, '0').replace(/0+$/, '')
  return fraction ? `${result / atomsPerCoin}.${fraction}` : String(result / atomsPerCoin)
}

function historyUnits(value) {
  const [whole, fraction = ''] = typeof value === 'string' ? value.split('.') : []
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value) || fraction.length > network.decimals) {
    throw new RpcError('Altbase explorer returned an invalid transaction amount', { status: 502 })
  }
  return BigInt(whole) * atomsPerCoin + BigInt(fraction.padEnd(network.decimals, '0'))
}

function assertAddress(address) {
  if (typeof address !== 'string' || !addressPattern.test(address)) {
    throw new RpcError('A Cyprus-1 ALTB account address is required', { status: 400 })
  }
}

function createAltbaseRpcAdapter({
  rpcUrl = 'http://127.0.0.1:9200',
  explorer = 'http://127.0.0.1:18780',
  request = fetch,
} = {}) {
  let identity
  let checkedAt = 0
  let requestId = 0

  async function rpc(method, params = []) {
    const id = ++requestId
    const response = await request(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    })
    if (!response.ok) throw new RpcError(`Altbase RPC HTTP ${response.status}`, { status: 502 })
    const body = await response.json()
    if (body.id !== id || !Object.hasOwn(body, 'result') || body.error) {
      if (body.id === id && method === 'altbase_estimateGas' && typeof body.error?.message === 'string' &&
          /^(?:err: )?insufficient funds for gas \* price \+ value\b/i.test(body.error.message)) {
        throw new RpcError('Insufficient balance for the amount and network fee', { status: 422 })
      }
      throw new RpcError(body.error?.message || 'Altbase RPC response is incomplete', { status: 502 })
    }
    return body.result
  }

  async function checkIdentity(force = false) {
    if (identity) return identity
    if (!force && Date.now() - checkedAt < 15_000) return
    identity = Promise.all([rpc('altbase_chainId'), rpc('altbase_getBlockByNumber', ['0x0', false])])
      .then(([chainId, genesis]) => {
        if (count(chainId) !== network.chainId || genesis?.hash !== network.genesisHash) {
          throw new RpcError('Altbase node chain ID or genesis does not match the wallet', { status: 503 })
        }
        checkedAt = Date.now()
      }).finally(() => { identity = null })
    return identity
  }

  async function explorerRead(path, allowMissing = false) {
    const response = await request(`${explorer}${path}`, { signal: AbortSignal.timeout(8_000), redirect: 'error' })
    if (allowMissing && response.status === 404) return null
    if (!response.ok) throw new RpcError(`Altbase explorer HTTP ${response.status}`, { status: 502 })
    return response.json()
  }

  async function getNetwork() {
    await checkIdentity()
    const [tip, peers] = await Promise.all([rpc('altbase_blockNumber'), rpc('net_peerCount')])
    const blocks = count(tip)
    const connections = count(peers)
    return {
      coin, chain: 'altbase-mainnet', chainId: network.chainId, genesisHash: network.genesisHash,
      blocks, headers: blocks, connections, initialBlockDownload: blocks === 0 || connections === 0,
    }
  }

  async function getMiningStatus() {
    await checkIdentity()
    const [state, genesis] = await Promise.all([explorerRead('/api/pool/v1/pool'), explorerRead('/api/explorer/blocks/0')])
    if (genesis?.hash !== network.genesisHash || count(state?.network?.chainId) !== network.chainId || typeof state.status !== 'string') {
      throw new RpcError('Altbase mining status could not be verified', { status: 502 })
    }
    const sha256 = state.algorithms?.sha256
    const stratum = Array.isArray(sha256?.stratum) ? sha256.stratum
      .flatMap(entry => typeof entry?.url === 'string' ? [entry.url] : []) : []
    return { coin, status: state.status, chainId: network.chainId, genesisHash: network.genesisHash, height: state.height, stratum }
  }

  async function estimateFee() {
    const tip = await getNetwork()
    const gasPrice = quantity(await rpc('altbase_gasPrice'))
    if (tip.initialBlockDownload || gasPrice === 0n) {
      throw new RpcError('Altbase transaction fees are unavailable while the network starts', { status: 503 })
    }
    const gasLimit = 60_000n
    const fee = gasPrice * gasLimit
    return { coin, chainId: network.chainId, genesisHash: network.genesisHash, gasPrice: String(gasPrice), gasLimit: String(gasLimit),
      fee: amount(`0x${fee.toString(16)}`), feeSatoshis: String(fee), source: 'altbase-rpc' }
  }

  return {
    coin,
    kind: 'account',
    getNetwork,
    getMiningStatus,
    estimateFee,
    async validateAddress(address) {
      return { isvalid: typeof address === 'string' && addressPattern.test(address) }
    },
    async getBalance(address) {
      assertAddress(address)
      await checkIdentity()
      const [liquid, locked] = (await Promise.all([
        rpc('altbase_getBalance', [address, 'latest']),
        rpc('altbase_getLockedBalance', [address]),
      ])).map(quantity)
      return {
        address, genesisHash: network.genesisHash, balance: String(liquid + locked), balance_spendable: String(liquid),
        received: '0', immature: String(locked),
      }
    },
    async getHistory(address, { limit = 25, offset = 0 } = {}) {
      assertAddress(address)
      const [tip, index, genesis] = await Promise.all([
        getNetwork(), explorerRead('/api/explorer/network'), explorerRead('/api/explorer/blocks/0'),
      ])
      if (genesis?.hash !== network.genesisHash) throw new RpcError('Altbase explorer genesis does not match the node', { status: 503 })
      if (count(index?.network?.chainId) !== network.chainId || !Number.isSafeInteger(index.indexedHeight) || index.indexedHeight < tip.blocks) {
        throw new RpcError('Altbase address history index has not reached the node tip', { status: 503 })
      }
      const pageSize = Math.max(1, Math.min(50, Math.trunc(limit) || 25))
      const skip = Math.max(0, Math.trunc(offset) || 0)
      const page = Math.floor(skip / pageSize) + 1
      const start = skip % pageSize
      const addressPath = `/api/explorer/addresses/${encodeURIComponent(address.toLowerCase())}/transactions`
      const readPage = async (pageNumber) => {
        const reply = await explorerRead(`${addressPath}?page=${pageNumber}&limit=${pageSize}`, true)
        if (reply === null) return []
        if (!Array.isArray(reply.items)) throw new RpcError('Altbase explorer history is malformed', { status: 502 })
        return reply.items
      }
      const pages = await Promise.all(start ? [readPage(page), readPage(page + 1)] : [readPage(page)])
      const transactions = [], deltas = [], mempool = [], seen = new Set()
      const lowerAddress = address.toLowerCase()
      for (const row of pages.flat().slice(start, start + pageSize)) {
        if (row?.currency !== network.ticker || !hashPattern.test(row.hash || '')) continue
        const txid = row.hash.toLowerCase()
        if (seen.has(txid)) continue
        const from = row.from?.toLowerCase() === lowerAddress ? address : row.from
        const to = row.to?.toLowerCase() === lowerAddress ? address : row.to
        if (from !== address && to !== address) continue
        const isReward = row.kind === 'reward'
        const failed = row.status === 'failed'
        const value = failed ? '0' : row.value
        const fee = row.feeCurrency && row.feeCurrency !== network.ticker ? '0' : row.fee ?? '0'
        const units = historyUnits(value)
        const feeUnits = historyUnits(fee)
        const height = row.blockHeight ?? row.height
        const timestamp = Math.floor(Date.parse(row.timestamp) / 1_000)
        if (!Number.isSafeInteger(timestamp) || timestamp <= 0 ||
            (height != null && (!Number.isSafeInteger(height) || height < 0 || height > index.indexedHeight))) {
          throw new RpcError('Altbase explorer returned invalid transaction block data', { status: 502 })
        }
        const debit = !isReward && from === address ? units + feeUnits : 0n
        const credit = to === address ? units : 0n
        const delta = { txid, satoshis: String(credit - debit), timestamp }
        if (height > 0) deltas.push({ ...delta, height })
        else mempool.push(delta)
        transactions.push({
          txid, hash: txid, fee, status: failed ? 'failed' : undefined,
          confirmations: height > 0 ? Math.max(1, tip.blocks - height + 1) : 0,
          blockheight: height, blocktime: timestamp,
          vin: isReward ? [{ coinbase: 'reward', value: '0' }] : [{ address: from, value }],
          vout: [{ n: 0, value, scriptPubKey: { addresses: to ? [to] : [] } }],
        })
        seen.add(txid)
      }
      return { address, genesisHash: network.genesisHash, txids: [...seen], transactions, deltas, mempool }
    },
    async getAccountTxContext({ from, to, value } = {}) {
      assertAddress(from)
      if (to !== undefined) assertAddress(to)
      if (value !== undefined) quantity(value)
      const fee = await estimateFee()
      const nonce = count(await rpc('altbase_getTransactionCount', [from, 'pending']))
      if (!to) return { ...fee, nonce }
      const gas = quantity(await rpc('altbase_estimateGas', [{ from, to, ...(value === undefined ? {} : { value }) }]))
      const gasLimit = gas > BigInt(fee.gasLimit) ? gas : BigInt(fee.gasLimit)
      const cost = gasLimit * BigInt(fee.gasPrice)
      return { ...fee, nonce, estimatedGasUsed: String(gas), gasLimit: String(gasLimit),
        fee: amount(`0x${cost.toString(16)}`), feeSatoshis: String(cost) }
    },
    async broadcastTx(hex, { genesisHash } = {}) {
      if (genesisHash !== network.genesisHash) {
        throw new RpcError('Altbase transaction request does not match the current genesis', { status: 409 })
      }
      if (typeof hex !== 'string' || hex.length > 131_074 || !/^0x[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
        throw new RpcError('Invalid serialized Altbase transaction', { status: 400 })
      }
      await checkIdentity(true)
      await estimateFee()
      const txid = await rpc('altbase_sendRawTransaction', [hex])
      if (typeof txid !== 'string' || !hashPattern.test(txid)) {
        throw new RpcError('Altbase relay returned no valid transaction ID', { status: 502 })
      }
      return { txid }
    },
  }
}

module.exports = { createAltbaseRpcAdapter }
