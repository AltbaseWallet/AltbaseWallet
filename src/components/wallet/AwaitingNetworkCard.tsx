import type { Coin } from '../../types/coin'
import { useT } from '../../utils/i18n'
import { Card } from '../ui/Card'
import { CoinIcon } from './CoinIcon'
import { CoinStatusBadge } from './CoinStatusBadge'

export function AwaitingNetworkCard({ coin, className }: { coin: Coin; className?: string }) {
  const t = useT()
  return (
    <Card className={className}>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <CoinIcon coinId={coin.id} ticker={coin.ticker} className="h-12 w-12" />
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-white">{coin.name}</h1>
            <p className="text-sm text-slate-400">{coin.ticker}</p>
          </div>
        </div>
        <CoinStatusBadge status={coin.status} />
      </div>
      <p className="mt-4 text-sm text-slate-400">{t('networkLaunchPending')}</p>
    </Card>
  )
}
