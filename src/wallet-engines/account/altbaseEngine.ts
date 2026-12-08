import { isValidAltbaseAddress } from '../../utils/quaiAddress'
import type { WalletEngine } from '../types'
import { quaiEngine } from './quaiEngine'

export const altbaseEngine: WalletEngine = {
  ...quaiEngine,
  id: 'altbase-account',
  async validateAddress(_coin, address) {
    return isValidAltbaseAddress(address)
  },
}
