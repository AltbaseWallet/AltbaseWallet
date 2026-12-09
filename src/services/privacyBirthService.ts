import { coinApiService } from './coinApiService'
import { storageService } from './storageService'
import { getWalletStorageScope } from './walletScopeService'

export type PrivacyBirthCoin = 'epic' | 'zano' | 'monero'

type WalletOrigin = {
  mode: 'created' | 'restored'
  capturedAt: string
  walletCreatedAt?: string
}

type PrivacyBirthRecord = {
  height: number
  capturedAt: string
  source: 'created-network' | 'first-use-network' | 'altbase-support-floor' | 'creation-date' | 'manual'
}

type PrivacyBirthState = Partial<Record<PrivacyBirthCoin, PrivacyBirthRecord>>
type PrivacyRecoveryState = Partial<Record<PrivacyBirthCoin, boolean>>

const ORIGIN_KEY = 'wallet-origin'
const BIRTH_KEY = 'wallet-privacy-birth'
const RECOVERY_KEY = 'wallet-privacy-recovery'
const SECONDS_PER_DAY = 86_400

const SUPPORT_FLOOR_HEIGHTS: Record<PrivacyBirthCoin, number> = {
  epic: 3_540_000,
  zano: 3_695_000,
  monero: 3_730_000,
}

const BIRTH_SAFETY_BLOCKS: Record<PrivacyBirthCoin, number> = {
  epic: 30,
  zano: 30,
  monero: 30,
}

const scopedKey = (key: string, scope = getWalletStorageScope()) => `${key}:${scope}`

const removeLegacyUnscopedState = () => {
  storageService.remove(BIRTH_KEY)
  storageService.remove(RECOVERY_KEY)
  storageService.remove(ORIGIN_KEY)
}

const readBirthState = (scope = getWalletStorageScope()) => storageService.get<PrivacyBirthState>(scopedKey(BIRTH_KEY, scope), {})
const readRecoveryState = (scope = getWalletStorageScope()) => storageService.get<PrivacyRecoveryState>(scopedKey(RECOVERY_KEY, scope), {})
const readOrigin = (scope = getWalletStorageScope()) => storageService.get<WalletOrigin | null>(scopedKey(ORIGIN_KEY, scope), null)

export const isValidWalletCreationDate = (date: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const timestamp = Date.parse(date)
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= Date.now()
    && new Date(timestamp).toISOString().slice(0, 10) === date
}

const zanoScanTimestamp = (date: string) => {
  if (!isValidWalletCreationDate(date)) throw new Error('Invalid wallet creation date')
  // The chosen calendar day may have started before UTC for this wallet.
  return Math.max(1, Math.floor(Date.parse(date) / 1000) - SECONDS_PER_DAY)
}

const zanoStartForDate = async (date: string) => {
  const timestamp = zanoScanTimestamp(date)
  const height = await coinApiService.getZanoHeightAtTimestamp(timestamp)
  return { height: Math.max(0, height - BIRTH_SAFETY_BLOCKS.zano), timestamp }
}

const pendingZanoAnchors = new Map<string, Promise<{ height?: number; timestamp?: number }>>()

const writeBirthRecord = (coin: PrivacyBirthCoin, record: PrivacyBirthRecord, scope = getWalletStorageScope()) => {
  storageService.set<PrivacyBirthState>(scopedKey(BIRTH_KEY, scope), {
    ...readBirthState(scope),
    [coin]: record,
  })
}

const captureNetworkBirthHeight = async (
  coin: PrivacyBirthCoin,
  source: PrivacyBirthRecord['source'],
  scope = getWalletStorageScope(),
): Promise<number | null> => {
  const origin = readOrigin(scope)
  try {
    const network = await coinApiService.getNetwork(coin)
    const blocks = Number(network.blocks ?? 0)
    if (!Number.isFinite(blocks) || blocks <= 0) return null
    const height = Math.max(SUPPORT_FLOOR_HEIGHTS[coin], Math.floor(blocks) - BIRTH_SAFETY_BLOCKS[coin])
    if (readOrigin(scope)?.capturedAt !== origin?.capturedAt) return null
    const existing = readBirthState(scope)[coin]
    if (coin === 'zano' && existing) return existing.height
    writeBirthRecord(coin, {
      height,
      capturedAt: new Date().toISOString(),
      source,
    }, scope)
    return height
  } catch {
    return null
  }
}

export const privacyBirthService = {
  markCreatedWallet() {
    const scope = getWalletStorageScope()
    removeLegacyUnscopedState()
    storageService.remove(scopedKey(BIRTH_KEY, scope))
    storageService.remove(scopedKey(RECOVERY_KEY, scope))
    storageService.set<WalletOrigin>(scopedKey(ORIGIN_KEY, scope), {
      mode: 'created',
      capturedAt: new Date().toISOString(),
    })
    void captureNetworkBirthHeight('epic', 'created-network', scope)
    void captureNetworkBirthHeight('zano', 'created-network', scope)
    void captureNetworkBirthHeight('monero', 'created-network', scope)
  },

  markRestoredWallet(walletCreatedAt?: string) {
    const scope = getWalletStorageScope()
    if (walletCreatedAt && !isValidWalletCreationDate(walletCreatedAt)) throw new Error('Invalid wallet creation date')
    const previousOrigin = readOrigin(scope)
    const previousZano = readBirthState(scope).zano
    const originalDate = walletCreatedAt || previousOrigin?.walletCreatedAt
      || (previousOrigin?.mode === 'created' ? previousOrigin.capturedAt.slice(0, 10) : undefined)
    removeLegacyUnscopedState()
    storageService.remove(scopedKey(BIRTH_KEY, scope))
    if (!walletCreatedAt && previousZano) writeBirthRecord('zano', previousZano, scope)
    storageService.set<PrivacyRecoveryState>(scopedKey(RECOVERY_KEY, scope), {
      epic: true,
      zano: true,
      monero: true,
    })
    storageService.set<WalletOrigin>(scopedKey(ORIGIN_KEY, scope), {
      mode: 'restored',
      capturedAt: new Date().toISOString(),
      walletCreatedAt: originalDate,
    })
  },

  getZanoRestoreAnchor(): Promise<{ height?: number; timestamp?: number; manual?: boolean }> {
    const scope = getWalletStorageScope()
    const existing = readBirthState(scope).zano
    const origin = readOrigin(scope)
    const date = origin?.walletCreatedAt || (origin?.mode === 'created' ? origin.capturedAt.slice(0, 10) : undefined)
    const timestamp = date && isValidWalletCreationDate(date) ? zanoScanTimestamp(date) : undefined
    if (existing && Number.isSafeInteger(existing.height) && existing.height >= 0
      && (existing.source === 'created-network' || existing.source === 'creation-date' || existing.source === 'manual')) {
      return Promise.resolve(existing.source === 'manual' ? { height: existing.height, manual: true } : { height: existing.height, timestamp })
    }
    if (!date || timestamp === undefined) {
      return Promise.resolve(existing && Number.isSafeInteger(existing.height) && existing.height > 0 ? { height: existing.height } : {})
    }
    const key = `${scope}:${date}`
    const pending = pendingZanoAnchors.get(key)
    if (pending) return pending
    const lookup = zanoStartForDate(date).then(anchor => {
      const current = readOrigin(scope)
      const currentBirth = readBirthState(scope).zano
      if (current?.capturedAt === origin?.capturedAt && current?.walletCreatedAt === origin?.walletCreatedAt
        && (!currentBirth || currentBirth.source === 'first-use-network' || currentBirth.source === 'altbase-support-floor')) {
        writeBirthRecord('zano', { height: anchor.height, capturedAt: new Date().toISOString(), source: 'creation-date' }, scope)
      }
      return anchor
    }).catch(() => ({ timestamp })).finally(() => { pendingZanoAnchors.delete(key) })
    pendingZanoAnchors.set(key, lookup)
    return lookup
  },

  zanoStartForDate,

  async restoreStartHeight(coin: PrivacyBirthCoin) {
    const scope = getWalletStorageScope()
    if (coin === 'zano') {
      const anchor = await this.getZanoRestoreAnchor()
      return anchor.height ?? SUPPORT_FLOOR_HEIGHTS.zano
    }
    const existing = readBirthState(scope)[coin]
    if (existing && Number.isFinite(existing.height) && existing.height > 0) return existing.height

    const origin = storageService.get<WalletOrigin | null>(scopedKey(ORIGIN_KEY, scope), null)
    if (origin?.mode === 'created') {
      const captured = await captureNetworkBirthHeight(coin, 'first-use-network', scope)
      if (captured) return captured
    }

    return SUPPORT_FLOOR_HEIGHTS[coin]
  },

  setManualRestoreStartHeight(coin: PrivacyBirthCoin, height: number, walletCreatedAt?: string) {
    if (!Number.isSafeInteger(height) || height < 0) throw new Error('Invalid restore height')
    const normalized = coin === 'zano' ? height : Math.max(SUPPORT_FLOOR_HEIGHTS[coin], height)
    if (coin === 'zano' && walletCreatedAt) {
      if (!isValidWalletCreationDate(walletCreatedAt)) throw new Error('Invalid wallet creation date')
      const scope = getWalletStorageScope()
      const origin = readOrigin(scope)
      storageService.set<WalletOrigin>(scopedKey(ORIGIN_KEY, scope), {
        mode: origin?.mode ?? 'restored', capturedAt: origin?.capturedAt ?? new Date().toISOString(), walletCreatedAt,
      })
    }
    writeBirthRecord(coin, {
      height: normalized,
      capturedAt: new Date().toISOString(),
      source: walletCreatedAt && coin === 'zano' ? 'creation-date' : 'manual',
    })
    return normalized
  },

  isRecoveryPending(coin: PrivacyBirthCoin) {
    return readRecoveryState()[coin] === true
  },

  markRecoveryComplete(coin: PrivacyBirthCoin) {
    const scope = getWalletStorageScope()
    const next = {
      ...readRecoveryState(scope),
      [coin]: false,
    }
    storageService.set<PrivacyRecoveryState>(scopedKey(RECOVERY_KEY, scope), next)
  },
}
