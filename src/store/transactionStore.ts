import { create } from 'zustand'
import {
  coinApiService,
  atomicAmountToBigInt,
  mapHistoryResponseToTransactions,
  type ZanoTransactionStatus,
} from '../services/coinApiService'
import { coinService, cryptoParamsFor } from '../services/coinService'
import { coinTxService, UtxoBroadcastError } from '../services/coinTxService'
import { reconcileEpicPendingDuplicates } from '../services/epicTransactionReconciliation'
import {
  confirmedAccountTransactionFee,
  dedupeTransactionsByIdentity,
  normalizedTransactionHash,
  transactionIdentityKey,
} from '../services/transactionIdentity'
import { privacyCacheService } from '../services/privacyCacheService'
import { privacyWalletService, type PrivacyCoin } from '../services/privacyWalletService'
import { quaiWalletService } from '../services/quaiWalletService'
import { storageService } from '../services/storageService'
import { walletSnapshotService } from '../services/walletSnapshotService'
import { walletService } from '../services/walletService'
import { useCoinStore } from './coinStore'
import type { Coin } from '../types/coin'
import type { SendPayload, Transaction } from '../types/transaction'
import { coinDebugLog, quaiDebugLog, quaiDebugLogError } from '../utils/quaiDebugLog'
import { privacyStatusAfterConfirmations } from '../utils/privacyTransactionStatus'
import { isZanoForeignAssetTransfer, nativePrivacySubtransfers, type PrivacySubtransfers } from '../utils/privacySubtransfers'
import { normalizeQubicTransaction } from '../utils/qubicTransactionStatus'
import { isWalletAddressVariant } from '../utils/walletAddressOwnership'
import { walletEngineRegistry } from '../wallet-engines/registry'
import { fromBaseUnits, toBaseUnits } from '../utils/decimalAmount'
import { pluginReadiness } from '../services/pluginReadiness'
import { shouldRefreshUtxoBalanceBeforeHistoryCommit } from '../utils/utxoBalanceSyncProfile'
import { BroadcastError } from '../utils/broadcastOutcome'
import { coinModuleRegistry } from '../coin-modules'
import { canUseUnreservedUtxos } from '../utils/utxoReservations'
import altbaseNetwork from '../../ops/backend/altbaseNetwork.json'

type SendWithMnemonic = SendPayload & { mnemonic: string }

const usesDedicatedWalletEngine = (coin: Coin) =>
  coin.walletEngine === 'plugin'
  || coin.walletEngine === 'altbase-account'
  || coin.walletEngine === 'xgr-account'
  || coin.walletEngine === 'qubic-account'
  || coin.walletEngine === 'kaspa-utxo'
  || coin.walletEngine === 'nonsense-utxo'
  || coin.walletEngine === 'ckb-cell'
  || coin.walletEngine === 'xelis-local'
  || coin.walletEngine === 'mwc-local'
  || coin.walletEngine === 'zcash-utxo'
  || coin.walletEngine === 'nexa-utxo'

type LoadTransactionsResult = {
  pageLoaded: boolean
  pageKey: string
  pageItemCount: number
  pageCoinItemCounts: Record<string, number>
}

type LoadTransactionsOptions = {
  page?: number
  pageSize?: number
  force?: boolean
  silent?: boolean
  startup?: boolean
  skipBalanceRefresh?: boolean
  utxoOverlay?: boolean
  skipPrivacy?: boolean
  backfill?: boolean
  skipAllHistorySideload?: boolean
  skipIncomingBalanceDelta?: boolean
  deferNotification?: boolean
  onlyCoinIds?: string[]
}

/** Toast notification triggered by transaction events. Consumed by GlobalToast. */
export type TxNotification = {
  /** Unique id so the toast component can deduplicate */
  id: string
  /** What just happened — used by translations to pick the right phrasing */
  kind: 'received' | 'received-confirmed'
  /** Ticker + amount for the user-visible message */
  coinTicker: string
  amount: string
}

type TransactionStore = {
  transactions: Transaction[]
  loading: boolean
  allHistoryLoaded: boolean
  allHistoryLoading: boolean
  loadedPages: Record<string, boolean>
  pageItemCounts: Record<string, number>
  pageCoinItemCounts: Record<string, Record<string, number>>
  pageSize: number
  /** True while a broadcast is in progress — prevents concurrent calls */
  sending: boolean
  /** Last successful broadcast timestamp; used for short cooldown window */
  lastSentAt: number | null
  /** TX hashes we've already shown an incoming notification for */
  notifiedTxHashes: Set<string>
  /** Latest unread tx notification — GlobalToast watches this */
  pendingNotification: TxNotification | null
  historyPrimed: boolean
  loadTransactions: (options?: LoadTransactionsOptions) => Promise<LoadTransactionsResult>
  loadAllTransactions: (options?: { pageSize?: number; force?: boolean; silent?: boolean; expectedMnemonic?: string; expectedScope?: string }) => Promise<void>
  mergePrivacyTransactions: (
    coinId: string,
    rawTransactions: unknown[],
    satsPerCoin: number,
    options?: { silent?: boolean; startup?: boolean; primeNotifications?: boolean; expectedMnemonic?: string; expectedScope?: string; tipHeight?: number; deferNotification?: boolean },
  ) => Promise<void>
  mergeSyntheticTransactions: (
    transactions: Transaction[],
    options?: { silent?: boolean; startup?: boolean; expectedMnemonic?: string; expectedScope?: string },
  ) => Promise<void>
  sendTransaction: (payload: SendWithMnemonic) => Promise<Transaction>
  resetTransactions: () => void
  clearNotification: () => void
}

// Module-level lock — guarantees that even if two callers race the store getter,
// only one broadcast can be in flight at a time across the whole app.
let sendInFlight = false

// Cool-down after a successful send (mempool propagation window).
const SEND_COOLDOWN_MS = 5_000
const TRANSACTIONS_KEY = 'transactions'
const NOTIFIED_TX_KEY = 'notified-incoming-transactions'
const RESERVED_OUTGOING_KEY = 'pending-outgoing-reservations'
const DEFAULT_PAGE_SIZE = 8
const HISTORY_SIDELOAD_PAGE_SIZE = 50
const MAX_HISTORY_SIDELOAD_PAGES = 200
const scopedKey = (key: string) => `${key}:${walletService.getWalletStorageScope()}`
const STARTUP_SIDELOAD_DELAY_MS = 250
const PRIVACY_HISTORY_TIMEOUT_MS = 20_000
const ZANO_PRIVACY_HISTORY_TIMEOUT_MS = 45_000
const PRIVACY_HISTORY_SIDELOAD_TIMEOUT_MS = 10 * 60_000
const LOCAL_PENDING_GRACE_MS = 10 * 60_000
const LONG_LOCAL_PENDING_GRACE_MS = 7 * 24 * 60 * 60_000
const ZANO_PENDING_STATUS_CACHE_MS = 30_000
const ZANO_PENDING_STATUS_BATCH_SIZE = 12
const CONFIRMED_RESERVATION_TTL_MS = 90_000
const SPENT_OUTPOINT_LOCK_MS = 24 * 60 * 60_000
const INCOMING_NOTIFICATION_WINDOW_MS = 60 * 60_000
let privacyHistorySideloadInFlight = false
let allHistorySideloadInFlight: Promise<void> | null = null
const zanoPendingStatusCache = new Map<string, {
  checkedAt: number
  status: ZanoTransactionStatus | null
}>()

const decimalsForSatsPerCoin = (satsPerCoin = 100_000_000) => {
  let scale = Math.max(1, Math.trunc(satsPerCoin))
  let decimals = 0
  while (scale > 1 && scale % 10 === 0) {
    decimals += 1
    scale /= 10
  }
  return decimals
}

const withTimeout = async <T,>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type ReservedOutgoing = {
  coinId: string
  amount: string
  fee?: string
  txHash?: string
  from?: string
  to?: string
  internal?: boolean
  status?: Transaction['status']
  spentOutpoints?: Transaction['spentOutpoints']
  balanceBefore?: string
  expectedBalanceAfter?: string
  createdAt: string
}

const migrateAltbaseHistory = () => {
  const identityKey = scopedKey('altbase-history-genesis')
  const previous = storageService.get<string | null>(identityKey, null)
  if (previous === altbaseNetwork.genesisHash) return
  const historyKey = scopedKey(TRANSACTIONS_KEY)
  const reservationKey = scopedKey(RESERVED_OUTGOING_KEY)
  const history = storageService.get<Transaction[]>(historyKey, [])
  const reservations = Object.entries(storageService.get<Record<string, ReservedOutgoing>>(reservationKey, {}))
  const obsoleteTransactions = history.filter(transaction => transaction.coinId === 'altbase')
  const obsoleteReservations = reservations.filter(([, reservation]) => reservation.coinId === 'altbase')
  if (!obsoleteTransactions.length && !obsoleteReservations.length) {
    storageService.set(identityKey, altbaseNetwork.genesisHash)
    return
  }
  storageService.setMany({
    [scopedKey(`altbase-history-archive:${previous ?? 'before-genesis-upgrade'}`)]: {
      transactions: obsoleteTransactions, reservations: Object.fromEntries(obsoleteReservations),
    },
    [historyKey]: history.filter(transaction => transaction.coinId !== 'altbase'),
    [reservationKey]: Object.fromEntries(reservations.filter(([, reservation]) => reservation.coinId !== 'altbase')),
    [identityKey]: altbaseNetwork.genesisHash,
  })
}

const readRawStoredTransactions = () => {
  migrateAltbaseHistory()
  return storageService.get<Transaction[]>(scopedKey(TRANSACTIONS_KEY), [])
}

const saveStoredTransactions = (transactions: Transaction[]) =>
  storageService.set(scopedKey(TRANSACTIONS_KEY), transactions)

const readReservedOutgoing = () => {
  migrateAltbaseHistory()
  const raw = storageService.get<Record<string, ReservedOutgoing>>(scopedKey(RESERVED_OUTGOING_KEY), {})
  const now = Date.now()
  const pruned = Object.fromEntries(Object.entries(raw).filter(([, reservation]) => {
    if ((reservation.status ?? 'pending') === 'pending') return true
    const createdAtMs = Date.parse(reservation.createdAt)
    return Number.isFinite(createdAtMs) && now - createdAtMs < CONFIRMED_RESERVATION_TTL_MS
  }))
  if (Object.keys(pruned).length !== Object.keys(raw).length) {
    storageService.set(scopedKey(RESERVED_OUTGOING_KEY), pruned)
  }
  return pruned
}

const reservedOutgoingTransactions = () =>
  Object.entries(readReservedOutgoing()).map(([hash, reservation]) => ({
    id: `${reservation.coinId}-${reservation.txHash ?? hash}`,
    coinId: reservation.coinId,
    type: 'outgoing' as const,
    amount: reservation.amount,
    fee: reservation.fee,
    status: reservation.status ?? 'pending' as const,
    txHash: reservation.txHash ?? hash,
    from: reservation.from,
    to: reservation.to,
    internal: reservation.internal,
    spentOutpoints: reservation.spentOutpoints,
    balanceBefore: reservation.balanceBefore,
    expectedBalanceAfter: reservation.expectedBalanceAfter,
    createdAt: reservation.createdAt,
    confirmations: 0,
  }))

const mempoolPendingToTransaction = (
  coinId: string,
  pending: { txid: string; type?: 'incoming' | 'outgoing'; amount: string; fee?: string; from?: string; to?: string; firstSeen?: number },
): Transaction => ({
  id: `${coinId}-${pending.txid}`,
  coinId,
  type: pending.type === 'incoming' ? 'incoming' : 'outgoing',
  amount: pending.amount,
  fee: pending.fee,
  status: 'pending',
  txHash: pending.txid,
  from: pending.from,
  to: pending.to,
  createdAt: new Date((pending.firstSeen ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
  confirmations: 0,
})

const privacyAmount = (coinId: string, tx: PrivacySubtransfers & { fee?: string | number }, satsPerCoin: number) => {
  const decimals = decimalsForSatsPerCoin(satsPerCoin)
  if (coinId !== 'zano') {
    const native = tx.subtransfers?.find(item => item && item.amount !== undefined)
    return { amount: fromBaseUnits(atomicAmountToBigInt(native?.amount), decimals), incoming: native?.is_income === true }
  }
  const native = nativePrivacySubtransfers(tx).filter(item => item.amount !== undefined)
  if (!native.length) return null
  const net = native.reduce((sum, item) => {
    const amount = atomicAmountToBigInt(item.amount)
    return item.is_income ? sum + amount : sum - amount
  }, 0n)
  if (net >= 0n) return { amount: fromBaseUnits(net, decimals), incoming: net > 0n }

  // Zano's grouped RPC reports the full balance change. Show the amount paid
  // to recipients separately from the fee that the history already displays.
  const grouped = Array.isArray(tx.subtransfers_by_pid) && tx.subtransfers_by_pid.length > 0
  const fee = grouped ? atomicAmountToBigInt(tx.fee) : 0n
  const gross = -net
  const transferred = fee > 0n ? (fee < gross ? gross - fee : 0n) : gross
  return { amount: fromBaseUnits(transferred, decimals), incoming: false }
}

const privacyNumeric = (...values: unknown[]) => {
  for (const value of values) {
    const number = Number(value)
    if (Number.isFinite(number) && number > 0) return number
  }
  return 0
}

const privacyDateIso = (...values: unknown[]) => {
  for (const value of values) {
    if (typeof value === 'number' || typeof value === 'bigint') {
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0) continue
      return new Date(number > 9_999_999_999 ? number : number * 1000).toISOString()
    }
    if (typeof value !== 'string' || value.trim() === '') continue
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) {
      return new Date(numeric > 9_999_999_999 ? numeric : numeric * 1000).toISOString()
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return null
}

const EPIC_SYNTHETIC_TX_HASH = /^epic-\d+$/i

const isEpicSyntheticTxHash = (coinId: string, hash: unknown) =>
  coinId === 'epic' && typeof hash === 'string' && EPIC_SYNTHETIC_TX_HASH.test(hash.trim())

const stableHashPart = (value: string) => {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36).padStart(7, '0')
}

const privacyTxHash = (
  coinId: string,
  rawHash: unknown,
  identityParts: unknown[],
) => {
  const normalized = String(rawHash ?? '').trim()
  if (!normalized) return ''
  if (!isEpicSyntheticTxHash(coinId, normalized)) return normalized
  const identity = identityParts
    .map((part) => String(part ?? '').trim())
    .join('|')
  const height = Number(identityParts[0])
  const heightPart = Number.isFinite(height) && height > 0 ? Math.floor(height) : 'pending'
  return `epic-height-${heightPart}-${stableHashPart(identity)}`
}

const privacyConfirmations = (
  status: Transaction['status'],
  height: number,
  rawConfirmations: unknown,
  tipHeight?: number,
) => {
  if (status !== 'confirmed') return 0
  const tip = Number(tipHeight ?? 0)
  if (height > 0 && Number.isFinite(tip) && tip >= height) return Math.max(1, Math.floor(tip - height + 1))
  const explicit = Number(rawConfirmations)
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit)
  return 1
}

const privacyTipHeightFrom = (snapshot: { lastScannedHeight?: number; transactions?: unknown[] } | null | undefined) => {
  let best = Number(snapshot?.lastScannedHeight ?? 0)
  for (const raw of snapshot?.transactions ?? []) {
    const tx = raw as { height?: unknown; tipHeight?: unknown; tip_height?: unknown }
    best = Math.max(best, privacyNumeric(tx.tipHeight, tx.tip_height, tx.height))
  }
  return Number.isFinite(best) && best > 0 ? Math.floor(best) : undefined
}

const privacyNetworkTipHeight = async (
  coinId: string,
  snapshot?: { lastScannedHeight?: number; transactions?: unknown[] } | null,
) => {
  const localTip = privacyTipHeightFrom(snapshot)
  const network = await coinApiService.tryGetNetwork(coinId).catch(() => null)
  const networkTip = Math.max(Number(network?.headers ?? 0), Number(network?.blocks ?? 0))
  const tip = Math.max(localTip ?? 0, Number.isFinite(networkTip) ? networkTip : 0)
  return tip > 0 ? Math.floor(tip) : localTip
}

const privacyTransferToTransaction = (
  coinId: string,
  raw: unknown,
  satsPerCoin: number,
  options: { tipHeight?: number } = {},
): Transaction | null => {
  const tx = raw as {
    id?: string
    txid?: string
    tx_hash?: string
    type?: 'incoming' | 'outgoing'
    direction?: 'incoming' | 'outgoing'
    status?: 'pending' | 'confirmed' | 'mempool' | 'cancelled'
    amount?: string | number
    height?: number
    blockHeight?: number
    block_height?: number
    tipHeight?: number
    tip_height?: number
    timestamp?: number
    time?: number
    blocktime?: number
    date?: string
    creation_ts?: string
    creationTs?: string
    confirmation_ts?: string
    confirmationTs?: string
    confirmed_at?: string
    firstSeen?: number
    confirmations?: number
    from?: string
    to?: string
    fee?: number | string
    spent?: boolean
    remote_addresses?: string[]
  } & PrivacySubtransfers
  const normalizedHash = tx?.txid ?? tx?.tx_hash ?? tx?.id
  if (normalizedHash && tx.amount !== undefined && (tx.type || tx.direction)) {
    const direction = tx.direction ?? tx.type
    const baseStatus = tx.status === 'confirmed' ? 'confirmed' : 'pending'
    const height = Math.floor(privacyNumeric(tx.height, tx.blockHeight, tx.block_height))
    const tipHeight = Math.floor(privacyNumeric(options.tipHeight, tx.tipHeight, tx.tip_height))
    const confirmations = privacyConfirmations(baseStatus, height, tx.confirmations, tipHeight)
    const status = privacyStatusAfterConfirmations(baseStatus, confirmations)
    const txHash = privacyTxHash(coinId, normalizedHash, [
      height,
      tx.amount,
      direction,
      tx.spent === true ? 'spent' : 'unspent',
      tx.fee ?? '',
      tx.from ?? '',
      tx.to ?? '',
    ])
    const createdAt = privacyDateIso(
      tx.date,
      baseStatus === 'confirmed' ? tx.confirmation_ts : undefined,
      baseStatus === 'confirmed' ? tx.confirmationTs : undefined,
      baseStatus === 'confirmed' ? tx.confirmed_at : undefined,
      tx.blocktime,
      tx.time,
      tx.timestamp,
      tx.creation_ts,
      tx.creationTs,
      tx.firstSeen,
    ) ?? (baseStatus === 'confirmed' ? new Date(0).toISOString() : new Date().toISOString())
    return {
      id: `${coinId}-${txHash}`,
      coinId,
      type: direction === 'incoming' ? 'incoming' : 'outgoing',
      amount: String(tx.amount),
      fee: tx.fee !== undefined && tx.fee !== null ? String(tx.fee) : undefined,
      status,
      txHash,
      from: tx.from,
      to: tx.to,
      spent: tx.spent === true,
      createdAt,
      confirmations,
      blockHeight: height > 0 ? height : undefined,
    }
  }
  if (!tx?.tx_hash) return null
  const native = privacyAmount(coinId, tx, satsPerCoin)
  if (!native) return null
  const remote = Array.isArray(tx.remote_addresses) ? tx.remote_addresses[0] : undefined
  const height = Math.floor(privacyNumeric(tx.height, tx.blockHeight, tx.block_height))
  const tipHeight = Math.floor(privacyNumeric(options.tipHeight, tx.tipHeight, tx.tip_height))
  const baseStatus = height > 0 ? 'confirmed' : 'pending'
  const confirmations = privacyConfirmations(baseStatus, height, tx.confirmations, tipHeight)
  const status = privacyStatusAfterConfirmations(baseStatus, confirmations)
  const txHash = privacyTxHash(coinId, tx.tx_hash, [
    height,
    native.amount,
    native.incoming ? 'incoming' : 'outgoing',
    tx.spent === true ? 'spent' : 'unspent',
    tx.fee ?? '',
    remote ?? '',
  ])
  const createdAt = privacyDateIso(
    tx.date,
    baseStatus === 'confirmed' ? tx.confirmation_ts : undefined,
    baseStatus === 'confirmed' ? tx.confirmationTs : undefined,
    baseStatus === 'confirmed' ? tx.confirmed_at : undefined,
    tx.blocktime,
    tx.time,
    tx.timestamp,
    tx.creation_ts,
    tx.creationTs,
    tx.firstSeen,
  ) ?? (baseStatus === 'confirmed' ? new Date(0).toISOString() : new Date().toISOString())
  return {
    id: `${coinId}-${txHash}`,
    coinId,
    type: native.incoming ? 'incoming' : 'outgoing',
    amount: native.amount,
    fee: tx.fee !== undefined
      ? fromBaseUnits(atomicAmountToBigInt(tx.fee), decimalsForSatsPerCoin(satsPerCoin))
      : undefined,
    status,
    txHash,
    from: native.incoming ? remote : walletService.getWalletAddresses()[coinId],
    to: native.incoming ? walletService.getWalletAddresses()[coinId] : remote,
    spent: tx.spent === true,
    createdAt,
    confirmations,
    blockHeight: height > 0 ? height : undefined,
  }
}

const readNotifiedTxHashes = () =>
  new Set(storageService.get<string[]>(scopedKey(NOTIFIED_TX_KEY), []))

const saveNotifiedTxHashes = (hashes: Set<string>) =>
  storageService.set(scopedKey(NOTIFIED_TX_KEY), Array.from(hashes).slice(-500))

const saveMergedNotifiedTxHashes = (hashes: Set<string>) => {
  const merged = new Set([...readNotifiedTxHashes(), ...hashes])
  saveNotifiedTxHashes(merged)
  return merged
}

const txSignature = (transactions: Transaction[]) =>
  transactions
    .map((tx) => [
      normalizedTxHash(tx.txHash, tx.coinId),
      tx.coinId,
      tx.type,
      tx.amount,
      tx.asset ?? '',
      tx.assetSymbol ?? '',
      tx.fee ?? '',
      tx.status,
      tx.confirmations ?? 0,
      tx.blockHeight ?? '',
      tx.createdAt,
      tx.spent ? 'spent' : '',
    ].join(':'))
    .sort()
    .join('|')

const normalizedTxHash = normalizedTransactionHash

const txKey = (tx: Pick<Transaction, 'coinId' | 'txHash' | 'id'>) => transactionIdentityKey(tx)

const reconcileZanoPendingOutgoing = async (
  transactions: Transaction[],
  incomingKeys: Set<string>,
  tipHeight?: number,
) => {
  const candidateByHash = new Map<string, Transaction>()
  for (const tx of transactions) {
    const hash = normalizedTxHash(tx.txHash)
    if (
      tx.coinId !== 'zano'
      || tx.type !== 'outgoing'
      || tx.status !== 'pending'
      || incomingKeys.has(txKey(tx))
      || !/^[0-9a-f]{64}$/.test(hash)
    ) continue
    candidateByHash.set(hash, tx)
  }

  const candidates = [...candidateByHash.values()]
    .sort((a, b) => {
      const aTime = Date.parse(a.createdAt)
      const bTime = Date.parse(b.createdAt)
      return (Number.isFinite(aTime) ? aTime : 0) - (Number.isFinite(bTime) ? bTime : 0)
    })
    .slice(0, ZANO_PENDING_STATUS_BATCH_SIZE)
  if (candidates.length === 0) {
    return { transactions, checkedCount: 0, updatedCount: 0, confirmedCount: 0 }
  }

  const now = Date.now()
  const statusByHash = new Map<string, ZanoTransactionStatus | null>()
  let checkedCount = 0
  await Promise.all(candidates.map(async (tx) => {
    const hash = normalizedTxHash(tx.txHash)
    const cached = zanoPendingStatusCache.get(hash)
    if (cached && now - cached.checkedAt < ZANO_PENDING_STATUS_CACHE_MS) {
      statusByHash.set(hash, cached.status)
      return
    }

    checkedCount += 1
    const status: ZanoTransactionStatus | null = await coinApiService
      .getZanoTransactionStatus(hash)
      .catch(() => null)
    zanoPendingStatusCache.set(hash, { checkedAt: Date.now(), status })
    statusByHash.set(hash, status)
  }))

  let updatedCount = 0
  let confirmedCount = 0
  const reconciled = transactions.map((tx) => {
    if (tx.coinId !== 'zano' || tx.type !== 'outgoing' || tx.status !== 'pending') return tx
    const status = statusByHash.get(normalizedTxHash(tx.txHash))
    const blockHeight = Number(status?.blockHeight ?? 0)
    if (!status?.confirmed || !Number.isFinite(blockHeight) || blockHeight <= 0) return tx

    const confirmations = privacyConfirmations('confirmed', blockHeight, undefined, tipHeight)
    const nextStatus = privacyStatusAfterConfirmations('confirmed', confirmations)
    updatedCount += 1
    if (nextStatus === 'confirmed') confirmedCount += 1
    return {
      ...tx,
      status: nextStatus,
      confirmations,
      blockHeight: Math.floor(blockHeight),
    }
  })

  return { transactions: reconciled, checkedCount, updatedCount, confirmedCount }
}

const notificationKeysInFlight = new Set<string>()
const claimFreshIncomingNotifications = (
  candidates: Transaction[],
  seen: Set<string>,
  options: {
    coinById?: Map<string, Coin>
    includePrivacy?: boolean
    now?: number
    wasAlreadyKnown?: (tx: Transaction) => boolean
    allowAlreadyKnownFresh?: boolean
  } = {},
) => {
  const now = options.now ?? Date.now()
  const storedSeen = readNotifiedTxHashes()
  const claimed: Transaction[] = []
  for (const tx of candidates) {
    const key = txKey(tx)
    if (tx.type !== 'incoming' || tx.spent) continue
    if (seen.has(key) || storedSeen.has(key) || notificationKeysInFlight.has(key)) continue
    if (!options.allowAlreadyKnownFresh && options.wasAlreadyKnown?.(tx)) continue
    const coin = options.coinById?.get(tx.coinId)
    if (!options.includePrivacy && walletEngineRegistry.isPrivacy(coin)) continue
    if (!isFreshIncomingNotification(tx, now)) continue
    seen.add(key)
    storedSeen.add(key)
    notificationKeysInFlight.add(key)
    claimed.push(tx)
  }
  return claimed
}
const summarizeTxForDebug = (tx: Transaction) => ({
  txHash: tx.txHash,
  type: tx.type,
  amount: tx.amount,
  fee: tx.fee,
  status: tx.status,
  confirmations: tx.confirmations,
  blockHeight: tx.blockHeight,
  spent: tx.spent === true,
  createdAt: tx.createdAt,
  from: tx.from,
  to: tx.to,
})
const summarizeQuaiTxs = (transactions: Transaction[]) =>
  transactions.filter((tx) => tx.coinId === 'quai').slice(0, 25).map(summarizeTxForDebug)
const summarizePearlTxs = (transactions: Transaction[]) =>
  transactions.filter((tx) => tx.coinId === 'pearl').slice(0, 25).map(summarizeTxForDebug)
const summarizeRaptoreumTxs = (transactions: Transaction[]) =>
  transactions.filter((tx) => tx.coinId === 'raptoreum').slice(0, 25).map(summarizeTxForDebug)
const UTXO_INCOMING_DEBUG_COIN_IDS = new Set(['scash', 'pepecoin', 'neoxa', 'junkcoin'])
const summarizeDebugUtxoTxs = (transactions: Transaction[], coinId: string) =>
  transactions.filter((tx) => tx.coinId === coinId).slice(0, 25).map(summarizeTxForDebug)

const persistPrivacyOutgoingTransactionsToCache = async (
  coinId: string,
  transactions: Transaction[],
  mnemonic?: string,
  reason = 'privacy-outgoing-cache',
  address?: string,
) => {
  if ((coinId !== 'epic' && coinId !== 'zano' && coinId !== 'monero') || !mnemonic) return
  const outgoing = transactions.filter((tx) => tx.coinId === coinId && tx.type === 'outgoing')
  if (outgoing.length === 0) return
  try {
    await privacyCacheService.mergeLocalTransactions(coinId, mnemonic, outgoing, {
      address: address ?? walletService.getWalletAddresses()[coinId],
    })
    coinDebugLog(coinId, 'tx.privacy.cacheOutgoing.saved', {
      reason,
      count: outgoing.length,
      outgoing: outgoing.slice(0, 20).map(summarizeTxForDebug),
    })
  } catch (error) {
    coinDebugLog(coinId, 'tx.privacy.cacheOutgoing.error', {
      reason,
      count: outgoing.length,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

const txTimeMs = (tx: Pick<Transaction, 'createdAt'>) => {
  const value = Date.parse(tx.createdAt)
  return Number.isFinite(value) ? value : 0
}

const txStatusRank = (status: Transaction['status']) =>
  status === 'pending' ? 0 : status === 'confirmed' ? 1 : 2

const confirmedBlockHeight = (tx: Transaction) =>
  tx.status === 'confirmed' && Number.isFinite(Number(tx.blockHeight)) ? Number(tx.blockHeight) : null

const privacySyntheticMatchKey = (tx: Transaction) => {
  if (tx.coinId !== 'epic') return null
  const height = confirmedBlockHeight(tx)
  if (height === null) return null
  return [
    tx.coinId,
    height,
    tx.type,
    tx.amount,
    tx.fee ?? '',
    tx.spent ? 'spent' : 'unspent',
  ].join(':')
}

const compareTransactions = (a: Transaction, b: Transaction) => {
  const timeDiff = txTimeMs(b) - txTimeMs(a)
  const aHeight = confirmedBlockHeight(a)
  const bHeight = confirmedBlockHeight(b)
  if (a.coinId === b.coinId && Math.abs(timeDiff) <= 2_000 && aHeight !== null && bHeight !== null && aHeight !== bHeight) {
    return bHeight - aHeight
  }
  if (timeDiff !== 0) return timeDiff
  if (aHeight !== null && bHeight !== null && aHeight !== bHeight) return bHeight - aHeight
  const statusDiff = txStatusRank(a.status) - txStatusRank(b.status)
  if (statusDiff !== 0) return statusDiff
  const coinDiff = a.coinId.localeCompare(b.coinId)
  if (coinDiff !== 0) return coinDiff
  const hashDiff = normalizedTxHash(b.txHash).localeCompare(normalizedTxHash(a.txHash))
  if (hashDiff !== 0) return hashDiff
  return a.id.localeCompare(b.id)
}

const sortTransactions = (transactions: Transaction[]) =>
  [...transactions].sort(compareTransactions)

const historyHasRows = (history: import('../services/coinApiService').HistoryResponse | null | undefined) =>
  Boolean(history && (
    (history.txids?.length ?? 0) > 0
    || (history.deltas?.length ?? 0) > 0
    || (history.mempool?.length ?? 0) > 0
    || (history.transactions?.length ?? 0) > 0
  ))

const isFreshIncomingNotification = (tx: Transaction, now = Date.now()) => {
  const createdAtMs = Date.parse(tx.createdAt)
  return Number.isFinite(createdAtMs)
    && createdAtMs <= now + 60_000
    && now - createdAtMs <= INCOMING_NOTIFICATION_WINDOW_MS
}

const hasLocalBroadcastEvidence = (tx: Transaction) =>
  (tx.spentOutpoints?.length ?? 0) > 0
  || Boolean(tx.balanceBefore)
  || Boolean(tx.expectedBalanceAfter)

const isDroppedLocalPending = (tx: Transaction, coin: Awaited<ReturnType<typeof coinService.getCoins>>[number] | undefined, now = Date.now()) => {
  if (tx.type !== 'outgoing' || tx.status !== 'pending') return false
  // A UTXO row with recorded inputs was created only after the native signer
  // produced a concrete transaction. Deterministic broadcast rejections are
  // rolled back immediately in sendTransaction, so a surviving row here is a
  // successful or transport-uncertain broadcast. Absence from one history
  // snapshot is not proof that it failed: slow/stalled chains and Kaspa's
  // sender history can omit a valid transaction long after the recipient has
  // already seen it. Keep the honest pending state until authoritative remote
  // history reconciles it as pending or confirmed.
  if (hasLocalBroadcastEvidence(tx) || coinModuleRegistry.descriptor(tx.coinId)?.capabilities.includes('assets')) return false
  const createdAtMs = Date.parse(tx.createdAt)
  if (!Number.isFinite(createdAtMs)) return true
  const graceMs = tx.broadcastUncertain || walletEngineRegistry.isAccount(coin) || walletEngineRegistry.isPrivacy(coin)
    ? LONG_LOCAL_PENDING_GRACE_MS
    : LOCAL_PENDING_GRACE_MS
  return now - createdAtMs >= graceMs
}

export const pendingOutgoingBlocksSend = (
  tx: Transaction,
  coin: Awaited<ReturnType<typeof coinService.getCoins>>[number] | undefined,
  now = Date.now(),
) => {
  if (tx.type !== 'outgoing' || tx.status !== 'pending') return false
  // The generic UTXO send path excludes these exact reserved inputs when
  // selecting coins. Other proven outputs can still fund another transaction.
  // Account engines and pending rows with unknown inputs retain their guard.
  if (coin && canUseUnreservedUtxos(tx, walletEngineRegistry.get(coin).id)) {
    return false
  }
  if (walletEngineRegistry.isPrivacy(coin) && !tx.balanceBefore && !tx.expectedBalanceAfter) return false
  const createdAtMs = Date.parse(tx.createdAt)
  if (!Number.isFinite(createdAtMs)) return true
  const graceMs = tx.broadcastUncertain || walletEngineRegistry.isAccount(coin)
    ? LONG_LOCAL_PENDING_GRACE_MS
    : LOCAL_PENDING_GRACE_MS
  return now - createdAtMs < graceMs
}

const isStaleUnverifiedConfirmedUtxo = (
  tx: Transaction,
  coin: Awaited<ReturnType<typeof coinService.getCoins>>[number] | undefined,
) =>
  walletEngineRegistry.isUtxo(coin)
  && tx.status === 'confirmed'
  && !Number.isFinite(Number(tx.blockHeight))
  && Number(tx.confirmations ?? 0) <= 1

const markDroppedLocalPending = (tx: Transaction): Transaction => ({
  ...tx,
  status: 'failed',
  confirmations: 0,
})

export const activeSpentOutpointsForCoin = (coinId: string, transactions: Transaction[]) => {
  const now = Date.now()
  const byOutpoint = new Map<string, { txid: string; vout: number }>()
  for (const tx of transactions) {
    if (tx.coinId !== coinId || tx.type !== 'outgoing' || tx.status === 'failed') continue
    const createdAtMs = Date.parse(tx.createdAt)
    const lockMs = tx.broadcastUncertain ? LONG_LOCAL_PENDING_GRACE_MS : SPENT_OUTPOINT_LOCK_MS
    if (Number.isFinite(createdAtMs) && now - createdAtMs >= lockMs) continue
    for (const outpoint of tx.spentOutpoints ?? []) {
      if (!outpoint.txid || !Number.isInteger(outpoint.vout) || outpoint.vout < 0) continue
      byOutpoint.set(`${outpoint.txid.toLowerCase()}:${outpoint.vout}`, { txid: outpoint.txid.toLowerCase(), vout: outpoint.vout })
    }
  }
  return Array.from(byOutpoint.values())
}

const normalizeStoredTransaction = (tx: Transaction): Transaction => {
  if (tx.coinId === 'qubic') return normalizeQubicTransaction(tx)
  // Releases before 0.1.7 incorrectly converted locally-broadcast UTXO rows
  // to `failed` after a ten-minute history miss. Deterministic send failures
  // never reach storage (the prepared row is removed in the catch path), so a
  // failed outgoing row that still owns concrete spent outpoints is precisely
  // one of those false auto-failures and can be repaired safely on load.
  const repaired = tx.type === 'outgoing'
    && tx.status === 'failed'
    && hasLocalBroadcastEvidence(tx)
    ? { ...tx, status: 'pending' as const, confirmations: 0 }
    : tx
  if (!isEpicSyntheticTxHash(repaired.coinId, repaired.txHash)) return repaired
  const txHash = privacyTxHash(repaired.coinId, repaired.txHash, [
    repaired.blockHeight ?? '',
    repaired.amount,
    repaired.type,
    repaired.spent ? 'spent' : 'unspent',
    repaired.fee ?? '',
    repaired.from ?? '',
    repaired.to ?? '',
  ])
  return {
    ...repaired,
    id: `${repaired.coinId}-${txHash}`,
    txHash,
  }
}

const dedupeTransactions = (transactions: Transaction[]) => {
  return sortTransactions(dedupeTransactionsByIdentity(transactions))
}

const readStoredTransactions = () =>
  dedupeTransactions([
    ...readRawStoredTransactions().map(normalizeStoredTransaction),
    ...reservedOutgoingTransactions().map(normalizeStoredTransaction),
  ])

const stillSameWallet = (expectedScope?: string, expectedMnemonic?: string) =>
  (!expectedScope || walletService.getWalletStorageScope() === expectedScope)
  && (!expectedMnemonic || walletService.getSessionMnemonic() === expectedMnemonic)

const getPrivacyHistorySnapshot = async (coin: Coin, mnemonic: string, timeoutMs: number) => {
  if ((coin.id === 'zano' || coin.id === 'epic' || coin.id === 'monero') && privacyWalletService.getNativeReadiness(coin.id as PrivacyCoin) !== 'ready') {
    const cached = await privacyWalletService.getCachedSnapshot(coin.id as PrivacyCoin, mnemonic).catch(() => null)
    if (coin.id === 'zano') {
      const live = await withTimeout(
        privacyWalletService.getSnapshot('zano', mnemonic),
        Math.max(timeoutMs, ZANO_PRIVACY_HISTORY_TIMEOUT_MS),
      ).catch(() => null)
      if (live?.ok && live.transactions?.length) return live
      if (cached?.transactions?.length) {
        coinDebugLog(coin.id, 'privacy.history.cachedSnapshot.fallback', {
          txCount: cached.transactions.length,
          balance: cached.balance,
          spendable: cached.spendable,
          nativeReadiness: privacyWalletService.getNativeReadiness(coin.id as PrivacyCoin),
        })
        return cached
      }
      if (live?.ok) return live
    } else if (cached?.transactions?.length) {
      coinDebugLog(coin.id, 'privacy.history.cachedSnapshot', {
        txCount: cached.transactions.length,
        balance: cached.balance,
        spendable: cached.spendable,
        nativeReadiness: privacyWalletService.getNativeReadiness(coin.id as PrivacyCoin),
      })
      return cached
    }
  }
  return withTimeout(
    privacyWalletService.getSnapshot(coin.id as PrivacyCoin, mnemonic),
    timeoutMs,
  )
}

const sideloadPrivacyHistory = async (
  coins: Awaited<ReturnType<typeof coinService.getCoins>>,
  mnemonic: string,
  options: { silent?: boolean; startup?: boolean; expectedScope?: string } = {},
) => {
  if (privacyHistorySideloadInFlight) return
  const privacyCoins = coins.filter((coin) => coin.walletEngine === 'zano-light' || coin.walletEngine === 'epic-light' || coin.walletEngine === 'monero-light')
  if (privacyCoins.length === 0) return
  const expectedScope = options.expectedScope ?? walletService.getWalletStorageScope()

  privacyHistorySideloadInFlight = true
  try {
    await Promise.all(privacyCoins.map(async (coin) => {
      try {
        const snapshot = await getPrivacyHistorySnapshot(coin, mnemonic, PRIVACY_HISTORY_SIDELOAD_TIMEOUT_MS)
        if (!snapshot.ok) return
        if (!stillSameWallet(expectedScope, mnemonic)) return
        const tipHeight = await privacyNetworkTipHeight(coin.id, snapshot)
        await useTransactionStore.getState().mergePrivacyTransactions(
          coin.id,
          snapshot.transactions ?? [],
          coin.satsPerCoin ?? 100_000_000,
          { ...options, tipHeight, expectedMnemonic: mnemonic, expectedScope },
        )
      } catch {
        // Zano/Epic recovery can legitimately take longer than normal paged history.
      }
    }))
  } finally {
    privacyHistorySideloadInFlight = false
  }
}

export const useTransactionStore = create<TransactionStore>((set, get) => ({
  transactions: readStoredTransactions(),
  loading: false,
  allHistoryLoaded: false,
  allHistoryLoading: false,
  loadedPages: {},
  pageItemCounts: {},
  pageCoinItemCounts: {},
  pageSize: DEFAULT_PAGE_SIZE,
  sending: false,
  lastSentAt: null,
  notifiedTxHashes: readNotifiedTxHashes(),
  pendingNotification: null,
  historyPrimed: readStoredTransactions().length > 0 || readNotifiedTxHashes().size > 0,

  loadTransactions: async (options = {}) => {
    const expectedScope = walletService.getWalletStorageScope()
    const expectedMnemonic = walletService.getSessionMnemonic() ?? undefined
    const page = Math.max(1, Math.floor(options.page ?? 1))
    const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? get().pageSize ?? DEFAULT_PAGE_SIZE), 50))
    const historyOffset = (page - 1) * pageSize
    const pageKey = `${pageSize}:${page}`
    const onlyCoinIds = Array.from(new Set((options.onlyCoinIds ?? []).filter(Boolean)))
    const onlyCoinIdSet = onlyCoinIds.length > 0 ? new Set(onlyCoinIds) : null
    const targetedHistoryRefresh = onlyCoinIdSet !== null
    const isBackfill = options.backfill === true
    if (!options.force && !targetedHistoryRefresh && get().loadedPages[pageKey]) {
      const state = get()
      return {
        pageLoaded: true,
        pageKey,
        pageItemCount: state.pageItemCounts[pageKey] ?? 0,
        pageCoinItemCounts: state.pageCoinItemCounts[pageKey] ?? {},
      }
    }
    const showLoading = options.silent !== true

    const prevState = get()
    const prevTransactions = prevState.transactions.length > 0 ? prevState.transactions : readStoredTransactions()
    quaiDebugLog('tx.load.start', {
      page,
      pageSize,
      historyOffset,
      force: options.force === true,
      silent: options.silent === true,
      startup: options.startup === true,
      skipBalanceRefresh: options.skipBalanceRefresh === true,
      skipIncomingBalanceDelta: options.skipIncomingBalanceDelta === true,
      backfill: options.backfill === true,
      onlyCoinIds,
      previousQuai: summarizeQuaiTxs(prevTransactions),
      previousRaptoreum: summarizeRaptoreumTxs(prevTransactions),
    })
    if (showLoading) set({ loading: true })

    const coins = await coinService.getCoins()
    const historyCoins = onlyCoinIdSet
      ? coins.filter((coin) => onlyCoinIdSet.has(coin.id))
      : coins
    const coinById = new Map(coins.map((coin) => [coin.id, coin]))
    let remote: Transaction[]
    let remoteLoaded = false
    const historyVerifiedCoins = new Set<string>()
    try {
      const { items, snapshot } = await walletSnapshotService.fetchHistoryChunked(historyCoins, pageSize, historyOffset, {
        utxoOverlay: options.utxoOverlay !== false,
        chunkSize: 1,
        timeoutMs: 20_000,
      })
      const quaiItem = items.find((item) => item.coin === 'quai')
      const quaiSnapshot = snapshot.coins.quai
      const pearlItem = items.find((item) => item.coin === 'pearl')
      const pearlSnapshot = snapshot.coins.pearl
      const raptoreumItem = items.find((item) => item.coin === 'raptoreum')
      const raptoreumSnapshot = snapshot.coins.raptoreum
      quaiDebugLog('tx.history.snapshot', {
        page,
        itemAddresses: quaiItem?.addresses,
        historyAddresses: Object.keys(quaiSnapshot?.histories ?? {}),
        histories: Object.fromEntries(Object.entries(quaiSnapshot?.histories ?? {}).map(([address, history]) => [
          address,
          history
            ? {
                txids: history.txids?.slice(0, 8),
                deltaCount: history.deltas?.length ?? 0,
                firstDeltas: history.deltas?.slice(0, 8),
                mempoolCount: history.mempool?.length ?? 0,
                txCount: history.transactions?.length ?? 0,
              }
            : null,
        ])),
        errors: quaiSnapshot?.errors,
      })
      if (pearlItem || pearlSnapshot) {
        coinDebugLog('pearl', 'tx.history.snapshot', {
          page,
          itemAddresses: pearlItem?.addresses,
          historyAddresses: Object.keys(pearlSnapshot?.histories ?? {}),
          histories: Object.fromEntries(Object.entries(pearlSnapshot?.histories ?? {}).map(([address, history]) => [
            address,
            history
              ? {
                  txids: history.txids?.slice(0, 8),
                  deltaCount: history.deltas?.length ?? 0,
                  firstDeltas: history.deltas?.slice(0, 8),
                  mempoolCount: history.mempool?.length ?? 0,
                  txCount: history.transactions?.length ?? 0,
                }
              : null,
          ])),
          errors: pearlSnapshot?.errors,
        })
      }
      if (raptoreumItem || raptoreumSnapshot) {
        coinDebugLog('raptoreum', 'tx.history.snapshot', {
          page,
          itemAddresses: raptoreumItem?.addresses,
          historyAddresses: Object.keys(raptoreumSnapshot?.histories ?? {}),
          histories: Object.fromEntries(Object.entries(raptoreumSnapshot?.histories ?? {}).map(([address, history]) => [
            address,
            history
              ? {
                  txids: history.txids?.slice(0, 8),
                  deltaCount: history.deltas?.length ?? 0,
                  firstDeltas: history.deltas?.slice(0, 8),
                  mempoolCount: history.mempool?.length ?? 0,
                  txCount: history.transactions?.length ?? 0,
                }
              : null,
          ])),
          errors: raptoreumSnapshot?.errors,
        })
      }
      if (!stillSameWallet(expectedScope, expectedMnemonic)) {
        if (showLoading) set({ loading: false })
        return { pageLoaded: false, pageKey, pageItemCount: 0, pageCoinItemCounts: {} }
      }
      remote = items.flatMap((item) => {
        const coin = coinById.get(item.coin)
        const coinSnapshot = snapshot.coins[item.coin]
        if (!coin || !coinSnapshot) return []
        const historyAddresses = Object.keys(coinSnapshot.histories ?? {})
        const addresses = Array.from(new Set([
          ...(item.addresses.length > 0 ? item.addresses : []),
          ...historyAddresses,
        ]))
        if (
          page === 1
          && addresses.length > 0
          && historyAddresses.length > 0
          && historyAddresses.every((address) => {
            const history = coinSnapshot.histories?.[address]
            return Boolean(history && !history.partial)
          })
          && addresses.some((address) => historyHasRows(coinSnapshot.histories?.[address]))
        ) {
          historyVerifiedCoins.add(item.coin)
        }
        return historyAddresses.flatMap((address) => {
          const history = coinSnapshot.histories?.[address]
          if (!history) return []
          return mapHistoryResponseToTransactions(
            history,
            coin.id,
            address,
            coin.satsPerCoin ?? 100_000_000,
            addresses,
            coinSnapshot.network?.blocks,
          )
        })
      })
      if (page === 1) {
        const privacyMnemonic = walletService.getSessionMnemonic()
        if (privacyMnemonic && options.skipPrivacy !== true) {
          void sideloadPrivacyHistory(historyCoins, privacyMnemonic, {
            silent: options.silent === true || options.startup === true,
            startup: options.startup === true,
            expectedScope,
          })
        }
        if (privacyMnemonic && !options.startup && options.silent !== true && options.skipPrivacy !== true) {
          const privacyResults = await Promise.all(
            historyCoins
              .filter((coin) => coin.walletEngine === 'zano-light' || coin.walletEngine === 'epic-light' || coin.walletEngine === 'monero-light')
              .map(async (coin) => {
                try {
                  const snapshot = await getPrivacyHistorySnapshot(coin, privacyMnemonic, PRIVACY_HISTORY_TIMEOUT_MS)
                  const satsPerCoin = coin.satsPerCoin ?? 100_000_000
                  const tipHeight = await privacyNetworkTipHeight(coin.id, snapshot)
                  return (snapshot.transactions ?? [])
                    .map((tx) => privacyTransferToTransaction(coin.id, tx, satsPerCoin, { tipHeight }))
                    .filter((tx): tx is Transaction => Boolean(tx))
                } catch {
                  return [] as Transaction[]
                }
              }),
          )
          if (stillSameWallet(expectedScope, privacyMnemonic)) {
            remote.push(...privacyResults.flat())
          }
        }
        if (!options.startup) {
          const mempoolResults = await Promise.all(
            items.flatMap((item) => {
              const coin = coinById.get(item.coin)
              if (!coin || !walletEngineRegistry.isUtxo(coin)) return []
              return item.addresses.map((address) =>
                coinApiService.getAddressMempool(coin.id, address)
                  .then((mempool) => mempool.pending.map((tx) => mempoolPendingToTransaction(coin.id, tx)))
                  .catch(() => [] as Transaction[]),
              )
            }),
          )
          remote.push(...mempoolResults.flat())
        }
      }
      remoteLoaded = true
    } catch (error) {
      quaiDebugLogError('tx.history.error', error, { page, pageSize, historyOffset })
      remote = []
    }
    if (!stillSameWallet(expectedScope, expectedMnemonic)) {
      if (showLoading) set({ loading: false })
      return { pageLoaded: false, pageKey, pageItemCount: 0, pageCoinItemCounts: {} }
    }

    const remotePageTransactions = remoteLoaded ? dedupeTransactions(remote) : []
    const remoteQuaiTransactions = summarizeQuaiTxs(remotePageTransactions)
    quaiDebugLog('tx.history.mapped', {
      page,
      remoteLoaded,
      remoteQuaiCount: remoteQuaiTransactions.length,
      remoteQuai: remoteQuaiTransactions,
    })
    if (remotePageTransactions.some((tx) => tx.coinId === 'pearl') || onlyCoinIdSet?.has('pearl')) {
      const remotePearlTransactions = summarizePearlTxs(remotePageTransactions)
      coinDebugLog('pearl', 'tx.history.mapped', {
        page,
        remoteLoaded,
        remotePearlCount: remotePearlTransactions.length,
        remotePearl: remotePearlTransactions,
      })
    }
    if (remotePageTransactions.some((tx) => tx.coinId === 'raptoreum') || onlyCoinIdSet?.has('raptoreum')) {
      const remoteRaptoreumTransactions = summarizeRaptoreumTxs(remotePageTransactions)
      coinDebugLog('raptoreum', 'tx.history.mapped', {
        page,
        remoteLoaded,
        remoteRaptoreumCount: remoteRaptoreumTransactions.length,
        remoteRaptoreum: remoteRaptoreumTransactions,
      })
    }
    for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
      if (!remotePageTransactions.some((tx) => tx.coinId === coinId) && !onlyCoinIdSet?.has(coinId)) continue
      const remoteCoinTransactions = summarizeDebugUtxoTxs(remotePageTransactions, coinId)
      coinDebugLog(coinId, 'tx.history.mapped', {
        page,
        remoteLoaded,
        remoteCoinCount: remoteCoinTransactions.length,
        remoteCoin: remoteCoinTransactions,
      })
    }
    const remotePageItemCount = remotePageTransactions.length
    const remoteOldestTimeByCoin = new Map<string, number>()
    for (const tx of remotePageTransactions) {
      const createdAtMs = Date.parse(tx.createdAt)
      if (!Number.isFinite(createdAtMs)) continue
      const previous = remoteOldestTimeByCoin.get(tx.coinId)
      if (previous === undefined || createdAtMs < previous) remoteOldestTimeByCoin.set(tx.coinId, createdAtMs)
    }
    const remotePageCoinItemCounts = remotePageTransactions.reduce<Record<string, number>>((counts, tx) => {
      counts[tx.coinId] = (counts[tx.coinId] ?? 0) + 1
      return counts
    }, {})

    // Index previous transactions by hash so we can:
    //   1. Preserve our own outgoing tx data (type/amount/to/fee) the wallet
    //      recorded at send-time. The server-side history may report only
    //      the change output until its indexer resolves the spent inputs,
    //      which would otherwise flip our send to a "+change" incoming entry.
    //   2. Keep the original `createdAt` only while both sides are pending.
    //      Once the chain reports a block time, ordering should use that
    //      canonical timestamp.
    const prevByHash = new Map(prevTransactions.map((tx) => [txKey(tx), tx]))

    const reconcileRemoteTx = (tx: Transaction, prev: Transaction | undefined) => {
      if (!prev) return tx
      // We trust our own outgoing record over a remote that disagrees —
      // the wallet is the only place that knows what the user typed in.
      const trustLocalOutgoing = prev.type === 'outgoing'
      return {
        ...tx,
        type: trustLocalOutgoing ? 'outgoing' : tx.type,
        amount: trustLocalOutgoing ? prev.amount : tx.amount,
        to: trustLocalOutgoing ? prev.to ?? tx.to : tx.to,
        from: trustLocalOutgoing ? prev.from ?? tx.from : tx.from,
        internal: prev.internal ?? tx.internal,
        fee: confirmedAccountTransactionFee(prev, tx)
          ?? (trustLocalOutgoing ? prev.fee ?? tx.fee : tx.fee ?? prev.fee),
        spentOutpoints: prev.spentOutpoints ?? tx.spentOutpoints,
        balanceBefore: prev.balanceBefore ?? tx.balanceBefore,
        expectedBalanceAfter: prev.expectedBalanceAfter ?? tx.expectedBalanceAfter,
        broadcastUncertain: tx.status === 'confirmed' ? false : prev.broadcastUncertain,
        // Keep the FIRST time we ever saw this tx. Adopting the block time on
        // confirmation yanked freshly-received rows down the list (the
        // "jumping"/transient-duplicate effect); the first-seen time keeps them
        // anchored where the user first saw them.
        createdAt: prev.createdAt ?? tx.createdAt,
        blockHeight: tx.blockHeight ?? prev.blockHeight,
      } as Transaction
    }

    // Local-only pending sends that haven't propagated to the chain yet.
    // If a pending send is no longer reported by the chain/mempool after the
    // grace window, treat it as dropped instead of keeping a fake pending row
    // and locking the coin forever.
    const remoteHashes = new Set(remote.map((tx) => txKey(tx)))
    const canPruneDroppedPending = remoteLoaded && page === 1 && !options.startup
    const now = Date.now()
    const shouldPruneStaleRemoteHistory = (tx: Transaction) => {
      if (!remoteLoaded || page !== 1 || options.startup) return false
      if (remoteHashes.has(txKey(tx))) return false
      if (!historyVerifiedCoins.has(tx.coinId)) return false
      if (tx.type === 'outgoing') return false
      if (isFreshIncomingNotification(tx, now)) return false
      const oldestRemote = remoteOldestTimeByCoin.get(tx.coinId)
      if (oldestRemote === undefined) return true
      const createdAtMs = Date.parse(tx.createdAt)
      return Number.isFinite(createdAtMs) && createdAtMs >= oldestRemote
    }
    const mergeRemoteHistory = (baseTransactions: Transaction[]) => {
      const baseByHash = new Map(baseTransactions.map((tx) => [txKey(tx), tx]))
      const reconciled = remote.map((tx) =>
        reconcileRemoteTx(tx, baseByHash.get(txKey(tx)) ?? prevByHash.get(txKey(tx))),
      )
      const localOnly = baseTransactions.flatMap((tx) => {
        if (remoteHashes.has(txKey(tx))) return []
        if (shouldPruneStaleRemoteHistory(tx)) return []
        if (canPruneDroppedPending && isStaleUnverifiedConfirmedUtxo(tx, coinById.get(tx.coinId))) return []
        if (!canPruneDroppedPending || tx.type !== 'outgoing' || tx.status !== 'pending') return [tx]
        if (!isDroppedLocalPending(tx, coinById.get(tx.coinId), now)) return [tx]
        return [markDroppedLocalPending(tx)]
      })
      return dedupeTransactions([...localOnly, ...reconciled])
    }

    const latestForMerge = get().transactions.length > 0 ? get().transactions : prevTransactions
    const merged = mergeRemoteHistory(latestForMerge)

    // Detect freshly-arrived incoming transactions and fire a notification for
    // the newest one. We use a per-session "seen" set so we only notify once
    // per tx hash. A successful startup/silent page-1 history read primes the
    // session even when the wallet has zero rows; otherwise the first real
    // incoming tx into an empty wallet would be misclassified as startup data.
    const seen = new Set([...readNotifiedTxHashes(), ...get().notifiedTxHashes])
    const historyAlreadyPrimed = prevState.historyPrimed || prevTransactions.length > 0 || seen.size > 0
    const firstRun = !historyAlreadyPrimed && (options.startup === true || options.silent === true)
    let toast: TxNotification | null = null
    if (firstRun || options.startup || page !== 1 || isBackfill) {
      for (const tx of merged) if (tx.type === 'incoming') seen.add(txKey(tx))
    } else if (options.silent) {
      // Silent refreshes keep the UI current but do not consume or show
      // incoming notifications; the foreground poll will handle fresh txs.
    } else {
      const notifyNow = Date.now()
      const newIncoming = claimFreshIncomingNotifications(merged, seen, { coinById, now: notifyNow })
      if (newIncoming.length > 0) {
        set({ notifiedTxHashes: seen })
        saveMergedNotifiedTxHashes(seen)
      }
      if (newIncoming.length > 0) {
        const tx = newIncoming[0]
        const coin = coins.find((c) => c.id === tx.coinId)
        toast = {
          id: `${tx.txHash}-${tx.status}`,
          kind: tx.status === 'confirmed' ? 'received-confirmed' : 'received',
          coinTicker: coin?.ticker ?? tx.coinId,
          amount: tx.amount,
        }
      }
    }
    const incomingDeltaNow = Date.now()
    const canApplyIncomingBalanceDelta = !firstRun && !options.startup && page === 1 && !options.skipIncomingBalanceDelta
    const newIncomingBalanceDeltaTransactions = !canApplyIncomingBalanceDelta
      ? []
      : merged.filter((tx) =>
        tx.type === 'incoming'
        && !tx.spent
        && !prevByHash.has(txKey(tx))
        && (!isBackfill || isFreshIncomingNotification(tx, incomingDeltaNow))
        && (
          walletEngineRegistry.isUtxo(coinById.get(tx.coinId))
          || walletEngineRegistry.isAccount(coinById.get(tx.coinId))
          || walletEngineRegistry.isPrivacy(coinById.get(tx.coinId))
        )
      )
    quaiDebugLog('tx.incomingDelta.detected', {
      canApplyIncomingBalanceDelta,
      mergedQuai: summarizeQuaiTxs(merged),
      newIncomingQuai: summarizeQuaiTxs(newIncomingBalanceDeltaTransactions),
    })
    if (merged.some((tx) => tx.coinId === 'pearl') || newIncomingBalanceDeltaTransactions.some((tx) => tx.coinId === 'pearl')) {
      coinDebugLog('pearl', 'tx.incomingDelta.detected', {
        canApplyIncomingBalanceDelta,
        mergedPearl: summarizePearlTxs(merged),
        newIncomingPearl: summarizePearlTxs(newIncomingBalanceDeltaTransactions),
      })
    }
    if (merged.some((tx) => tx.coinId === 'raptoreum') || newIncomingBalanceDeltaTransactions.some((tx) => tx.coinId === 'raptoreum')) {
      coinDebugLog('raptoreum', 'tx.incomingDelta.detected', {
        canApplyIncomingBalanceDelta,
        mergedRaptoreum: summarizeRaptoreumTxs(merged),
        newIncomingRaptoreum: summarizeRaptoreumTxs(newIncomingBalanceDeltaTransactions),
      })
    }
    for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
      if (!merged.some((tx) => tx.coinId === coinId) && !newIncomingBalanceDeltaTransactions.some((tx) => tx.coinId === coinId)) continue
      coinDebugLog(coinId, 'tx.incomingDelta.detected', {
        canApplyIncomingBalanceDelta,
        mergedCoin: summarizeDebugUtxoTxs(merged, coinId),
        newIncomingCoin: summarizeDebugUtxoTxs(newIncomingBalanceDeltaTransactions, coinId),
      })
    }
    const hasNewIncomingLocalLedgerTransactions = newIncomingBalanceDeltaTransactions.some((tx) => {
      const coin = coinById.get(tx.coinId)
      return walletEngineRegistry.isAccount(coin) || walletEngineRegistry.isPrivacy(coin)
    })
    const hasNewIncomingBalanceTransactions = newIncomingBalanceDeltaTransactions.some((tx) => {
      const coin = coinById.get(tx.coinId)
      return walletEngineRegistry.isUtxo(coin) || walletEngineRegistry.isAccount(coin)
    })
    const balancesNeedRefresh =
      prevState.transactions.length > 0 && txSignature(prevState.transactions) !== txSignature(merged)
    const shouldRefreshBalancesAfterHistory =
      !isBackfill && (hasNewIncomingBalanceTransactions || (balancesNeedRefresh && !hasNewIncomingLocalLedgerTransactions))
    const pageTrackingBase = {
      loadedPages: get().loadedPages,
      pageItemCounts: get().pageItemCounts,
      pageCoinItemCounts: get().pageCoinItemCounts,
    }
    const incomingImmediateBalanceDeltaTransactions = newIncomingBalanceDeltaTransactions.filter((tx) => {
      const coin = coinById.get(tx.coinId)
      return walletEngineRegistry.isUtxo(coin) || walletEngineRegistry.isAccount(coin)
    },
    )
    if (incomingImmediateBalanceDeltaTransactions.length > 0) {
      useCoinStore.getState().recordFreshIncomingTransactions(incomingImmediateBalanceDeltaTransactions)
    }
    const hasOnlyUtxoIncomingImmediateBalanceDelta = incomingImmediateBalanceDeltaTransactions.length > 0
      && incomingImmediateBalanceDeltaTransactions.every((tx) =>
        shouldRefreshUtxoBalanceBeforeHistoryCommit(coinById.get(tx.coinId)),
      )

    const shouldRefreshBalancesBeforeHistoryCommit =
      !options.skipBalanceRefresh && shouldRefreshBalancesAfterHistory && hasOnlyUtxoIncomingImmediateBalanceDelta
    if (shouldRefreshBalancesBeforeHistoryCommit) {
      useCoinStore.getState().recordFreshIncomingTransactions(newIncomingBalanceDeltaTransactions)
      const refreshCoinIds = Array.from(new Set(incomingImmediateBalanceDeltaTransactions.map((tx) => tx.coinId)))
      quaiDebugLog('tx.balanceRefresh.beforeCommit.start', {
        refreshCoinIds,
        incomingImmediateQuai: summarizeQuaiTxs(incomingImmediateBalanceDeltaTransactions),
      })
      if (refreshCoinIds.includes('raptoreum')) {
        coinDebugLog('raptoreum', 'tx.balanceRefresh.beforeCommit.start', {
          refreshCoinIds,
          incomingImmediateRaptoreum: summarizeRaptoreumTxs(incomingImmediateBalanceDeltaTransactions),
        })
      }
      for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
        if (!refreshCoinIds.includes(coinId)) continue
        coinDebugLog(coinId, 'tx.balanceRefresh.beforeCommit.start', {
          refreshCoinIds,
          incomingImmediateCoin: summarizeDebugUtxoTxs(incomingImmediateBalanceDeltaTransactions, coinId),
        })
      }
      coinApiService.invalidateCoinCache()
      await useCoinStore.getState().loadCoins({
        forceBalances: true,
        onlyCoinIds: refreshCoinIds,
        skipHistoryRefresh: true,
        skipIncomingHistoryFetch: true,
      })
      quaiDebugLog('tx.balanceRefresh.beforeCommit.done', {
        refreshCoinIds,
        storeQuai: useCoinStore.getState().coins
          .filter((coin) => coin.id === 'quai')
          .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
      })
      if (refreshCoinIds.includes('raptoreum')) {
        coinDebugLog('raptoreum', 'tx.balanceRefresh.beforeCommit.done', {
          refreshCoinIds,
          storeRaptoreum: useCoinStore.getState().coins
            .filter((coin) => coin.id === 'raptoreum')
            .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
        })
      }
      for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
        if (!refreshCoinIds.includes(coinId)) continue
        coinDebugLog(coinId, 'tx.balanceRefresh.beforeCommit.done', {
          refreshCoinIds,
          storeCoin: useCoinStore.getState().coins
            .filter((coin) => coin.id === coinId)
            .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
        })
      }
      if (!stillSameWallet(expectedScope, expectedMnemonic)) {
        if (showLoading) set({ loading: false })
        return { pageLoaded: false, pageKey, pageItemCount: 0, pageCoinItemCounts: {} }
      }
    }
    const pageTracking = remoteLoaded && !targetedHistoryRefresh
      ? {
        loadedPages: { ...pageTrackingBase.loadedPages, [pageKey]: true },
        pageItemCounts: { ...pageTrackingBase.pageItemCounts, [pageKey]: remotePageItemCount },
        pageCoinItemCounts: { ...pageTrackingBase.pageCoinItemCounts, [pageKey]: remotePageCoinItemCounts },
      }
      : {}

    set({
      transactions: merged,
      ...(showLoading ? { loading: false } : {}),
      ...pageTracking,
      pageSize,
      notifiedTxHashes: seen,
      ...(remoteLoaded && page === 1 && !isBackfill && !targetedHistoryRefresh ? { historyPrimed: true } : {}),
    })
    quaiDebugLog('tx.store.commit', {
      page,
      remoteLoaded,
      shouldRefreshBalancesBeforeHistoryCommit,
      shouldRefreshBalancesAfterHistory,
      storedQuai: summarizeQuaiTxs(merged),
    })
    if (merged.some((tx) => tx.coinId === 'pearl') || newIncomingBalanceDeltaTransactions.some((tx) => tx.coinId === 'pearl')) {
      coinDebugLog('pearl', 'tx.store.commit', {
        page,
        remoteLoaded,
        shouldRefreshBalancesBeforeHistoryCommit,
        shouldRefreshBalancesAfterHistory,
        storedPearl: summarizePearlTxs(merged),
      })
    }
    if (merged.some((tx) => tx.coinId === 'raptoreum') || newIncomingBalanceDeltaTransactions.some((tx) => tx.coinId === 'raptoreum')) {
      coinDebugLog('raptoreum', 'tx.store.commit', {
        page,
        remoteLoaded,
        shouldRefreshBalancesBeforeHistoryCommit,
        shouldRefreshBalancesAfterHistory,
        storedRaptoreum: summarizeRaptoreumTxs(merged),
      })
    }
    for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
      if (!merged.some((tx) => tx.coinId === coinId) && !newIncomingBalanceDeltaTransactions.some((tx) => tx.coinId === coinId)) continue
      coinDebugLog(coinId, 'tx.store.commit', {
        page,
        remoteLoaded,
        shouldRefreshBalancesBeforeHistoryCommit,
        shouldRefreshBalancesAfterHistory,
        storedCoin: summarizeDebugUtxoTxs(merged, coinId),
      })
    }
    saveStoredTransactions(merged)
    saveMergedNotifiedTxHashes(seen)
    useCoinStore.getState().syncPendingOutgoingReservations(merged)
    if (!shouldRefreshBalancesBeforeHistoryCommit) {
      useCoinStore.getState().recordFreshIncomingTransactions(newIncomingBalanceDeltaTransactions)
    }
    if (shouldRefreshBalancesAfterHistory && !shouldRefreshBalancesBeforeHistoryCommit) {
      coinApiService.invalidateCoinCache()
    }
    if (toast) {
      quaiDebugLog('tx.toast.emit', {
        toast,
        isQuai: toast.coinTicker === 'QUAI' || toast.coinTicker.toLowerCase() === 'quai',
      })
      const emit = () => set({ pendingNotification: toast ?? get().pendingNotification })
      if (options.deferNotification) globalThis.setTimeout(emit, 0)
      else emit()
    }
    if (!shouldRefreshBalancesBeforeHistoryCommit && !options.skipBalanceRefresh && shouldRefreshBalancesAfterHistory) {
      const refreshCoinIds = Array.from(new Set(newIncomingBalanceDeltaTransactions.map((tx) => tx.coinId)))
      quaiDebugLog('tx.balanceRefresh.afterCommit.start', {
        refreshCoinIds,
        newIncomingQuai: summarizeQuaiTxs(newIncomingBalanceDeltaTransactions),
      })
      if (refreshCoinIds.includes('raptoreum')) {
        coinDebugLog('raptoreum', 'tx.balanceRefresh.afterCommit.start', {
          refreshCoinIds,
          newIncomingRaptoreum: summarizeRaptoreumTxs(newIncomingBalanceDeltaTransactions),
        })
      }
      for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
        if (!refreshCoinIds.includes(coinId)) continue
        coinDebugLog(coinId, 'tx.balanceRefresh.afterCommit.start', {
          refreshCoinIds,
          newIncomingCoin: summarizeDebugUtxoTxs(newIncomingBalanceDeltaTransactions, coinId),
        })
      }
      await useCoinStore.getState().loadCoins({
        forceBalances: true,
        onlyCoinIds: refreshCoinIds,
        skipHistoryRefresh: true,
        skipIncomingHistoryFetch: true,
      })
      quaiDebugLog('tx.balanceRefresh.afterCommit.done', {
        refreshCoinIds,
        storeQuai: useCoinStore.getState().coins
          .filter((coin) => coin.id === 'quai')
          .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
      })
      if (refreshCoinIds.includes('raptoreum')) {
        coinDebugLog('raptoreum', 'tx.balanceRefresh.afterCommit.done', {
          refreshCoinIds,
          storeRaptoreum: useCoinStore.getState().coins
            .filter((coin) => coin.id === 'raptoreum')
            .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
        })
      }
      for (const coinId of UTXO_INCOMING_DEBUG_COIN_IDS) {
        if (!refreshCoinIds.includes(coinId)) continue
        coinDebugLog(coinId, 'tx.balanceRefresh.afterCommit.done', {
          refreshCoinIds,
          storeCoin: useCoinStore.getState().coins
            .filter((coin) => coin.id === coinId)
            .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
        })
      }
    }
    if (options.startup && page === 1) {
      window.setTimeout(() => {
        void get().loadTransactions({ page: 1, pageSize, force: true, silent: true })
      }, STARTUP_SIDELOAD_DELAY_MS)
    }
    if (remoteLoaded && page === 1 && !targetedHistoryRefresh && options.skipAllHistorySideload !== true) {
      window.setTimeout(() => {
        void get().loadAllTransactions({
          pageSize: HISTORY_SIDELOAD_PAGE_SIZE,
          silent: true,
          expectedScope,
          expectedMnemonic,
        })
      }, 0)
    }
    return {
      pageLoaded: remoteLoaded,
      pageKey,
      pageItemCount: remoteLoaded ? remotePageItemCount : 0,
      pageCoinItemCounts: remoteLoaded ? remotePageCoinItemCounts : {},
    }
  },

  loadAllTransactions: async (options = {}) => {
    const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? HISTORY_SIDELOAD_PAGE_SIZE), 50))
    const expectedScope = options.expectedScope ?? walletService.getWalletStorageScope()
    const expectedMnemonic = options.expectedMnemonic ?? walletService.getSessionMnemonic() ?? undefined

    if (!options.force && get().allHistoryLoaded) return
    if (allHistorySideloadInFlight) return allHistorySideloadInFlight

    allHistorySideloadInFlight = (async () => {
      let completed = false
      if (stillSameWallet(expectedScope, expectedMnemonic)) {
        set({
          allHistoryLoading: true,
          ...(options.force ? { allHistoryLoaded: false } : {}),
        })
      }
      try {
        for (let page = 1; page <= MAX_HISTORY_SIDELOAD_PAGES; page += 1) {
          if (!stillSameWallet(expectedScope, expectedMnemonic)) return
          const result = await get().loadTransactions({
            page,
            pageSize,
            force: options.force === true,
            silent: true,
            skipBalanceRefresh: true,
            backfill: true,
            skipPrivacy: true,
            skipAllHistorySideload: true,
          })
          if (!stillSameWallet(expectedScope, expectedMnemonic)) return
          if (!result.pageLoaded) return
          if (result.pageItemCount < pageSize) {
            completed = true
            return
          }
        }
      } finally {
        if (stillSameWallet(expectedScope, expectedMnemonic)) {
          set({
            allHistoryLoading: false,
            allHistoryLoaded: completed,
          })
        }
        allHistorySideloadInFlight = null
      }
    })()

    return allHistorySideloadInFlight
  },

  mergePrivacyTransactions: async (coinId, rawTransactions, satsPerCoin, options = {}) => {
    if (!stillSameWallet(options.expectedScope, options.expectedMnemonic)) return
    const tipHeight = options.tipHeight ?? await privacyNetworkTipHeight(coinId, { transactions: rawTransactions })
    const mappedIncoming = rawTransactions
      .map((tx) => privacyTransferToTransaction(coinId, tx, satsPerCoin, { tipHeight }))
      .filter((tx): tx is Transaction => Boolean(tx))
    const incomingPendingReconciliation = coinId === 'zano'
      ? await reconcileZanoPendingOutgoing(mappedIncoming, new Set<string>(), tipHeight)
      : { transactions: mappedIncoming, checkedCount: 0, updatedCount: 0, confirmedCount: 0 }
    const incoming = incomingPendingReconciliation.transactions
    const incomingKeys = new Set(incoming.map((tx) => txKey(tx)))
    const prevState = get()
    const prevTransactions = prevState.transactions.length > 0 ? prevState.transactions : readStoredTransactions()
    const zanoForeignAssetHashes = new Set<string>()
    if (coinId === 'zano') {
      for (const raw of rawTransactions) {
        const tx = raw as { tx_hash?: unknown; height?: number } & PrivacySubtransfers
        if (typeof tx?.tx_hash === 'string' && /^[a-f\d]{64}$/i.test(tx.tx_hash)
          && Number(tx.height) > 0 && isZanoForeignAssetTransfer(tx)) {
          zanoForeignAssetHashes.add(normalizedTransactionHash(tx.tx_hash, coinId))
        }
      }
    }
    const prevNativeTransactions = zanoForeignAssetHashes.size
      ? prevTransactions.filter(tx => tx.coinId !== 'zano' || tx.balanceBefore !== undefined
        || !zanoForeignAssetHashes.has(normalizedTransactionHash(tx.txHash, coinId)))
      : prevTransactions
    const previousPendingReconciliation = coinId === 'zano'
      ? await reconcileZanoPendingOutgoing(prevNativeTransactions, incomingKeys, tipHeight)
      : { transactions: prevNativeTransactions, checkedCount: 0, updatedCount: 0, confirmedCount: 0 }
    const zanoPendingReconciliation = {
      transactions: previousPendingReconciliation.transactions,
      checkedCount: incomingPendingReconciliation.checkedCount + previousPendingReconciliation.checkedCount,
      updatedCount: incomingPendingReconciliation.updatedCount + previousPendingReconciliation.updatedCount,
      confirmedCount: incomingPendingReconciliation.confirmedCount + previousPendingReconciliation.confirmedCount,
    }
    if (!stillSameWallet(options.expectedScope, options.expectedMnemonic)) return
    const epicPendingReconciliation = coinId === 'epic'
      ? reconcileEpicPendingDuplicates(zanoPendingReconciliation.transactions, incoming)
      : { transactions: zanoPendingReconciliation.transactions, removedCount: 0 }
    const reconciledPrevTransactions = epicPendingReconciliation.transactions
    if (coinId === 'zano' || coinId === 'epic') {
      coinDebugLog(coinId, 'tx.privacy.merge.start', {
        rawCount: rawTransactions.length,
        mappedCount: incoming.length,
        tipHeight,
        pendingStatusChecked: zanoPendingReconciliation.checkedCount,
        pendingStatusUpdated: zanoPendingReconciliation.updatedCount,
        pendingStatusConfirmed: zanoPendingReconciliation.confirmedCount,
        epicPendingDuplicatesRemoved: epicPendingReconciliation.removedCount,
        options: {
          silent: options.silent === true,
          startup: options.startup === true,
          primeNotifications: options.primeNotifications === true,
        },
        mapped: incoming.slice(0, 20).map(summarizeTxForDebug),
      })
    }
    if (incoming.length === 0 && zanoPendingReconciliation.updatedCount === 0
      && prevNativeTransactions.length === prevTransactions.length) return

    const coins = await coinService.getCoins()
    if (!stillSameWallet(options.expectedScope, options.expectedMnemonic)) return
    const coinById = new Map(coins.map((coin) => [coin.id, coin]))
    const prevSyntheticKeys = new Set(
      reconciledPrevTransactions
        .map(privacySyntheticMatchKey)
        .filter((key): key is string => Boolean(key)),
    )
    const incomingSyntheticKeys = new Set(
      incoming
        .map(privacySyntheticMatchKey)
        .filter((key): key is string => Boolean(key)),
    )
    const now = Date.now()
    const prevTransactionsForMerge = coinId === 'epic'
      ? reconciledPrevTransactions.filter((tx) => {
        if (tx.coinId !== coinId) return true
        if (incomingKeys.has(txKey(tx))) return false
        if (tx.type === 'outgoing') {
          if (tx.status !== 'pending') return true
          const createdAtMs = Date.parse(tx.createdAt)
          return Number.isFinite(createdAtMs) && now - createdAtMs < LONG_LOCAL_PENDING_GRACE_MS
        }
        const createdAtMs = Date.parse(tx.createdAt)
        return tx.status === 'pending'
          && Number.isFinite(createdAtMs)
          && now - createdAtMs < LONG_LOCAL_PENDING_GRACE_MS
      })
      : (incomingSyntheticKeys.size > 0
        ? reconciledPrevTransactions.filter((tx) => {
          if (tx.coinId !== 'epic') return true
          const syntheticKey = privacySyntheticMatchKey(tx)
          return !syntheticKey || !incomingSyntheticKeys.has(syntheticKey)
        })
        : reconciledPrevTransactions)
    const prevByHash = new Map(prevTransactionsForMerge.map((tx) => [txKey(tx), tx]))
    const wasAlreadyKnown = (tx: Transaction) => {
      const syntheticKey = privacySyntheticMatchKey(tx)
      return prevByHash.has(txKey(tx)) || Boolean(syntheticKey && prevSyntheticKeys.has(syntheticKey))
    }
    const reconciled = incoming.map((tx) => {
      const prev = prevByHash.get(txKey(tx))
      if (!prev) return tx
      const trustLocalOutgoing = prev.type === 'outgoing' && (coinId !== 'zano' || prev.balanceBefore !== undefined)
      return {
        ...tx,
        type: trustLocalOutgoing ? 'outgoing' : tx.type,
        amount: trustLocalOutgoing ? prev.amount : tx.amount,
        to: trustLocalOutgoing ? prev.to ?? tx.to : tx.to,
        from: trustLocalOutgoing ? prev.from ?? tx.from : tx.from,
        internal: prev.internal ?? tx.internal,
        fee: confirmedAccountTransactionFee(prev, tx)
          ?? (trustLocalOutgoing ? prev.fee ?? tx.fee : tx.fee ?? prev.fee),
        spentOutpoints: prev.spentOutpoints ?? tx.spentOutpoints,
        balanceBefore: prev.balanceBefore ?? tx.balanceBefore,
        expectedBalanceAfter: prev.expectedBalanceAfter ?? tx.expectedBalanceAfter,
        createdAt: prev.createdAt ?? tx.createdAt,
        blockHeight: tx.blockHeight ?? prev.blockHeight,
      } as Transaction
    })
    const merged = dedupeTransactions([
      ...prevTransactionsForMerge.filter((tx) => !incomingKeys.has(txKey(tx))),
      ...reconciled,
    ])
    if (coinId === 'zano' || coinId === 'epic') {
      coinDebugLog(coinId, 'tx.privacy.merge.result', {
        prevCount: prevTransactions.length,
        incomingCount: incoming.length,
        mergedCount: merged.length,
        prevSyntheticKeys: [...prevSyntheticKeys].slice(0, 20),
        incomingSyntheticKeys: [...incomingSyntheticKeys].slice(0, 20),
        reconciled: reconciled.slice(0, 20).map(summarizeTxForDebug),
        coinTransactions: merged.filter((tx) => tx.coinId === coinId).slice(0, 30).map(summarizeTxForDebug),
      })
    }

    const seen = new Set([...readNotifiedTxHashes(), ...get().notifiedTxHashes])
    const firstRun = prevTransactions.length === 0 && seen.size === 0
    const makePrivacyIncomingToast = (tx: Transaction): TxNotification => {
      const coin = coinById.get(tx.coinId)
      return {
        id: `${tx.txHash}-${tx.status}`,
        kind: tx.status === 'confirmed' ? 'received-confirmed' : 'received',
        coinTicker: coin?.ticker ?? tx.coinId,
        amount: tx.amount,
      }
    }
    const claimPrivacyIncomingToast = (
      candidates: Transaction[],
      allowAlreadyKnownFresh = false,
    ): TxNotification | null => {
      const newIncoming = claimFreshIncomingNotifications(candidates, seen, {
        coinById,
        includePrivacy: true,
        now: Date.now(),
        wasAlreadyKnown,
        allowAlreadyKnownFresh,
      })
      return newIncoming.length > 0 ? makePrivacyIncomingToast(newIncoming[0]) : null
    }

    if (txSignature(prevTransactions) === txSignature(merged)) {
      void persistPrivacyOutgoingTransactionsToCache(coinId, merged, options.expectedMnemonic, 'merge-unchanged')
      if (firstRun || options.startup || options.primeNotifications) {
        const beforeSize = seen.size
        for (const tx of merged) if (tx.type === 'incoming') seen.add(txKey(tx))
        if (seen.size !== beforeSize) {
          set({ notifiedTxHashes: seen })
          saveMergedNotifiedTxHashes(seen)
        }
      } else {
        const toast = claimPrivacyIncomingToast(merged, true)
        if (toast) {
          coinDebugLog(coinId, 'tx.privacy.toast.emit', {
            toast,
            silent: options.silent === true,
            signatureUnchanged: true,
          })
          set({ notifiedTxHashes: seen })
          saveMergedNotifiedTxHashes(seen)
          const emit = () => set({ pendingNotification: toast ?? get().pendingNotification })
          if (options.deferNotification) globalThis.setTimeout(emit, 0)
          else emit()
        }
      }
      return
    }

    let toast: TxNotification | null = null
    if (firstRun || options.startup || options.primeNotifications) {
      for (const tx of merged) if (tx.type === 'incoming') seen.add(txKey(tx))
    } else if (options.silent) {
      // Privacy snapshots are often refreshed in the background; if that first
      // sees a fresh incoming tx, notify now before the saved history makes it
      // look "already known" to the next foreground pass.
      toast = claimPrivacyIncomingToast(reconciled, true)
    } else {
      toast = claimPrivacyIncomingToast(merged)
    }

    set({
      transactions: merged,
      notifiedTxHashes: seen,
    })
    saveStoredTransactions(merged)
    saveMergedNotifiedTxHashes(seen)
    useCoinStore.getState().syncPendingOutgoingReservations(merged)
    void persistPrivacyOutgoingTransactionsToCache(coinId, merged, options.expectedMnemonic, 'merge-updated')
    if (toast) {
      coinDebugLog(coinId, 'tx.privacy.toast.emit', {
        toast,
        silent: options.silent === true,
        signatureUnchanged: false,
      })
      const emit = () => set({ pendingNotification: toast ?? get().pendingNotification })
      if (options.deferNotification) globalThis.setTimeout(emit, 0)
      else emit()
    }
  },

  mergeSyntheticTransactions: async (incoming, options = {}) => {
    const normalized = incoming.filter((tx) => tx?.coinId && tx?.txHash)
    if (normalized.length === 0) return
    if (!stillSameWallet(options.expectedScope, options.expectedMnemonic)) return

    const coins = await coinService.getCoins()
    if (!stillSameWallet(options.expectedScope, options.expectedMnemonic)) return
    const coinById = new Map(coins.map((coin) => [coin.id, coin]))
    const prevState = get()
    const prevTransactions = prevState.transactions.length > 0 ? prevState.transactions : readStoredTransactions()
    const prevByHash = new Map(prevTransactions.map((tx) => [txKey(tx), tx]))
    const reconciled = normalized.map((tx) => {
      const prev = prevByHash.get(txKey(tx))
      if (!prev) return tx
      const trustLocalOutgoing = prev.type === 'outgoing'
      return {
        ...tx,
        type: trustLocalOutgoing ? 'outgoing' : tx.type,
        amount: trustLocalOutgoing ? prev.amount : tx.amount,
        to: trustLocalOutgoing ? prev.to ?? tx.to : tx.to,
        from: trustLocalOutgoing ? prev.from ?? tx.from : tx.from,
        internal: prev.internal ?? tx.internal,
        fee: confirmedAccountTransactionFee(prev, tx)
          ?? (trustLocalOutgoing ? prev.fee ?? tx.fee : tx.fee ?? prev.fee),
        spentOutpoints: prev.spentOutpoints ?? tx.spentOutpoints,
        balanceBefore: prev.balanceBefore ?? tx.balanceBefore,
        expectedBalanceAfter: prev.expectedBalanceAfter ?? tx.expectedBalanceAfter,
        createdAt: prev.createdAt ?? tx.createdAt,
        blockHeight: tx.blockHeight ?? prev.blockHeight,
      } as Transaction
    })
    const incomingKeys = new Set(normalized.map((tx) => txKey(tx)))
    const merged = dedupeTransactions([
      ...prevTransactions.filter((tx) => !incomingKeys.has(txKey(tx))),
      ...reconciled,
    ])

    const seen = new Set([...readNotifiedTxHashes(), ...get().notifiedTxHashes])
    const firstRun = prevTransactions.length === 0 && seen.size === 0
    if (txSignature(prevTransactions) === txSignature(merged)) {
      if (firstRun || options.startup) {
        const beforeSize = seen.size
        for (const tx of merged) if (tx.type === 'incoming') seen.add(txKey(tx))
        if (seen.size !== beforeSize) {
          set({ notifiedTxHashes: seen })
          saveMergedNotifiedTxHashes(seen)
        }
      }
      return
    }

    let toast: TxNotification | null = null
    if (firstRun || options.startup) {
      for (const tx of merged) if (tx.type === 'incoming') seen.add(txKey(tx))
    } else if (options.silent) {
      // Silent privacy refreshes must not consume notification hashes.
      // A later foreground poll can still notify for fresh transactions.
    } else {
      const notifyNow = Date.now()
      const newIncoming = claimFreshIncomingNotifications(reconciled, seen, {
        coinById,
        includePrivacy: true,
        now: notifyNow,
      })
      if (newIncoming.length > 0) {
        const tx = newIncoming[0]
        const coin = coins.find((c) => c.id === tx.coinId)
        toast = {
          id: `${tx.txHash}-${tx.status}`,
          kind: tx.status === 'confirmed' ? 'received-confirmed' : 'received',
          coinTicker: coin?.ticker ?? tx.coinId,
          amount: tx.amount,
        }
      }
    }
    set({
      transactions: merged,
      notifiedTxHashes: seen,
    })
    saveStoredTransactions(merged)
    saveMergedNotifiedTxHashes(seen)
    useCoinStore.getState().syncPendingOutgoingReservations(merged)
    if (toast) set({ pendingNotification: toast ?? get().pendingNotification })
  },

  clearNotification: () => set({ pendingNotification: null }),

  resetTransactions: () => {
    const emptySeen = new Set<string>()
    allHistorySideloadInFlight = null
    privacyHistorySideloadInFlight = false
    notificationKeysInFlight.clear()
    zanoPendingStatusCache.clear()
    set({
      transactions: [],
      allHistoryLoaded: false,
      allHistoryLoading: false,
      loadedPages: {},
      pageItemCounts: {},
      pageCoinItemCounts: {},
      notifiedTxHashes: emptySeen,
      pendingNotification: null,
      lastSentAt: null,
      historyPrimed: false,
    })
    // Wipe EVERY wallet scope, not just the current one. The previous code
    // removed the un-scoped keys (`transactions`, ...) which never exist — the
    // real data lives under `<key>:wf-<hash>`, so a prior seed's transactions
    // survived a restore-over-existing-wallet and could resurface in the new
    // wallet. removeByPrefix clears the unscoped key AND all per-wallet scopes.
    storageService.removeByPrefix(TRANSACTIONS_KEY)
    storageService.removeByPrefix(NOTIFIED_TX_KEY)
    storageService.removeByPrefix(RESERVED_OUTGOING_KEY)
  },

  sendTransaction: async (payload) => {
    if (sendInFlight) throw new Error('A previous send is still in progress')
    // Acquire before the first await: two callers can otherwise both pass.
    sendInFlight = true
    set({ sending: true })
    try {
    const sessionRevision = walletService.getSessionRevision()
    // Privacy engines enforce spendability themselves. Keep only the short
    // local propagation guard so stale cached history cannot lock the wallet.
    const lockCoin = await coinService.getCoinById(payload.coinId)
    if (lockCoin?.status === 'awaiting-network') throw new Error('Coin is awaiting network launch')
    if (get().transactions.some((tx) =>
      tx.coinId === payload.coinId && pendingOutgoingBlocksSend(tx, lockCoin ?? undefined)
    )) {
      throw new Error('pendingOutgoingLocked')
    }
    const last = get().lastSentAt
    if (last && Date.now() - last < SEND_COOLDOWN_MS) {
      const seconds = Math.ceil((SEND_COOLDOWN_MS - (Date.now() - last)) / 1000)
      throw new Error(`Please wait ${seconds}s before sending again (previous transaction is still propagating)`)
    }

      const { coinId, to, amount, mnemonic } = payload
      const assertCurrentSendWallet = () => {
        if (walletService.getSessionRevision() !== sessionRevision || walletService.getSessionMnemonic() !== mnemonic) {
          throw new Error('Wallet session changed; inspect transaction status before any further send')
        }
      }
      let balanceBeforeSend = useCoinStore.getState().coins.find((coin) => coin.id === coinId)?.balance

      const coinMeta = (await coinService.getCoinById(coinId)) ?? null
      if (walletService.getSessionRevision() !== sessionRevision) throw new Error('Wallet session changed')
      if (coinMeta?.walletEngine === 'plugin') {
        if (walletService.getSessionMnemonic() !== mnemonic || pluginReadiness.get(coinId) !== 'ready') {
          throw new Error('Coin module balance or wallet session is not ready')
        }
      }
      const savedBalanceBeforeSend = coinMeta?.balance
      if (
        (!balanceBeforeSend || Number.parseFloat(balanceBeforeSend) <= 0)
        && savedBalanceBeforeSend
        && Number.parseFloat(savedBalanceBeforeSend) > 0
      ) {
        balanceBeforeSend = savedBalanceBeforeSend
      }
      if (coinMeta?.walletEngine === 'zano-light' || coinMeta?.walletEngine === 'epic-light' || coinMeta?.walletEngine === 'monero-light') {
        const storeCoinBeforePrivacySend = useCoinStore.getState().coins.find((coin) => coin.id === coinId)
        const nativeReadinessBeforeSend = privacyWalletService.getNativeReadiness(coinId as PrivacyCoin)
        // Zano and Epic own their authoritative spend-readiness checks.  The
        // renderer readiness flag is only a UI hint and can lag a usable local
        // wallet after unlock/restore, so it must not prevent the native send
        // call from running.
        const nativeSendChecksReadiness = coinId === 'zano' || coinId === 'epic'
        coinDebugLog(coinId, 'send.privacy.start', {
          amount,
          fee: payload.fee,
          to,
          balanceBeforeSend,
          coinMeta: {
            balance: coinMeta.balance,
            spendableBalance: coinMeta.spendableBalance,
            status: coinMeta.status,
          },
          storeCoin: storeCoinBeforePrivacySend,
          nativeReadiness: nativeReadinessBeforeSend,
          nativeSendChecksReadiness,
        })
        if (nativeReadinessBeforeSend !== 'ready' && !nativeSendChecksReadiness) {
          const coinLabel = coinId === 'zano' ? 'Zano' : 'Epic'
          coinDebugLog(coinId, 'send.privacy.blockedNativeNotReady', {
            nativeReadiness: nativeReadinessBeforeSend,
            balanceBeforeSend,
            storeCoin: storeCoinBeforePrivacySend,
          })
          throw new Error(`${coinLabel} wallet is still preparing local spend data. Please wait until ${coinLabel} becomes active.`)
        }
        const nativeSendStartedAt = Date.now()
        const slowSendTimers = [
          setTimeout(() => {
            coinDebugLog(coinId, 'send.privacy.nativeCall.stillRunning', {
              elapsedMs: Date.now() - nativeSendStartedAt,
              nativeReadiness: privacyWalletService.getNativeReadiness(coinId as PrivacyCoin),
              balanceBeforeSend,
              storeCoin: useCoinStore.getState().coins.find((coin) => coin.id === coinId),
            })
          }, 15_000),
          setTimeout(() => {
            coinDebugLog(coinId, 'send.privacy.nativeCall.stillRunning', {
              elapsedMs: Date.now() - nativeSendStartedAt,
              nativeReadiness: privacyWalletService.getNativeReadiness(coinId as PrivacyCoin),
              balanceBeforeSend,
              storeCoin: useCoinStore.getState().coins.find((coin) => coin.id === coinId),
            })
          }, 45_000),
        ]
        let result: Awaited<ReturnType<typeof privacyWalletService.send>>
        try {
          coinDebugLog(coinId, 'send.privacy.nativeCall.start', {
            nativeReadiness: privacyWalletService.getNativeReadiness(coinId as PrivacyCoin),
            balanceBeforeSend,
          })
          result = await privacyWalletService.send(coinId as PrivacyCoin, mnemonic, to, amount, payload.fee, payload.comment, payload.sendMax === true)
          coinDebugLog(coinId, 'send.privacy.nativeCall.done', {
            durationMs: Date.now() - nativeSendStartedAt,
            nativeReadiness: privacyWalletService.getNativeReadiness(coinId as PrivacyCoin),
            result: {
              txid: result.txid,
              amount: result.amount,
              fee: result.fee,
              code: result.code,
              balance: result.balance,
              spendable: result.spendable,
            },
          })
        } catch (error) {
          coinDebugLog(coinId, 'send.privacy.nativeCall.error', {
            durationMs: Date.now() - nativeSendStartedAt,
            nativeReadiness: privacyWalletService.getNativeReadiness(coinId as PrivacyCoin),
            error: error instanceof Error ? error.message : String(error),
          })
          throw error
        } finally {
          slowSendTimers.forEach((timer) => clearTimeout(timer))
        }
        if (!result.txid) throw new Error('Local wallet engine did not return a transaction id')
        const fromAddress = walletService.getWalletAddresses()[coinId]
        const actualAmount = result.amount || amount
        const actualFee = result.fee ?? payload.fee
        const internal = Boolean(fromAddress && to && to.trim() === fromAddress.trim())
        let expectedBalanceAfter: string | undefined
        if (balanceBeforeSend) {
          const decimals = decimalsForSatsPerCoin(coinMeta.satsPerCoin ?? 100_000_000)
          const beforeUnits = toBaseUnits(balanceBeforeSend, decimals)
          const deltaUnits = (internal ? 0n : toBaseUnits(actualAmount, decimals)) + toBaseUnits(actualFee ?? '0', decimals)
          expectedBalanceAfter = fromBaseUnits(beforeUnits > deltaUnits ? beforeUnits - deltaUnits : 0n, decimals)
        }
        const tx: Transaction = {
          id: `${coinId}-${result.txid}`,
          coinId,
          type: 'outgoing',
          amount: actualAmount,
          fee: actualFee,
          status: 'pending',
          txHash: result.txid,
          from: fromAddress,
          to,
          internal,
          createdAt: new Date().toISOString(),
          confirmations: 0,
          balanceBefore: balanceBeforeSend,
          expectedBalanceAfter,
        }
        const nextTransactions = dedupeTransactions([tx, ...get().transactions])
        set({ transactions: nextTransactions, lastSentAt: Date.now() })
        saveStoredTransactions(nextTransactions)
        await persistPrivacyOutgoingTransactionsToCache(coinId, nextTransactions, mnemonic, 'send-saved-pending', fromAddress)
        await useCoinStore.getState().applyTransactionBalanceDelta(tx)
        coinDebugLog(coinId, 'send.privacy.savedPending', {
          tx: summarizeTxForDebug(tx),
          result: {
            txid: result.txid,
            amount: result.amount,
            fee: result.fee,
            code: result.code,
            balance: result.balance,
            spendable: result.spendable,
          },
          coinTransactions: nextTransactions.filter((item) => item.coinId === coinId).slice(0, 20).map(summarizeTxForDebug),
          storeCoin: useCoinStore.getState().coins.find((coin) => coin.id === coinId),
          nativeReadiness: privacyWalletService.getNativeReadiness(coinId as PrivacyCoin),
        })
        setTimeout(() => {
          void (async () => {
            await get().loadTransactions({ force: true, silent: true })
            await useCoinStore.getState().loadCoins({ forceBalances: true, onlyCoinIds: [coinId] })
          })()
        }, 3_000)
        return tx
      }

      if (coinMeta?.walletEngine === 'quai-account') {
        const fromAddress = walletService.getWalletAddresses()[coinId]
        if (!fromAddress) throw new Error(`Address for ${coinId} not derived yet вЂ” reopen the wallet`)
        const visibleQuaiBeforeSend = useCoinStore.getState().coins.find((coin) => coin.id === coinId)
        const visibleBalanceBeforeSend = visibleQuaiBeforeSend?.balance
        const visibleSpendableBeforeSend = visibleQuaiBeforeSend?.spendableBalance
        let forceOutgoingExpectedBalance = false
        let provisionalFee = payload.fee
        const provisionalFeePromise = !provisionalFee && !payload.sendMax
          ? withTimeout(quaiWalletService.estimateFee(coinId, { force: true }), 1_500).catch((error) => {
              quaiDebugLogError('send.quai.provisionalFee.error', error, { from: fromAddress })
              return null
            })
          : Promise.resolve(null)
        try {
          const [freshBalance, estimatedFee] = await Promise.all([
            coinApiService.getBalance(coinId, fromAddress),
            provisionalFeePromise,
          ])
          if (!provisionalFee && estimatedFee?.coin) provisionalFee = estimatedFee.coin
          const decimals = decimalsForSatsPerCoin(coinMeta?.satsPerCoin ?? 100_000_000)
          const rawFreshUnits = atomicAmountToBigInt(freshBalance.balance_spendable ?? freshBalance.balance)
          const freshUnits = rawFreshUnits > 0n ? rawFreshUnits : 0n
          if (freshUnits > 0n) {
            const visibleUnits = visibleBalanceBeforeSend ? toBaseUnits(visibleBalanceBeforeSend, decimals) : 0n
            const hiddenIncomingUnits = visibleUnits > 0n && freshUnits > visibleUnits
              ? freshUnits - visibleUnits
              : 0n
            balanceBeforeSend = hiddenIncomingUnits > 0n
              ? fromBaseUnits(visibleUnits, decimals)
              : fromBaseUnits(freshUnits, decimals)
            forceOutgoingExpectedBalance = true
          }
          quaiDebugLog('send.quai.balanceBefore.fresh', {
            from: fromAddress,
            balanceBeforeSend,
            forceOutgoingExpectedBalance,
            visibleBalanceBeforeSend,
            freshBalance: {
              balance: freshBalance.balance,
              spendable: freshBalance.balance_spendable,
              pendingIncoming: freshBalance.pendingIncoming,
              pendingOutgoing: freshBalance.pendingOutgoing,
              pendingTxids: freshBalance.pendingTxids,
              pendingOutgoingTxids: freshBalance.pendingOutgoingTxids,
            },
          })
        } catch (error) {
          quaiDebugLogError('send.quai.balanceBefore.error', error, {
            from: fromAddress,
            fallbackBalanceBeforeSend: balanceBeforeSend,
          })
        }
        assertCurrentSendWallet()
        quaiDebugLog('send.quai.start', {
          from: fromAddress,
          to,
          amount,
          fee: payload.fee,
          provisionalFee,
          sendMax: payload.sendMax === true,
          balanceBeforeSend,
          storeQuai: useCoinStore.getState().coins
            .filter((coin) => coin.id === 'quai')
            .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
        })
        let provisionalTx: Transaction | null = null
        let provisionalBalanceApplied = false
        if (!payload.sendMax && balanceBeforeSend) {
          provisionalTx = {
            id: `${coinId}-local-${Date.now()}`,
            coinId,
            type: 'outgoing',
            amount,
            fee: provisionalFee ?? '0',
            status: 'pending',
            txHash: `local-quai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            from: fromAddress,
            to,
            internal: fromAddress.toLowerCase() === to.toLowerCase(),
            createdAt: new Date().toISOString(),
            confirmations: 0,
            balanceBefore: balanceBeforeSend,
          }
          provisionalBalanceApplied = await useCoinStore.getState().applyTransactionBalanceDelta(provisionalTx, {
            forceOutgoingExpectedBalance,
          })
          quaiDebugLog('send.quai.provisionalBalanceApplied', {
            tx: summarizeTxForDebug(provisionalTx),
            applied: provisionalBalanceApplied,
            storeQuai: useCoinStore.getState().coins
              .filter((coin) => coin.id === 'quai')
              .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
          })
        }
        let preparedTx: Transaction | null = null
        let preparedBalanceApplied = false
        const result = await (async () => {
          try {
            return await quaiWalletService.send({
              coinId,
              mnemonic,
              fromAddress,
              toAddress: to,
              amountCoin: amount,
              feeCoin: payload.fee,
          maxFeeCoin: payload.maxFee,
              sendMax: payload.sendMax,
              onPrepared: async (prepared) => {
                assertCurrentSendWallet()
                const tx: Transaction = {
                  id: `${coinId}-${prepared.txid}`,
                  coinId,
                  type: 'outgoing',
                  amount: prepared.amountCoin,
                  fee: prepared.feeCoin,
                  status: 'pending',
                  txHash: prepared.txid,
                  from: fromAddress,
                  to,
                  internal: fromAddress.toLowerCase() === to.toLowerCase(),
                  createdAt: new Date().toISOString(),
                  confirmations: 0,
                  balanceBefore: balanceBeforeSend,
                }
                preparedTx = tx
                quaiDebugLog('send.quai.prepared', {
                  tx: summarizeTxForDebug(tx),
                })
                if (provisionalTx) {
                  useCoinStore.getState().releaseOutgoingReservation(provisionalTx.coinId, provisionalTx.txHash)
                  provisionalTx = null
                }
                const nextTransactions = dedupeTransactions([tx, ...get().transactions])
                set({ transactions: nextTransactions })
                saveStoredTransactions(nextTransactions)
                preparedBalanceApplied = await useCoinStore.getState().applyTransactionBalanceDelta(tx, {
                  forceOutgoingExpectedBalance,
                })
                assertCurrentSendWallet()
                quaiDebugLog('send.quai.preparedBalanceApplied', {
                  tx: summarizeTxForDebug(tx),
                  applied: preparedBalanceApplied,
                  storeQuai: useCoinStore.getState().coins
                    .filter((coin) => coin.id === 'quai')
                    .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
                })
              },
            })
          } catch (error) {
            assertCurrentSendWallet()
            const uncertainPrepared = preparedTx as Transaction | null
            if (uncertainPrepared && error instanceof BroadcastError && error.uncertain) {
              const uncertainTx = { ...uncertainPrepared, broadcastUncertain: true }
              const next = dedupeTransactions([uncertainTx, ...get().transactions])
              saveStoredTransactions(next)
              set({ transactions: next, lastSentAt: Date.now() })
              throw new Error(`Broadcast status is uncertain. The wallet will monitor transaction ${uncertainTx.txHash} before allowing another send.`, { cause: error })
            }
            quaiDebugLogError('send.quai.error', error, {
              preparedTx: preparedTx ? summarizeTxForDebug(preparedTx) : null,
              preparedBalanceApplied,
            })
            if (provisionalTx) {
              useCoinStore.getState().releaseOutgoingReservation(provisionalTx.coinId, provisionalTx.txHash)
              provisionalTx = null
            }
            const failedPreparedTx = preparedTx as Transaction | null
            if (failedPreparedTx) {
              useCoinStore.getState().releaseOutgoingReservation(failedPreparedTx.coinId, failedPreparedTx.txHash)
              const rollbackTransactions = get().transactions.filter((item) => txKey(item) !== txKey(failedPreparedTx))
              set({ transactions: rollbackTransactions })
              saveStoredTransactions(rollbackTransactions)
            }
            if (preparedBalanceApplied || provisionalBalanceApplied) {
              if (visibleBalanceBeforeSend) {
                await useCoinStore.getState().restoreCoinBalance(
                  coinId,
                  visibleBalanceBeforeSend,
                  visibleSpendableBeforeSend,
                ).catch(() => undefined)
              }
              await useCoinStore.getState().loadCoins({ forceBalances: true, onlyCoinIds: [coinId] }).catch(() => undefined)
            }
            throw error
          }
        })()
        assertCurrentSendWallet()
        if (!result.txid) throw new Error('Quai wallet engine did not return a transaction id')
        const preparedTransaction = (preparedTx ?? null) as Transaction | null
        const sentAmount = result.amountCoin ?? preparedTransaction?.amount ?? amount
        const tx: Transaction = preparedTransaction
          ? {
              ...preparedTransaction,
              id: `${coinId}-${result.txid}`,
              amount: sentAmount,
              fee: result.feeCoin ?? preparedTransaction.fee,
              txHash: result.txid,
            }
          : {
              id: `${coinId}-${result.txid}`,
              coinId,
              type: 'outgoing',
              amount: sentAmount,
              fee: result.feeCoin,
              status: 'pending',
              txHash: result.txid,
              from: fromAddress,
              to,
              internal: fromAddress.toLowerCase() === to.toLowerCase(),
              createdAt: new Date().toISOString(),
              confirmations: 0,
              balanceBefore: balanceBeforeSend,
            }
        const currentTransactions = preparedTransaction
          ? get().transactions.filter((item) => txKey(item) !== txKey(preparedTransaction))
          : get().transactions
        const nextTransactions = dedupeTransactions([tx, ...currentTransactions])
        set({ transactions: nextTransactions, lastSentAt: Date.now() })
        saveStoredTransactions(nextTransactions)
        await useCoinStore.getState().applyTransactionBalanceDelta(tx, {
          forceOutgoingExpectedBalance,
        })
        quaiDebugLog('send.quai.sent', {
          tx: summarizeTxForDebug(tx),
          result,
          storeQuai: useCoinStore.getState().coins
            .filter((coin) => coin.id === 'quai')
            .map((coin) => ({ balance: coin.balance, spendableBalance: coin.spendableBalance, status: coin.status })),
        })
        setTimeout(() => {
          void (async () => {
            await get().loadTransactions({ force: true, silent: true })
            await useCoinStore.getState().loadCoins({ forceBalances: true, onlyCoinIds: [coinId] })
          })()
        }, 3_000)
        return tx
      }

      if (coinMeta && usesDedicatedWalletEngine(coinMeta)) {
        const fromAddress = walletService.getWalletAddresses()[coinId]
        if (!fromAddress) throw new Error(`Address for ${coinId} not derived yet - reopen the wallet`)
        const internal = ['altbase-account', 'xgr-account', 'qubic-account'].includes(coinMeta.walletEngine ?? '')
          ? fromAddress.trim().toLowerCase() === to.trim().toLowerCase()
          : fromAddress.trim() === to.trim()
        let checkpoint: Transaction | null = null
        const onPrepared = async (prepared: { txid: string; amountCoin?: string; feeCoin?: string }) => {
          assertCurrentSendWallet()
          const tx: Transaction = {
            id: `${coinId}-${prepared.txid}`, coinId, type: 'outgoing', status: 'pending',
            txHash: prepared.txid, amount: prepared.amountCoin ?? amount, fee: prepared.feeCoin ?? '0',
            from: fromAddress, to, internal, createdAt: new Date().toISOString(),
            confirmations: 0, balanceBefore: balanceBeforeSend,
          }
          const next = dedupeTransactions([tx, ...get().transactions])
          saveStoredTransactions(next)
          checkpoint = tx
          set({ transactions: next })
        }
        const result = await (async () => {
          try {
            return await walletEngineRegistry.get(coinMeta).send({
              coin: coinMeta,
              mnemonic,
              fromAddress,
              toAddress: to,
              amountCoin: amount,
              feeCoin: payload.fee,
              maxFeeCoin: payload.maxFee,
              sendMax: payload.sendMax,
              memo: payload.comment,
              ...(['altbase-account', 'qubic-account', 'xgr-account', 'ckb-cell', 'zcash-utxo', 'nexa-utxo', 'xelis-local', 'mwc-local'].includes(coinMeta.walletEngine ?? '') ? { onPrepared } : {}),
            })
          } catch (error) {
            assertCurrentSendWallet()
            const prepared = checkpoint as Transaction | null
            if (prepared && error instanceof BroadcastError && error.uncertain) {
              const uncertainTx = { ...prepared, broadcastUncertain: true }
              const next = dedupeTransactions([uncertainTx, ...get().transactions])
              saveStoredTransactions(next)
              set({ transactions: next, lastSentAt: Date.now() })
              await useCoinStore.getState().applyTransactionBalanceDelta(uncertainTx)
              throw new Error(`Broadcast status is uncertain. The wallet will monitor transaction ${prepared.txHash} before allowing another send.`, { cause: error })
            }
            if (prepared) {
              const next = get().transactions.filter(tx => txKey(tx) !== txKey(prepared))
              saveStoredTransactions(next); set({ transactions: next })
            }
            throw error
          }
        })()
        if (!result.txid) throw new Error(`${coinMeta.name} wallet engine did not return a transaction id`)
        // A completed broadcast belongs to the initiating wallet. Never add it
        // to a profile selected while the module was responding.
        if (walletService.getSessionRevision() !== sessionRevision || walletService.getSessionMnemonic() !== mnemonic) {
          throw new Error('Wallet session changed; inspect transaction status before any further send')
        }

        const actualAmount = result.amountCoin ?? amount
        const actualFee = result.feeCoin ?? payload.fee ?? '0'
        let expectedBalanceAfter: string | undefined
        if (balanceBeforeSend) {
          const decimals = decimalsForSatsPerCoin(coinMeta.satsPerCoin ?? 100_000_000)
          const beforeUnits = toBaseUnits(balanceBeforeSend, decimals)
          const amountUnits = internal ? 0n : toBaseUnits(actualAmount, decimals)
          const deltaUnits = amountUnits + toBaseUnits(actualFee, decimals)
          expectedBalanceAfter = fromBaseUnits(beforeUnits > deltaUnits ? beforeUnits - deltaUnits : 0n, decimals)
        }
        const tx: Transaction = {
          id: `${coinId}-${result.txid}`,
          coinId,
          type: 'outgoing',
          amount: actualAmount,
          fee: actualFee,
          status: 'pending',
          txHash: result.txid,
          from: fromAddress,
          to,
          internal,
          createdAt: new Date().toISOString(),
          confirmations: 0,
          balanceBefore: balanceBeforeSend,
          expectedBalanceAfter,
        }
        const nextTransactions = dedupeTransactions([tx, ...get().transactions])
        set({ transactions: nextTransactions, lastSentAt: Date.now() })
        saveStoredTransactions(nextTransactions)
        await useCoinStore.getState().applyTransactionBalanceDelta(tx)
        setTimeout(() => {
          void (async () => {
            await get().loadTransactions({ force: true, silent: true, onlyCoinIds: [coinId] })
            await useCoinStore.getState().loadCoins({ forceBalances: true, onlyCoinIds: [coinId] })
          })()
        }, 3_000)
        return tx
      }

      const params = cryptoParamsFor(coinId)
      if (!params) throw new Error(`Coin "${coinId}" has no crypto parameters configured`)

      const fromAddress = walletService.getWalletAddresses()[coinId]
      if (!fromAddress) throw new Error(`Address for ${coinId} not derived yet — reopen the wallet`)

      const satsPerCoin = coinMeta?.satsPerCoin ?? 100_000_000
      const internal = await isWalletAddressVariant(coinId, to, fromAddress, params)

      let preparedTx: Transaction | null = null
      let preparedBalanceApplied = false
      let result: Awaited<ReturnType<typeof coinTxService.send>>
      try {
        result = await coinTxService.send({
          coinId,
          cryptoParams: params,
          satsPerCoin,
          mnemonic,
          fromAddress,
          toAddress: to,
          amountCoin: amount,
          feeCoin: payload.fee,
          maxFeeCoin: payload.maxFee,
          sendMax: payload.sendMax,
          excludeOutpoints: activeSpentOutpointsForCoin(coinId, get().transactions),
          onPrepared: async (prepared) => {
            const tx: Transaction = {
              id: `${coinId}-${prepared.txid}`,
              coinId,
              type: 'outgoing',
              amount: prepared.amountCoin,
              fee: prepared.feeCoin,
              status: 'pending',
              txHash: prepared.txid,
              from: fromAddress,
              to,
              internal,
              createdAt: new Date().toISOString(),
              confirmations: 0,
              spentOutpoints: prepared.spentOutpoints,
              balanceBefore: balanceBeforeSend,
            }
            preparedTx = tx
            const nextTransactions = dedupeTransactions([tx, ...get().transactions])
            set({ transactions: nextTransactions })
            saveStoredTransactions(nextTransactions)
            preparedBalanceApplied = await useCoinStore.getState().applyTransactionBalanceDelta(tx)
          },
        })
      } catch (error) {
        const pendingPrepared = preparedTx as Transaction | null
        if (pendingPrepared && error instanceof UtxoBroadcastError && error.uncertain) {
          const uncertainTx: Transaction = { ...pendingPrepared, broadcastUncertain: true }
          const nextTransactions = dedupeTransactions([
            uncertainTx,
            ...get().transactions.filter((item) => txKey(item) !== txKey(pendingPrepared)),
          ])
          set({ transactions: nextTransactions, lastSentAt: Date.now() })
          saveStoredTransactions(nextTransactions)
          setTimeout(() => {
            void get().loadTransactions({ force: true, silent: true, onlyCoinIds: [coinId] })
          }, 3_000)
          throw new Error(
            `Broadcast status is uncertain. The wallet will monitor transaction ${pendingPrepared.txHash} before allowing another send.`,
            { cause: error },
          )
        }

        if (pendingPrepared) {
          useCoinStore.getState().releaseOutgoingReservation(pendingPrepared.coinId, pendingPrepared.txHash)
          const rollbackTransactions = get().transactions.filter((item) => txKey(item) !== txKey(pendingPrepared))
          set({ transactions: rollbackTransactions })
          saveStoredTransactions(rollbackTransactions)
          if (preparedBalanceApplied && balanceBeforeSend) {
            await useCoinStore.getState().restoreCoinBalance(
              coinId,
              balanceBeforeSend,
              coinMeta?.spendableBalance,
            ).catch(() => undefined)
          }
        }
        throw error
      }

      const sentAmount = result.amountCoin ?? amount
      const preparedTransaction = (preparedTx ?? null) as Transaction | null
      const tx: Transaction = preparedTransaction
        ? {
            ...preparedTransaction,
            id: `${coinId}-${result.txid}`,
            txHash: result.txid,
            amount: sentAmount,
            fee: result.feeCoin,
            broadcastUncertain: false,
          }
        : {
            id: `${coinId}-${result.txid}`,
            coinId,
            type: 'outgoing',
            amount: sentAmount,
            fee: result.feeCoin,
            status: 'pending',
            txHash: result.txid,
            from: fromAddress,
            to,
            internal,
            createdAt: new Date().toISOString(),
            confirmations: 0,
            spentOutpoints: result.spentOutpoints,
            balanceBefore: balanceBeforeSend,
          }

      const nextTransactions = dedupeTransactions([
        tx,
        ...get().transactions.filter((item) => !preparedTransaction || txKey(item) !== txKey(preparedTransaction)),
      ])
      set({
        transactions: nextTransactions,
        lastSentAt: Date.now(),
      })
      saveStoredTransactions(nextTransactions)
      if (!preparedBalanceApplied) await useCoinStore.getState().applyTransactionBalanceDelta(tx)

      // Refresh real history in background — replaces local entry once node sees it
      setTimeout(() => {
        void (async () => {
          await get().loadTransactions({ force: true, silent: true })
          await useCoinStore.getState().loadCoins({ forceBalances: true, onlyCoinIds: [coinId] })
        })()
      }, 3_000)

      return tx
    } finally {
      sendInFlight = false
      set({ sending: false })
    }
  },
}))
