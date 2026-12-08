'use strict'
const { app, BrowserWindow, ipcMain, session } = require('electron')
const { entropyToMnemonic } = require('@scure/bip39')
const { wordlist } = require('@scure/bip39/wordlists/english')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const run = process.env.ALTBASE_QA_RUN_DIRECTORY || path.join(root, 'local-checks', 'wallet-update-gui-' + Date.now())
fs.mkdirSync(run, { recursive: true })
const profile = fs.mkdtempSync(path.join(run, 'fixture-profile-'))
app.setPath('userData', profile)
app.disableHardwareAcceleration()

const phrase = entropyToMnemonic(new Uint8Array(16), wordlist)
const password = 'Fixture-only-Password9!'
let window
let stage = 'startup'
let transferAttempts = 0
const installed = require('../package.json').version
let advertised = installed
let updateChecks = 0
let downloadRequests = 0
let updateStatus = { phase: 'idle' }
const fixtureArchive = process.env.ALTBASE_QA_RELEASE_ZIP
const realUpdater = fixtureArchive ? (() => {
  assert.equal(process.platform, 'win32')
  const { createWalletUpdater } = require('../electron/wallet-updater.cjs')
  const bytes = fs.readFileSync(fixtureArchive)
  const name = path.basename(fixtureArchive)
  const hash = createHash('sha256').update(bytes).digest('hex')
  const fixtureInstall = process.env.ALTBASE_QA_INSTALL_DIRECTORY
  const temp = path.join(run, 'download-staging')
  fs.mkdirSync(temp)
  return createWalletUpdater({ getVersion: () => installed, getPath: () => temp }, (status) => {
    updateStatus = status
    window?.webContents.send('app:update-status', status)
  }, {
    resolveTarget: async () => ({ path: fixtureInstall, kind: 'msi' }),
    async request(input) {
      const url = new URL(input)
      const asset = `https://github.com/AltbaseWallet/AltbaseWallet/releases/download/v${advertised}/${name}`
      if (url.hostname === 'api.github.com') {
        return Response.json({ tag_name: `v${advertised}`, assets: [{
          name, browser_download_url: asset, state: 'uploaded', size: bytes.length, digest: `sha256:${hash}`,
        }] })
      }
      assert.equal(url.href, asset)
      const payload = Buffer.from(bytes)
      if (downloadRequests === 1) payload[payload.length - 1] ^= 1
      const split = Math.ceil(payload.length * 0.37)
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(payload.subarray(0, split))
        setTimeout(() => { controller.enqueue(payload.subarray(split)); controller.close() }, 1000)
      } }))
    },
  })
})() : null

let handingOff = false
app.on('before-quit', (event) => {
  if (!realUpdater?.hasPending() || handingOff) return
  event.preventDefault()
  handingOff = true
  void realUpdater.launchPending().then(() => {
    fs.writeFileSync(path.join(run, 'update-handoff.json'), '{"launched":true}\n')
    app.quit()
  }).catch((error) => {
    console.error(error.cause?.message || error.message)
    app.exit(1)
  })
})

ipcMain.handle('app:update', async (event, request) => {
  if (request.action === 'status') return wrap(updateStatus)
  assert.equal(request.action, 'download')
  assert.equal(request.version, advertised)
  downloadRequests++
  if (realUpdater) return wrap(await realUpdater.download(request.version))
  updateStatus = { phase: 'downloading', version: advertised, received: 37, total: 100 }
  event.sender.send('app:update-status', updateStatus)
  await delay(1100)
  updateStatus = { phase: 'ready', version: advertised, received: 100, total: 100 }
  event.sender.send('app:update-status', updateStatus)
  return wrap(updateStatus)
})

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const evaluate = expression => window.webContents.executeJavaScript(expression, true)
async function waitFor(expression, description) {
  stage = description
  console.log(JSON.stringify({ stage }))
  const stop = Date.now() + 16_000
  while (Date.now() < stop) {
    if (await evaluate(`Boolean(${expression})`)) return
    await delay(110)
  }
  throw Error('Timed out waiting for ' + description)
}
async function route(hash, condition, label) {
  await evaluate(`location.hash = ${JSON.stringify(hash)}`)
  await waitFor(condition, label)
}

function wrap(result) { return { ok: true, result } }
const rejection = { ok: false, error: 'Unavailable in offline GUI fixture' }
ipcMain.handle('plugins:catalog', () => wrap({ modules: [], diagnostics: [], directory: profile }))
ipcMain.handle('plugins:updates', () => wrap({ configured: false, changed: false, lastChecked: null, error: null }))
for (const channel of ['app:debug-log', 'app:notify', 'core:reset-session']) {
  ipcMain.handle(channel, () => ({ ok: true }))
}
ipcMain.handle('core:request', (_event, request) => {
  const { method, params } = request
  if (params?.path?.includes('/broadcast')) transferAttempts++
  if (method === 'health') return wrap({ status: 'ok' })
  if (method === 'validatePhrase') return wrap({ isValid: params?.phrase === phrase ? 'true' : 'false' })
  if (method === 'createWalletSecret' && params?.phrase === phrase && params?.password === password) {
    return wrap({ verifyHash: 'fixture-hash', verifySalt: 'fixture-salt', cipherText: 'fixture-ciphertext', iv: 'fixture-iv', salt: 'fixture-salt' })
  }
  if (method === 'decryptWalletSecret' && params?.password === password) return wrap({ phrase })
  return rejection
})

const watchdog = setTimeout(() => {
  console.error(JSON.stringify({ passed: false, stage, error: 'GUI watchdog' }))
  app.exit(1)
}, 75_000)

app.whenReady().then(async () => {
  // All HTTP requests remain in Electron, including any accidental writes.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*'] }, (_details, respond) => respond({ cancel: true }))
  session.defaultSession.protocol.handle('https', async request => {
    const url = new URL(request.url)
    if (url.pathname.includes('/broadcast')) transferAttempts++
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type' }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
    if (url.pathname === '/api/v1/app/update') {
      updateChecks++
      assert.equal(url.searchParams.get('version'), installed)
      return Response.json({ ok: true, latestVersion: advertised }, { headers })
    }
    if (url.pathname.endsWith('/prices')) return Response.json({ ok: true, prices: {}, updatedAt: Date.now() }, { headers })
    if (url.pathname.endsWith('/wallet/snapshot')) return Response.json({ ok: true, prices: {}, pricesUpdatedAt: null, coins: {} }, { headers })
    return Response.json({ ok: false, error: 'Unimplemented fixture read' }, { status: 404, headers })
  })
  window = new BrowserWindow({
    width: 1240, height: 900, show: true,
    webPreferences: {
      preload: path.join(root, 'electron/preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  await window.loadFile(path.join(process.env.ALTBASE_QA_RENDERER || root + '/dist', 'index.html'))
  await waitFor("document.querySelector('a[href=\"#/restore\"]')", 'welcome with empty module catalog')
  await evaluate("document.querySelector('a[href=\"#/restore\"]').click()")
  await waitFor("document.querySelectorAll('input[autocomplete=off]').length===12", 'fixture restore form')
  await evaluate(`(() => {
    const clipboard = new DataTransfer()
    clipboard.setData('text', ${JSON.stringify(phrase)})
    document.querySelector('input[autocomplete=off]').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: clipboard }))
    for (const field of document.querySelectorAll('input[type=password]')) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(password)})
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    document.querySelector('input[type=checkbox]').click()
    return true
  })()`)
  await waitFor("document.querySelector('form button[type=submit]') && !document.querySelector('form button[type=submit]').disabled", 'restore form ready')
  await evaluate("document.querySelector('form button[type=submit]').click()")

  await waitFor("location.hash === '#/app' && document.querySelector('[data-coin-row=altbase]')", 'wallet portfolio')
  assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=delisting-notice]'))"), false)
  assert.equal(await evaluate("document.body.innerText.includes('Delisted coins')"), false)
  await delay(700)
  assert.equal(updateChecks, 1)
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="wallet-update-arrow"]'))`), false)
  const parts = installed.split('.').map(Number)
  parts[2] += 1
  advertised = parts.join('.')
  await route('#/modules', "document.querySelector('[data-testid=modules-page]')", 'leave the wallet layout')
  assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=delisting-notice]'))"), false)
  const arrow = `document.querySelector('[data-testid="wallet-update-arrow"]')`
  const dialog = `document.querySelector('[role=dialog]')`
  await route('#/app/settings/language', `${arrow} && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Deutsch')`, 'available update and language settings')
  await evaluate(`${arrow}.click()`)
  await waitFor(`${dialog}?.textContent.includes('Latest version') && ${dialog}.textContent.includes('${advertised}')`, 'English update details')
  assert.equal(downloadRequests, 0)
  await evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='Update').click()`)
  if (realUpdater) {
    await waitFor(`${dialog}?.querySelector('[role=alert]')?.textContent.includes('could not be downloaded or verified')`, 'digest failure stays visible and permits retry')
    assert.equal(realUpdater.hasPending(), false)
    await evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='Update').click()`)
  }
  await waitFor(`${dialog}?.querySelector('progress')?.value === 37 && ${dialog}.textContent.includes('Downloading update')`, 'English download progress')
  fs.writeFileSync(path.join(run, 'wallet-progress.png'), (await window.webContents.capturePage()).toPNG())
  await waitFor(`${dialog}?.textContent.includes('Your wallet will be updated when you restart it.')`, 'English restart notice')
  fs.writeFileSync(path.join(run, 'wallet-ready.png'), (await window.webContents.capturePage()).toPNG())
  for (const [language, message, filename] of [
    ['Deutsch', 'Deine Wallet wird beim nächsten Start aktualisiert.', 'wallet-ready-de.png'],
    ['Français', 'Ton portefeuille sera mis à jour au prochain démarrage.', 'wallet-ready-fr.png'],
  ]) {
    await evaluate(`${dialog}.querySelector('button').click()`)
    await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(language)}).click()`)
    await evaluate(`${arrow}.click()`)
    await waitFor(`${dialog}?.textContent.includes(${JSON.stringify(message)})`, `${language} restart notice in the same wallet session`)
    fs.writeFileSync(path.join(run, filename), (await window.webContents.capturePage()).toPNG())
  }
  assert.equal(downloadRequests, realUpdater ? 2 : 1)
  assert.equal(transferAttempts, 0)
  const result = { passed: true, realRenderer: true, realPreload: true, hiddenAtCurrentVersion: true,
    shownForNewerVersion: true, progress: 37, localized: ['en', 'de', 'fr'], restartNotice: true, transfers: 0,
    mockedDownload: true, realUpdatePipeline: Boolean(realUpdater), corruptDigestRejected: Boolean(realUpdater),
    delistingNoticeAbsent: true }
  if (realUpdater) fs.writeFileSync(path.join(profile, 'updater-profile-marker.txt'), 'isolated fixture data')
  fs.writeFileSync(path.join(run, 'wallet-gui-result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
  clearTimeout(watchdog)
  app.quit()
}).catch(error => {
  console.error(JSON.stringify({ passed: false, stage, error: error.message }))
  clearTimeout(watchdog)
  app.exit(1)
})
