const { contextBridge, ipcRenderer } = require('electron')

// Block dragging images/icons out of the window (onto the desktop / file
// explorer), which would otherwise copy the bundled asset and expose its path.
// Capture-phase so it wins regardless of any element's own handlers.
window.addEventListener(
  'dragstart',
  (event) => {
    const el = event.target
    const name = el && el.nodeName ? String(el.nodeName).toUpperCase() : ''
    const isImageLike =
      name === 'IMG' ||
      name === 'PICTURE' ||
      name === 'SVG' ||
      (el && typeof el.closest === 'function' && el.closest('img, picture, svg'))
    if (isImageLike) event.preventDefault()
  },
  true,
)

contextBridge.exposeInMainWorld('altbaseWallet', {
  plugins: {
    updates: () => ipcRenderer.invoke('plugins:updates'),
    catalog: (refresh = false) => ipcRenderer.invoke('plugins:catalog', refresh),
    request: (request) => ipcRenderer.invoke('plugins:request', request),
    openDirectory: () => ipcRenderer.invoke('plugins:open-directory'),
  },
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  appUpdate: {
    status: () => ipcRenderer.invoke('app:update', { action: 'status' }),
    download: version => ipcRenderer.invoke('app:update', { action: 'download', version }),
    onStatus: callback => {
      const listener = (_, status) => callback(status)
      ipcRenderer.on('app:update-status', listener)
      return () => ipcRenderer.removeListener('app:update-status', listener)
    },
  },
  notify: (payload) => ipcRenderer.invoke('app:notify', payload),
  debugLog: (payload) => ipcRenderer.invoke('app:debug-log', payload),
  coinSdk: (request) => ipcRenderer.invoke('coin-sdk:request', request),
  core: (request) => ipcRenderer.invoke('core:request', request),
  resetCoreSession: () => ipcRenderer.invoke('core:reset-session'),
  mining: {
    request: (request) => ipcRenderer.invoke('mining:request', request),
    onEvent: (callback) => {
      const listener = (_, payload) => callback(payload)
      ipcRenderer.on('mining:event', listener)
      return () => ipcRenderer.removeListener('mining:event', listener)
    },
  },
  onCoreProgress: (callback) => {
    const listener = (_, payload) => callback(payload)
    ipcRenderer.on('core:progress', listener)
    return () => ipcRenderer.removeListener('core:progress', listener)
  },
})
