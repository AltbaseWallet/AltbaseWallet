import type { Coin, CoinStatus } from '../types/coin'
import type { NativeReadiness } from '../services/privacyWalletTypes'
import { ALTBASE_COIN_ID } from '../builtin-coins/altbase'

export const privacyBalanceDisplay = (coin: Pick<Coin, 'id' | 'status' | 'balance' | 'balanceVerified' | 'recoveryProgress'>, readiness: NativeReadiness) => {
  if (coin.status === 'awaiting-network') return { unverified: true, hideZero: true, status: coin.status }
  if (coin.id === ALTBASE_COIN_ID) {
    const unverified = coin.status !== 'active' || coin.balanceVerified !== true || coin.balance === ''
    return { unverified, hideZero: unverified && Number(coin.balance) === 0, status: coin.status }
  }
  if (['xelis', 'mwc'].includes(coin.id)) {
    const unverified = coin.status !== 'active'
    return { unverified, hideZero: unverified && Number(coin.balance) === 0, status: coin.status }
  }
  if (!['zano', 'epic', 'monero'].includes(coin.id)) {
    const unverified = coin.status !== 'active' || coin.balanceVerified !== true
    return { unverified, hideZero: unverified && Number(coin.balance) === 0, status: coin.status }
  }
  const unverified = readiness !== 'ready' || coin.status !== 'active' || (coin.recoveryProgress?.blocksRemaining ?? 0) > 0
  const status: CoinStatus = coin.status !== 'active' ? coin.status
    : readiness === 'error' ? 'offline'
    : readiness === 'unknown' ? 'preparing'
    : unverified ? 'syncing' : 'active'
  return { unverified, hideZero: unverified && Number(coin.balance) === 0, status }
}
