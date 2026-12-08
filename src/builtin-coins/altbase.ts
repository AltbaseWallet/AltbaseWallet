import { defineCoinModule } from '../coin-modules/types'
import altbaseNetwork from '../../ops/backend/altbaseNetwork.json'

export const ALTBASE_COIN_ID = 'altbase'

export const altbaseCoin = defineCoinModule({
  id: ALTBASE_COIN_ID,
  name: 'Altbase Coin',
  ticker: altbaseNetwork.ticker,
  networkId: `altbase-mainnet:${altbaseNetwork.genesisHash}`,
  walletEngine: 'altbase-account',
  status: 'syncing',
  pinned: true,
  balance: '',
  fiatValue: undefined,
  satsPerCoin: 10 ** altbaseNetwork.decimals,
  supportsMemo: false,
})
