import type { CoinModule } from './types'
import type { PluginCatalog, PluginDescriptor } from '../services/pluginService'
import { isListedCoin } from '../utils/coinListings'
import { altbaseCoin } from '../builtin-coins/altbase'

const builtInCoins = new Map([[altbaseCoin.id, altbaseCoin]])
export const coinModules: CoinModule[] = [...builtInCoins.values()]
const modulesById = new Map<string, CoinModule>(builtInCoins)
const pluginsById = new Map<string, PluginDescriptor>()
export function installPluginCatalog(catalog: PluginCatalog) {
  const listed = { ...catalog, modules: catalog.modules.filter(item =>
    isListedCoin(item.id) && isListedCoin(item.coin.id) && !builtInCoins.has(item.id) && !builtInCoins.has(item.coin.id),
  ) }
  const next = [
    ...builtInCoins.values(),
    ...listed.modules.map(item => ({ id: item.id, nativeRoute: item.nativeRoute, coin: { ...item.coin, pinned: undefined } })),
  ]
  coinModules.splice(0, coinModules.length, ...next)
  modulesById.clear(); pluginsById.clear()
  for (const module of next) modulesById.set(module.id, module)
  for (const descriptor of listed.modules) pluginsById.set(descriptor.id, descriptor)
  return listed
}
export const coinModuleRegistry = {
  get: (coinId: string) => modulesById.get(coinId),
  require(coinId: string) {
    const module = modulesById.get(coinId)
    if (!module) throw new Error(`Coin module is not installed: ${coinId}`)
    return module
  },
  all: () => [...coinModules],
  descriptor: (coinId: string) => pluginsById.get(coinId),
  isPlugin: (coinId: string) => pluginsById.get(coinId)?.runtimeType === 'plugin',
  isAwaitingNetwork: (coinId: string) => builtInCoins.get(coinId)?.coin.status === 'awaiting-network',
}
export type { CoinModule, NativeCoinRoute } from './types'
