const vault = require('./vault.cjs')
const { app, BrowserWindow, dialog, Menu, ipcMain, Notification, powerMonitor, protocol, safeStorage, screen, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { NativeCoreClient, stopAllNativeCoreChildren } = require('./native-core-client.cjs')
const { priorityNodePoolKey } = require('./native-core-routing.cjs')
const { MiningModuleManager } = require('./mining-module-manager.cjs')
const { isLocalWalletTransactionId } = require('./local-wallet-transaction-id.cjs')

const APP_ID = 'com.altbase.wallet'
const APP_NAME = 'Altbase Wallet'
// Use the released wallet profile paths. Previous working-copy data remains
// available explicitly; never merge two populated wallet profiles blindly.
const LEGACY_APP_DATA_DIRS = ['altcoinwallet', 'AltcoinWallet', 'Altcoin Wallet', 'Altbase Wallet']
const previousProfileStorage = process.argv.includes('--altbase-storage=fullnode')
const profileArgument = process.argv.find((argument) => argument.startsWith('--altbase-profile='))
const profileFromArgument = profileArgument?.slice('--altbase-profile='.length) ?? ''
const profileFromExecutable = path.basename(process.execPath).match(/^Altbase Wallet Profile-([a-z0-9_-]+)\.exe$/i)?.[1] ?? ''
const isolatedProfile = /^[a-z0-9_-]{1,32}$/i.test(profileFromArgument || profileFromExecutable)
  ? (profileFromArgument || profileFromExecutable).toLowerCase()
  : ''
let nativeCore = null
let vaultCore = null
let mainWindow = null
let allowQuitAfterEpicSend = false
let epicSendQuitWait = null
let miningManager = null
let miningQuitWait = null
let allowQuitAfterMining = false
let walletUpdateQuitWait = null
const privacyNativeCores = new Map()
const nodeNativeCores = new Map()
const priorityNodeNativeCores = new Map()
const activeNotifications = new Set()
// Each bridge handles native module calls synchronously. Keep several lazy
// dispatchers so a slow/offline coin cannot hold every other coin's balance,
// fee and broadcast requests behind its own network timeout.
const NODE_NATIVE_CORE_POOL_SIZE = 4
// Fee and transaction traffic remain isolated, but the number of helpers must
// stay bounded. A client per coin/lane left dozens of idle bridge processes
// behind after visiting every Send screen.
const PRIORITY_NODE_NATIVE_CORE_POOL_SIZE = 2
const DEBUG_LOG_MAX_BYTES = 512 * 1024
const DEBUG_LOG_KEEP_LINES = 400
const DEBUG_LOG_LINE_MAX_CHARS = 4_000
const DEBUG_LOG_TRIM_EVERY_WRITES = 64
const MINING_FRONTEND_CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
])
const debugLogWriteQueues = new Map()
const debugLogWriteCounts = new Map()
const DEBUG_LOG_COINS = new Set([
  'bitcoin',
  'bitcoin2',
  'bitcoincashii',
  'capstash',
  'firo',
  'kerrigan',
  'litecoinii',
  'pepecoin',
  'scash',
  'neoxa',
  'terracoin',
  'junkcoin',
  'raptoreum',
  'pearl',
  'quai',
  'xgr',
  'qubic',
  'kaspa',
  'ckb',
  'zano',
  'epic',
  'monero',
])
const CORE_METHODS = new Set([
  'health',
  'listWalletModules',
  'coinNodeRequest',
  'validateAddress',
  'generatePhrase',
  'validatePhrase',
  'createWalletSecret',
  'verifyWalletPassword',
  'decryptWalletSecret',
  'privacyScope',
  'privacyLightWallet',
  'addressVariantsFromLegacy',
  'addressToScript',
  'deriveAddress',
  'deriveWif',
  'estimateFee',
  'planTransaction',
  'signTransaction',
])

protocol.registerSchemesAsPrivileged([{ scheme: 'altbase-coin', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }, {
  scheme: 'altbase-module',
  privileges: {
    standard: true,
    secure: true,
    stream: true,
  },
}])

const isTrustedIpcEvent = (event) => require('./trusted-frame.cjs')(event, mainWindow)

const getNativeCore = () => {
  nativeCore ??= new NativeCoreClient(app, 'general', { modulesDirectory: commonModulesDirectory })
  return nativeCore
}
const getVaultCore = () => {
  vaultCore ??= new NativeCoreClient(app, 'vault', { modulesDirectory: commonModulesDirectory,
    executableName: 'altbase_vault_bridge' + (process.platform === 'win32' ? '.exe' : '') })
  return vaultCore
}

const getPrivacyNativeCore = (coin = 'privacy') => {
  const key = String(coin || 'privacy').toLowerCase()
  if (!privacyNativeCores.has(key)) {
    privacyNativeCores.set(key, new NativeCoreClient(app, `privacy:${key}`, { modulesDirectory: commonModulesDirectory }))
  }
  return privacyNativeCores.get(key)
}

const getNodeNativeCore = (coin = 'node') => {
  const normalized = String(coin || 'node').toLowerCase()
  let hash = 0
  for (let index = 0; index < normalized.length; index += 1) {
    hash = ((hash * 31) + normalized.charCodeAt(index)) >>> 0
  }
  const key = `pool-${hash % NODE_NATIVE_CORE_POOL_SIZE}`
  if (!nodeNativeCores.has(key)) {
    nodeNativeCores.set(key, new NativeCoreClient(app, `node:${key}`, { modulesDirectory: commonModulesDirectory }))
  }
  return nodeNativeCores.get(key)
}

const getPriorityNodeNativeCore = (coin = 'node', requestPath = '') => {
  const normalizedCoin = String(coin || 'node').toLowerCase()
  // Fee discovery and transaction preparation have independent latency
  // budgets. Keeping them on one blocking native queue lets a slow UTXO read
  // hold the fee response (or vice versa) until the form-level watchdog fires.
  // Keep fee and transaction preparation in separate bounded pools;
  // background polling still uses the established pool above.
  const key = priorityNodePoolKey(normalizedCoin, requestPath, PRIORITY_NODE_NATIVE_CORE_POOL_SIZE)
  if (!priorityNodeNativeCores.has(key)) {
    priorityNodeNativeCores.set(key, new NativeCoreClient(app, `priority-node:${key}`, { modulesDirectory: commonModulesDirectory }))
  }
  return priorityNodeNativeCores.get(key)
}

const nativeCoreForRequest = (method, params = {}) => {
  if (method === 'privacyScope' && ['zano', 'epic'].includes(params.coin)) return getVaultCore()
  if (method === 'privacyLightWallet' || method === 'privacyScope') return getPrivacyNativeCore(params.coin)
  if (method === 'coinNodeRequest') {
    return params.priority === true || params.priority === 'true'
      ? getPriorityNodeNativeCore(params.coin, params.path)
      : getNodeNativeCore(params.coin)
  }
  return getNativeCore()
}

const closingNativeCores = new Set()
const activeNativeClients = () => [
  nativeCore,
  vaultCore,
  ...closingNativeCores,
  ...privacyNativeCores.values(),
  ...nodeNativeCores.values(),
  ...priorityNodeNativeCores.values(),
].filter(Boolean)

const resetNativeCoreClients = () => {
  nativeCore?.stop()
  nativeCore = null
  vaultCore?.stop()
  vaultCore = null
  for (const client of privacyNativeCores.values()) client.stop()
  privacyNativeCores.clear()
  for (const client of nodeNativeCores.values()) client.stop()
  nodeNativeCores.clear()
  for (const client of priorityNodeNativeCores.values()) client.stop()
  priorityNodeNativeCores.clear()
  for (const client of closingNativeCores) client.stop()
  closingNativeCores.clear()
  stopAllNativeCoreChildren()
}

const deferQuitForEpicSend = () => {
  const clients = activeNativeClients().filter((client) => client.hasPendingEpicSend())
  if (clients.length === 0) return false
  mainWindow?.hide()
  if (!epicSendQuitWait) {
    epicSendQuitWait = Promise.all(clients.map((client) => client.waitForEpicSend()))
      .then(() => new Promise((resolve) => setTimeout(resolve, 3_000)))
      .finally(() => {
        allowQuitAfterEpicSend = true
        epicSendQuitWait = null
        app.quit()
      })
  }
  return true
}

const directoryHasFiles = (dir) => {
  try {
    return fs.existsSync(dir) && fs.readdirSync(dir).length > 0
  } catch {
    return false
  }
}

const migrateUserDataDirectory = () => {
  const appData = app.getPath('appData')
  app.setName(APP_NAME)
  if (isolatedProfile) {
    app.setPath('userData', require('./profile-layout.cjs').profileLayout(appData, isolatedProfile, previousProfileStorage).userData)
    return
  }

  const target = require('./profile-layout.cjs').profileLayout(appData, '', previousProfileStorage).userData
  app.setPath('userData', target)

  if (require('./profile-layout.cjs').hasProfileStorage(target)) return

  if (previousProfileStorage) return
  for (const name of LEGACY_APP_DATA_DIRS) {
    const source = path.join(appData, name)
    if (source === target || !directoryHasFiles(source)) continue
    try {
      fs.mkdirSync(target, { recursive: true })
      fs.cpSync(source, target, { recursive: true, force: false, errorOnExist: false })
      return
    } catch {
      // If migration fails, Electron will still start with a clean Altbase dir.
    }
  }
}

migrateUserDataDirectory()

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID)
} else if (process.platform === 'linux') {
  app.setDesktopName(`${APP_ID}.desktop`)
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
}

app.setAboutPanelOptions({
  applicationName: APP_NAME,
  applicationVersion: app.getVersion(),
})

const windowIconPath = () => {
  if (process.platform === 'win32') {
    const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..')
    return path.join(root, 'build', 'icon.ico')
  }
  return app.isPackaged
    ? path.join(process.resourcesPath, 'build', 'icon.png')
    : path.join(__dirname, '..', 'logo.png')
}

const windowsShellIconPath = () => app.isPackaged ? process.execPath : windowIconPath()

const WINDOW_STATE_FILE = 'window-state.json'
const WINDOW_MIN_WIDTH = 360
const WINDOW_MIN_HEIGHT = 560

const loadWindowState = () => {
  const fallback = { width: 1240, height: 820, maximized: false }
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), WINDOW_STATE_FILE), 'utf8'))
    const candidate = {
      x: Number.isFinite(stored.x) ? Math.round(stored.x) : undefined,
      y: Number.isFinite(stored.y) ? Math.round(stored.y) : undefined,
      width: Number.isFinite(stored.width) ? Math.round(stored.width) : fallback.width,
      height: Number.isFinite(stored.height) ? Math.round(stored.height) : fallback.height,
      maximized: stored.maximized === true,
    }
    const display = candidate.x === undefined || candidate.y === undefined
      ? screen.getPrimaryDisplay()
      : screen.getDisplayMatching(candidate)
    const area = display.workArea
    const width = Math.min(Math.max(candidate.width, Math.min(WINDOW_MIN_WIDTH, area.width)), area.width)
    const height = Math.min(Math.max(candidate.height, Math.min(WINDOW_MIN_HEIGHT, area.height)), area.height)
    const x = candidate.x === undefined
      ? Math.round(area.x + (area.width - width) / 2)
      : Math.min(Math.max(candidate.x, area.x), area.x + area.width - width)
    const y = candidate.y === undefined
      ? Math.round(area.y + (area.height - height) / 2)
      : Math.min(Math.max(candidate.y, area.y), area.y + area.height - height)
    return { x, y, width, height, maximized: candidate.maximized }
  } catch {
    return fallback
  }
}

const saveWindowState = (window) => {
  try {
    const bounds = window.getNormalBounds()
    const statePath = path.join(app.getPath('userData'), WINDOW_STATE_FILE)
    fs.writeFileSync(statePath, JSON.stringify({ ...bounds, maximized: window.isMaximized() }))
  } catch {
    // Window state is optional; startup must not depend on it.
  }
}

const windowsStartMenuShortcutPath = () =>
  path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${APP_NAME}.lnk`)

const ensureWindowsToastRegistration = () => {
  if (process.platform !== 'win32') return { ok: true, skipped: true }
  app.setAppUserModelId(APP_ID)

  const shortcutPath = windowsStartMenuShortcutPath()
  const details = {
    target: process.execPath,
    cwd: path.dirname(process.execPath),
    description: APP_NAME,
    icon: windowsShellIconPath(),
    iconIndex: 0,
    appUserModelId: APP_ID,
  }

  try {
    fs.mkdirSync(path.dirname(shortcutPath), { recursive: true })
    let current = null
    try {
      if (fs.existsSync(shortcutPath)) current = shell.readShortcutLink(shortcutPath)
    } catch {
      current = null
    }

    const currentTarget = current?.target ? path.normalize(current.target).toLowerCase() : ''
    const wantedTarget = path.normalize(details.target).toLowerCase()
    const alreadyRegistered =
      currentTarget === wantedTarget &&
      current?.appUserModelId === APP_ID &&
      current?.icon && path.normalize(current.icon).toLowerCase() === path.normalize(details.icon).toLowerCase() &&
      current.iconIndex === details.iconIndex

    if (!alreadyRegistered) {
      const operation = fs.existsSync(shortcutPath) ? 'replace' : 'create'
      if (!shell.writeShortcutLink(shortcutPath, operation, details)) {
        return { ok: false, error: 'failed to register Windows notification shortcut' }
      }
    }
    return { ok: true, shortcutPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const safeSend = (webContents, channel, payload) => {
  try {
    if (!webContents || webContents.isDestroyed()) return
    webContents.send(channel, payload)
  } catch {
    // The window may be destroyed while native-core is still reporting progress.
  }
}

const trimNotificationText = (value, fallback, maxLength) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim() || fallback
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text
}

const showSystemNotification = ({ title, body }) => {
  const registration = ensureWindowsToastRegistration()
  if (!registration.ok) return registration
  if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) {
    return { ok: false, error: 'system notifications are not supported' }
  }
  const notification = new Notification({
    title: trimNotificationText(title, APP_NAME, 80),
    body: trimNotificationText(body, '', 240),
    icon: windowIconPath(),
    silent: false,
  })
  activeNotifications.add(notification)
  const release = () => activeNotifications.delete(notification)
  notification.once('close', release)
  notification.once('failed', release)
  setTimeout(release, 30_000)
  notification.show()
  return { ok: true }
}

const debugLogPath = (coin = 'quai') => path.join(app.getPath('userData'), `${coin}-gui-debug.log`)

const trimDebugLogIfNeeded = (file) => {
  try {
    const stat = fs.statSync(file)
    if (stat.size <= DEBUG_LOG_MAX_BYTES) return
    const readSize = Math.min(stat.size, DEBUG_LOG_MAX_BYTES * 2)
    const fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(readSize)
    try {
      fs.readSync(fd, buffer, 0, readSize, stat.size - readSize)
    } finally {
      fs.closeSync(fd)
    }
    const raw = buffer.toString('utf8')
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-DEBUG_LOG_KEEP_LINES)
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  } catch {
    // Best effort only.
  }
}

const trimExistingDebugLogs = () => {
  try {
    const dir = app.getPath('userData')
    if (!fs.existsSync(dir)) return
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('-gui-debug.log')) trimDebugLogIfNeeded(path.join(dir, name))
    }
  } catch {
    // Best effort only.
  }
}

const getMiningManager = () => {
  miningManager ??= new MiningModuleManager(app, safeStorage, (payload) => {
    safeSend(mainWindow?.webContents, 'mining:event', payload)
  }, {
    modulesRoot: require('./profile-layout.cjs').profileLayout(app.getPath('appData')).modules,
    bundledModuleRoot: path.join(require('./profile-layout.cjs').profileLayout(app.getPath('appData')).modules, 'installers', 'mining'),
    isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
    getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
  })
  return miningManager
}

const appendDebugLogLine = (coin, line) => {
  const file = debugLogPath(coin)
  const previous = debugLogWriteQueues.get(file) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(async () => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.appendFile(file, `${line.replace(/\r?\n/g, ' ')}\n`, 'utf8')
    const writeCount = (debugLogWriteCounts.get(file) ?? 0) + 1
    debugLogWriteCounts.set(file, writeCount)
    if (writeCount % DEBUG_LOG_TRIM_EVERY_WRITES === 0) trimDebugLogIfNeeded(file)
  })
  debugLogWriteQueues.set(file, current)
  const release = () => {
    if (debugLogWriteQueues.get(file) === current) debugLogWriteQueues.delete(file)
  }
  void current.then(release, release)
  return current
}

const { PluginManager } = require('./plugins/manager.cjs')
const commonModulesDirectory = require('./profile-layout.cjs').profileLayout(app.getPath('appData')).modules
let moduleFingerprints = null
let pluginManager = null
const getPluginManager = () => {
  if (pluginManager) return pluginManager
  const root = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..')
  pluginManager = new PluginManager({
    bundledRoot: commonModulesDirectory,
    installedRoots: [],
    bundledFingerprints: moduleFingerprints,
    managedRoot: path.join(commonModulesDirectory, 'downloaded'),
    hostPath: path.join(root, 'native-plugin-host', 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'altbase_plugin_host.exe' : 'altbase_plugin_host'),
    dataRoot: path.join(app.getPath('userData'), 'coin-plugin-data'),
  })
  return pluginManager
}
let moduleUpdater = null
const getModuleUpdater = () => {
  if (moduleUpdater) return moduleUpdater
  // Owner-supplied URL and pinned public key. No private catalog key belongs
  // in the wallet, renderer, module archive or a real wallet profile.
  const configPath = path.join(commonModulesDirectory, 'module-catalog.json')
  const previousConfig = path.join(app.getPath('userData'), 'module-catalog.json')
  if (!fs.existsSync(configPath) && fs.existsSync(previousConfig)) {
    try { fs.copyFileSync(previousConfig, configPath, fs.constants.COPYFILE_EXCL) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const config = fs.existsSync(configPath) ? require('./plugins/package-format.cjs').readJson(configPath) : null
  moduleUpdater = new (require('./plugins/updater.cjs').ModuleUpdater)({ manager: getPluginManager(),
    root: path.join(commonModulesDirectory, 'downloaded'), config, walletVersion: app.getVersion() })
  return moduleUpdater
}
require('./plugins/ipc.cjs').registerPluginIpc({ ipcMain, getPluginManager, getModuleUpdater, isTrustedIpcEvent, shell })

ipcMain.handle('coin-sdk:request', async (event, request) => {
  try {
    if (!isTrustedIpcEvent(event)) throw new Error('Untrusted IPC sender')
    const { requestCoinSdk } = require('./coin-sdk.cjs')
    return { ok: true, result: await requestCoinSdk(request, {userData:app.getPath('userData'),resources:app.isPackaged?process.resourcesPath:path.resolve(__dirname,'..'),modulesDirectory:commonModulesDirectory}) }
  } catch (error) {
    // SDK errors may include input values. Do not expose mnemonic-bearing errors.
    const message = error instanceof Error ? error.message : 'Local wallet module failed'
    const secret = request?.params?.mnemonic
    return { ok: false, error: secret ? 'Local wallet could not open or derive this recovery phrase' : message,
      ...(!secret && isLocalWalletTransactionId(request?.coin,error?.txid) && typeof error?.uncertain === 'boolean'
        ? { txid: error.txid, uncertain: error.uncertain } : {}) }
  }
})

ipcMain.handle('core:request', async (event, request = {}) => {
  try {
    if (!isTrustedIpcEvent(event)) throw new Error('Untrusted IPC sender')
    const sender = event.sender
    const method = String(request.method || 'health')
    if (!CORE_METHODS.has(method)) throw new Error('Unsupported native core method')
    if (!request.params || typeof request.params !== 'object' || Array.isArray(request.params)) {
      throw new Error('Invalid native core parameters')
    }
    if (vault.supports(method)) return { ok: true, result: await require('./profile-vault.cjs').requestProfileVault(
      method, request.params, (operation, params) => getVaultCore().request(operation, params),
    ) }
    const result = await nativeCoreForRequest(method, request.params || {}).request(
      method,
      request.params || {},
      (payload) => safeSend(sender, 'core:progress', payload),
    )
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('core:reset-session', async (event) => {
  try {
    if (!isTrustedIpcEvent(event)) throw new Error('Untrusted IPC sender')
    await miningManager?.stopAltbaseCpu()
    pluginManager?.closeSessions()
    await require('./coin-sdk.cjs').closeCoinSdks()
    for (const client of activeNativeClients()) {
      if (closingNativeCores.has(client)) continue
      closingNativeCores.add(client)
      client.closeSession(() => closingNativeCores.delete(client))
    }
    nativeCore = null
    vaultCore = null
    privacyNativeCores.clear()
    nodeNativeCores.clear()
    priorityNodeNativeCores.clear()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
})

const walletUpdater = require('./wallet-updater.cjs').createWalletUpdater(app, (status) => {
  safeSend(mainWindow?.webContents, 'app:update-status', status)
})

ipcMain.handle('app:update', async (event, request) => {
  try {
    if (!isTrustedIpcEvent(event)) throw new Error('Untrusted IPC sender')
    if (request?.action === 'status') return { ok: true, result: walletUpdater.status() }
    if (request?.action === 'download') return { ok: true, result: await walletUpdater.download(request.version) }
    throw new Error('Unknown application update action')
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('app:notify', async (event, payload = {}) => {
  try {
    if (!isTrustedIpcEvent(event)) return { ok: false }
    return showSystemNotification(payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('app:debug-log', async (event, payload = {}) => {
  try {
    if (!isTrustedIpcEvent(event)) return { ok: false }
    const coin = String(payload.coin || '').toLowerCase()
    if (!DEBUG_LOG_COINS.has(coin)) return { ok: true }
    const line = String(payload.line || '').slice(0, DEBUG_LOG_LINE_MAX_CHARS)
    if (!line) return { ok: true }
    await appendDebugLogLine(coin, line)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('app:open-external', async (event, url) => {
  try {
    if (!isTrustedIpcEvent(event)) return { ok: false }
    const parsed = new URL(String(url || ''))
    if (parsed.protocol !== 'https:') return { ok: false }
    await shell.openExternal(parsed.toString())
    return { ok: true }
  } catch {
    return { ok: false }
  }
})

const MINING_METHODS = new Set([
  'status', 'install', 'remove', 'verify', 'manifest',
  'checkModuleUpdates', 'installModuleUpdate', 'cancelModuleDownload',
  'catalog', 'hardware',
  'altbaseCpu',
  'customPools', 'saveCustomPool', 'removeCustomPool',
  'listJobs', 'saveJob', 'validateJob', 'removeJob', 'startJob', 'stopJob',
  'installedMiners', 'installMiner', 'checkMinerUpdates', 'installMinerUpdate', 'cancelMinerDownload', 'removeMiner',
  'logs', 'clearLogs', 'clearCache', 'settings', 'updateSettings', 'setSecret',
  'openDataFolder', 'openLogsFolder',
])

ipcMain.handle('mining:request', async (event, request = {}) => {
  try {
    if (!isTrustedIpcEvent(event)) throw new Error('Untrusted IPC sender')
    const method = String(request.method || '')
    const params = request.params && typeof request.params === 'object' && !Array.isArray(request.params) ? request.params : {}
    if (!MINING_METHODS.has(method)) throw new Error('Unsupported mining module method')
    const manager = getMiningManager()
    let result
    switch (method) {
      case 'status': result = await manager.status(); break
      case 'install': result = await manager.install(); break
      case 'remove': result = await manager.remove({ preserveData: params.preserveData === true }); break
      case 'verify': result = await manager.verify(); break
      case 'manifest': result = await manager.manifest(); break
      case 'checkModuleUpdates': result = await manager.checkModuleUpdates({ force: params.force === true }); break
      case 'installModuleUpdate': result = await manager.installModuleUpdate(params.version); break
      case 'cancelModuleDownload': result = manager.cancelModuleDownload(); break
      case 'catalog': result = await manager.catalog(); break
      case 'hardware': result = await manager.hardware(); break
      case 'altbaseCpu': result = await manager.requestAltbaseCpu(params.action, params.address); break
      case 'customPools': result = await manager.customPools(); break
      case 'saveCustomPool': result = await manager.saveCustomPool(params.pool); break
      case 'removeCustomPool': result = await manager.removeCustomPool(params.poolId); break
      case 'listJobs': result = await manager.listJobs(); break
      case 'saveJob': result = await manager.saveJob(params.job); break
      case 'validateJob': result = await manager.validateJob(params.job); break
      case 'removeJob': result = await manager.removeJob(params.jobId); break
      case 'startJob': result = await manager.startJob(params.jobId); break
      case 'stopJob': result = await manager.stopJob(params.jobId); break
      case 'installedMiners': result = await manager.installedMiners(); break
      case 'installMiner': result = await manager.installMiner(params.minerId, params.version); break
      case 'checkMinerUpdates': result = await manager.checkMinerUpdates({ force: params.force === true }); break
      case 'installMinerUpdate': result = await manager.installMinerUpdate(params.minerId, params.version); break
      case 'cancelMinerDownload': result = manager.cancelMinerDownload(params.minerId); break
      case 'removeMiner': result = await manager.removeMiner(params.minerId, params.version); break
      case 'logs': result = await manager.logs(params.jobId, params.limit); break
      case 'clearLogs': result = await manager.clearLogs(params.jobId); break
      case 'clearCache': result = await manager.clearCache(); break
      case 'settings': result = await manager.settings(); break
      case 'updateSettings': result = await manager.updateSettings(params.settings); break
      case 'setSecret': result = await manager.setSecret(params.jobId, params.secretRef, params.value); break
      case 'openDataFolder': result = { ok: !(await shell.openPath(manager.dataRoot)) }; break
      case 'openLogsFolder': {
        const logs = path.join(manager.dataRoot, 'logs')
        await fs.promises.mkdir(logs, { recursive: true })
        result = { ok: !(await shell.openPath(logs)) }
        break
      }
      default: throw new Error('Unsupported mining module method')
    }
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
})

const createWindow = () => {
  const windowState = loadWindowState()
  const window = new BrowserWindow({
    x: windowState.x,
    y: windowState.y,
    width: windowState.width,
    height: windowState.height,
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    resizable: true,
    maximizable: true,
    title: APP_NAME,
    icon: windowIconPath(),
    backgroundColor: '#0B0F17',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      // Wallet listeners and balance refreshes must keep running while the
      // window is minimized or covered. Chromium otherwise throttles renderer
      // timers and privacy-coin listeners can silently stop reconnecting.
      backgroundThrottling: false,
      // No DevTools in the shipped app — it would let users inspect elements and
      // read bundled asset (logo) file paths.
      devTools: !app.isPackaged,
    },
  })
  mainWindow = window
  if (windowState.maximized) window.maximize()

  // Replace the default Chromium context menu (which exposes "Save image as",
  // "Copy image address" and "Inspect" — all of which leak bundled logo paths)
  // with a minimal edit menu that only appears for editable inputs / selected
  // text, so users can still paste a seed or address.
  window.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable && !params.selectionText) return
    Menu.buildFromTemplate([
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll' },
    ]).popup({ window })
  })

  window.on('close', () => saveWindowState(window))

  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })

  if (process.platform === 'win32') {
    window.setAppDetails({
      appId: APP_ID,
      appIconPath: windowsShellIconPath(),
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"`,
      relaunchDisplayName: APP_NAME,
    })
  }

  Menu.setApplicationMenu(null)

  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'https:') {
        shell.openExternal(url)
      }
    } catch {
      // Deny malformed or non-web URLs.
    }
    return { action: 'deny' }
  })

  const appFileUrl = pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).toString()
  let expectedUrl = appFileUrl
  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
    const candidate = new URL(process.env.VITE_DEV_SERVER_URL)
    if (!['127.0.0.1', 'localhost', '::1'].includes(candidate.hostname)) {
      throw new Error('Development server must use a loopback address')
    }
    if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
      throw new Error('Development server must use HTTP or HTTPS')
    }
    expectedUrl = candidate.toString()
  }

  window.webContents.on('will-navigate', (event, url) => {
    try {
      const expected = new URL(expectedUrl)
      const target = new URL(url)
      const allowed = expected.protocol === 'file:'
        ? target.protocol === 'file:' && target.pathname === expected.pathname
        : target.origin === expected.origin
      if (allowed) return
    } catch {
      // Invalid navigation targets are denied below.
    }
    event.preventDefault()
  })

  window.on('close', (event) => {
    if (!allowQuitAfterEpicSend && deferQuitForEpicSend()) event.preventDefault()
  })

  window.loadURL(expectedUrl)
}

app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return
  const shipped = app.isPackaged ? path.join(process.resourcesPath, 'coin-plugins')
    : path.resolve(__dirname, '../local-checks/coin-binaries', `${process.platform}-${process.arch}`)
  let prepared
  try {
    prepared = await require('./plugins/module-directory.cjs').prepareModuleDirectory(shipped, commonModulesDirectory,
      () => getMiningManager().cacheBundledPackage(path.join(app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..'), 'modules', 'mining')))
  } catch {
    dialog.showErrorBox(APP_NAME, 'The shared module directory could not be initialized. Close the other Altbase windows and check that the directory is writable, then reopen the wallet.')
    app.quit()
    return
  }
  moduleFingerprints = prepared.fingerprints
  await getPluginManager().discover()
  ensureWindowsToastRegistration()
  trimExistingDebugLogs()
  protocol.handle('altbase-coin', async request => {
    try {
      const url = new URL(request.url)
      const segments = url.pathname.slice(1).split('/').map(decodeURIComponent)
      if (url.hostname === 'runtime' && request.method === 'GET' && segments.length === 2) {
        const resource = getPluginManager().runtimeAsset(segments[0], segments[1])
        if (!resource) return new Response('Not found', { status: 404 })
        return new Response(await fs.promises.readFile(resource), { headers: { 'Content-Type': 'application/wasm', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } })
      }
      const icon = url.hostname === 'icons' && segments.length === 1 ? getPluginManager().icon(segments[0])
        : url.hostname === 'tokens' && segments.length === 2 ? getPluginManager().tokenIcon(segments[0], segments[1]) : null
      if (request.method !== 'GET' || !icon) return new Response('Not found', { status: 404 })
      return new Response(await fs.promises.readFile(icon.file), { headers: { 'Content-Type': icon.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } })
    } catch { return new Response('Not found', { status: 404 }) }
  })
  protocol.handle('altbase-module', async (request) => {
    try {
      const url = new URL(request.url)
      if (request.method !== 'GET' || url.hostname !== 'mining') {
        return new Response('Not found', { status: 404 })
      }
      const resource = decodeURIComponent(url.pathname.slice(1))
      if (!resource) return new Response('Not found', { status: 404 })
      const filename = resource === 'index.html'
        ? await getMiningManager().frontendPath()
        : await getMiningManager().frontendResourcePath(resource)
      const contentType = MINING_FRONTEND_CONTENT_TYPES.get(path.extname(filename).toLowerCase())
      if (!contentType) return new Response('Not found', { status: 404 })
      const body = await fs.promises.readFile(filename)
      const headers = {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      }
      if (contentType.startsWith('text/html')) {
        headers['Content-Security-Policy'] = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
      }
      return new Response(body, {
        status: 200,
        headers,
      })
    } catch {
      return new Response('Mining module is unavailable', { status: 503 })
    }
  })
  createWindow()
  void getMiningManager().restoreAutoStart().catch(error => {
    console.error(`Mining job auto-start failed: ${error instanceof Error ? error.message : String(error)}`)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (!allowQuitAfterEpicSend && deferQuitForEpicSend()) {
    event.preventDefault()
    return
  }
  if (!allowQuitAfterMining && miningManager?.hasManagedJobs()) {
    event.preventDefault()
    mainWindow?.hide()
    miningQuitWait ??= miningManager.stopAll()
      .then(() => {
        allowQuitAfterMining = true
        miningQuitWait = null
        app.quit()
      })
      .catch((error) => {
        miningQuitWait = null
        mainWindow?.show()
        mainWindow?.webContents.send('mining:event', {
          type: 'job-state',
          state: 'failed',
          error: error instanceof Error ? error.message : String(error),
        })
      })
    return
  }
  if (walletUpdater.hasPending()) {
    event.preventDefault()
    if (!walletUpdateQuitWait) {
      walletUpdateQuitWait = walletUpdater.launchPending()
        .then(() => app.quit())
        .catch(error => {
          console.error(error.message)
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
          else app.quit()
        })
        .finally(() => { walletUpdateQuitWait = null })
    }
    return
  }
  pluginManager?.closeSessions()
  void require('./coin-sdk.cjs').closeCoinSdks()
  resetNativeCoreClients()
})
