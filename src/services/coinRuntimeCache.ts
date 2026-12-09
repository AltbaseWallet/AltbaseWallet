import type { Coin } from '../types/coin'
import { marketPriceService } from './marketPriceService'

export type CachedCoinRuntime = Pick<
  Coin,
  'id' | 'priceUsd' | 'priceUpdatedAt' | 'balance' | 'balanceVerified' | 'spendableBalance' | 'fiatValue' | 'status' | 'enabled' | 'favorite'
> & Partial<Pick<Coin, 'networkId'>>

export const toCachedCoinRuntime = (coin: Coin): CachedCoinRuntime => ({
  id: coin.id,
  networkId: coin.pinned ? coin.networkId : undefined,
  priceUsd: coin.priceUsd,
  priceUpdatedAt: coin.priceUpdatedAt,
  balance: coin.balance,
  balanceVerified: coin.balanceVerified,
  spendableBalance: coin.spendableBalance,
  fiatValue: coin.fiatValue,
  status: coin.status,
  enabled: coin.enabled,
  favorite: coin.favorite,
})

export const applyCachedCoinRuntime = (base: Coin, stored?: Partial<CachedCoinRuntime>): Coin => {
  const preferences = {
    enabled: base.pinned || (stored?.enabled ?? base.enabled),
    favorite: base.pinned ? base.favorite : stored?.favorite ?? base.favorite,
  }
  if (base.status === 'awaiting-network') return { ...base, ...preferences }
  const runtime = base.pinned && stored?.networkId !== base.networkId ? undefined : stored
  return marketPriceService.apply({
    ...base,
    ...preferences,
    priceUsd: runtime?.priceUsd ?? base.priceUsd,
    priceUpdatedAt: runtime?.priceUpdatedAt ?? base.priceUpdatedAt,
    balance: runtime?.balance ?? base.balance,
    balanceVerified: runtime?.balanceVerified ?? base.balanceVerified,
    spendableBalance: runtime?.spendableBalance ?? base.spendableBalance,
    fiatValue: runtime?.fiatValue ?? base.fiatValue,
    status: runtime?.status === 'awaiting-network' ? base.status : runtime?.status ?? base.status,
  })
}
