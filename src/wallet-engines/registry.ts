import { pluginEngine } from './plugin/pluginEngine'
import xelisEngine from '../../modules/xelis/frontend/engine'
import mwcEngine from '../../modules/mwc/frontend/engine'
import zcashEngine from '../../modules/zcash/frontend/engine'
import nexaEngine from '../../modules/nexa/frontend/engine'
import type { Coin } from '../types/coin'
import { coinModuleRegistry } from '../coin-modules'
import { quaiEngine } from './account/quaiEngine'
import { altbaseEngine } from './account/altbaseEngine'
import { xgrEngine } from './account/xgrEngine'
import { qubicEngine } from './account/qubicEngine'
import { ckbEngine } from './cell/ckbEngine'
import { privacyEngine } from './privacy/privacyEngine'
import type { WalletEngine, WalletEngineKind } from './types'
import { pearlEngine } from './utxo/pearlEngine'
import { utxoEngine } from './utxo/utxoEngine'
import { kaspaEngine } from './utxo/kaspaEngine'
import { nonsenseEngine } from './utxo/nonsenseEngine'

const engineForCoin = (coin?: Pick<Coin, 'walletEngine'> | null): WalletEngine => {
  if (coin?.walletEngine === 'plugin') return pluginEngine
  if (coin?.walletEngine === 'xelis-local') return xelisEngine
  if (coin?.walletEngine === 'mwc-local') return mwcEngine
  if (coin?.walletEngine === 'zcash-utxo') return zcashEngine
  if (coin?.walletEngine === 'nexa-utxo') return nexaEngine
  if (coin?.walletEngine === 'quai-account') return quaiEngine
  if (coin?.walletEngine === 'altbase-account') return altbaseEngine
  if (coin?.walletEngine === 'xgr-account') return xgrEngine
  if (coin?.walletEngine === 'qubic-account') return qubicEngine
  if (coin?.walletEngine === 'kaspa-utxo') return kaspaEngine
  if (coin?.walletEngine === 'nonsense-utxo') return nonsenseEngine
  if (coin?.walletEngine === 'ckb-cell') return ckbEngine
  if (coin?.walletEngine === 'pearl-utxo') return pearlEngine
  if (coin?.walletEngine === 'zano-light' || coin?.walletEngine === 'epic-light' || coin?.walletEngine === 'monero-light') return privacyEngine
  return utxoEngine
}

export const walletEngineRegistry = {
  get: engineForCoin,

  moduleFor(coinId: string) {
    return coinModuleRegistry.require(coinId)
  },

  nativeRouteFor(coinId: string) {
    return coinModuleRegistry.require(coinId).nativeRoute
  },

  kindOf(coin?: Pick<Coin, 'walletEngine'> | null): WalletEngineKind {
    return engineForCoin(coin).kind
  },

  isUtxo(coin?: Pick<Coin, 'walletEngine'> | null) {
    return engineForCoin(coin).kind === 'utxo'
  },

  isPrivacy(coin?: Pick<Coin, 'walletEngine'> | null) {
    return engineForCoin(coin).kind === 'privacy'
  },

  isAccount(coin?: Pick<Coin, 'walletEngine'> | null) {
    return engineForCoin(coin).kind === 'account'
  },
}

export type { WalletEngine, WalletEngineKind, WalletFeeEstimate, WalletMaxSendResult, WalletSendParams, WalletSendResult } from './types'
export { PRIVACY_AUTO_FEES, privacyFeeForCoin, privacyMinimumFeeForCoin } from './privacy/privacyEngine'
