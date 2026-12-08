import type { Coin } from '../types/coin'
export function portfolioValuation(coins: Coin[]) {
  const enabled = coins.filter(c => c.enabled)
  const available = enabled.filter(c => c.status !== 'awaiting-network')
  const unpriced = (enabled.length > 0 && available.length === 0)
    || available.some(c => /^\d+(?:\.\d+)?$/.test(c.balance) && /[1-9]/.test(c.balance) && !(typeof c.priceUsd === 'number' && Number.isFinite(c.priceUsd) && c.priceUsd > 0))
  const total = available.reduce((sum, coin) => sum + (coin.fiatValue ?? 0), 0)
  return { total, unpriced }
}
