'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { promisify } = require('node:util')

const exec = promisify(execFile)
const repository = 'AltbaseWallet/AltbaseWallet'
const maxAssetBytes = 1024 ** 3
const downloadIdleMilliseconds = 90_000
const maxDownloadMilliseconds = 45 * 60_000
const downloadPartBytes = 8 * 1024 ** 2
const stableVersion = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/
const archiveHost = url => url.hostname === 'github.com' || url.hostname === 'release-assets.githubusercontent.com'
  || url.hostname === 'objects.githubusercontent.com'

function versionIsNewer(version, current) {
  if (typeof version !== 'string' || !stableVersion.test(version) || !stableVersion.test(current)) return false
  const left = version.split('.').map(Number), right = current.split('.').map(Number)
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] > right[i]
  return false
}

function chooseAsset(release, version, platform, kind) {
  if (release?.tag_name !== `v${version}` || release.draft || release.prerelease || !Array.isArray(release.assets)) return null
  const names = {
    win32: [`Altbase-Wallet-Windows-x64-v${version}.msi`, `Altbase-Wallet-Windows-v${version}.zip`],
    linux: kind === 'appimage'
      ? [`Altbase-Wallet-Linux-x64-v${version}.AppImage`, 'Altbase-Wallet-Ubuntu24.AppImage']
      : [`Altbase-Wallet-Linux-x64-v${version}.tar.gz`],
    darwin: [`Altbase-Wallet-macOS-universal-v${version}.zip`],
  }[platform] || []
  for (const name of names) {
    const url = `https://github.com/${repository}/releases/download/v${version}/${name}`
    const asset = release.assets.find(entry => entry?.name === name && entry.state === 'uploaded'
      && entry.browser_download_url === url && /^sha256:[a-f0-9]{64}$/i.test(entry.digest)
      && Number.isSafeInteger(entry.size) && entry.size > 0 && entry.size <= maxAssetBytes)
    if (asset) return { name, url, size: asset.size, sha256: asset.digest.slice(7).toLowerCase() }
  }
  return null
}

async function assetResponse(asset, request, signal, refresh, range) {
  let url = new URL(asset.url)
  for (let redirects = 0; redirects < 4; redirects++) {
    if (url.protocol !== 'https:' || !archiveHost(url) || url.username || url.password || url.port) throw Error('Untrusted update download URL')
    const response = await request(url, { signal, redirect: 'manual', headers: { Range: range, 'Accept-Encoding': 'identity' } })
    refresh()
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw Error('Missing update download redirect')
    url = new URL(location, url)
  }
  throw Error('Too many update download redirects')
}

async function fetchPart(asset, start, end, request, signal, refresh) {
  const response = await assetResponse(asset, request, signal, refresh, `bytes=${start}-${end}`)
  if (response.status === 200 && start === 0 && response.body) return { full: response.body }
  if (response.status !== 206 || !response.body) {
    await response.body?.cancel()
    if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TypeError('Temporary update download failure')
    throw Error('Update download failed')
  }
  const bytes = end - start + 1
  if (response.headers.get('content-range') !== `bytes ${start}-${end}/${asset.size}`) {
    await response.body.cancel()
    throw Error('Update download range mismatch')
  }
  const buffer = Buffer.allocUnsafe(bytes)
  let offset = 0
  for await (const chunk of Readable.fromWeb(response.body)) {
    refresh()
    if (offset + chunk.length > buffer.length) throw Error('Update download range size mismatch')
    buffer.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== bytes) throw new TypeError('Incomplete update download range')
  return { buffer }
}

async function downloadAsset(asset, filename, report, request = fetch, externalSignal) {
  const idle = new AbortController()
  const idleTimer = setTimeout(() => idle.abort(Error('Update download stopped receiving data')), downloadIdleMilliseconds)
  idleTimer.unref()
  const signal = AbortSignal.any([idle.signal, AbortSignal.timeout(maxDownloadMilliseconds), ...(externalSignal ? [externalSignal] : [])])
  const refresh = () => idleTimer.refresh()
  try {
    const hash = createHash('sha256')
    let received = 0
    while (received < asset.size) {
      const end = Math.min(asset.size, received + downloadPartBytes) - 1
      let part
      for (let attempt = 0; ; attempt++) {
        try { part = await fetchPart(asset, received, end, request, signal, refresh); break }
        catch (error) {
          if (attempt === 2 || signal.aborted || !(error instanceof TypeError)) throw error
        }
      }
      if (part.full) {
        let lastReport = 0
        const verify = new Transform({ transform(chunk, _encoding, done) {
          refresh()
          received += chunk.length
          if (received > asset.size) return done(Error('Update package size mismatch'))
          hash.update(chunk)
          if (Date.now() - lastReport >= 150 || received === asset.size) {
            lastReport = Date.now()
            report(received, asset.size)
          }
          done(null, chunk)
        } })
        await pipeline(Readable.fromWeb(part.full), verify, fs.createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal })
        break
      }
      await fs.promises.writeFile(filename, part.buffer, { flag: received ? 'a' : 'wx', mode: 0o600, signal })
      hash.update(part.buffer)
      received += part.buffer.length
      report(received, asset.size)
    }
    if (received !== asset.size || hash.digest('hex') !== asset.sha256) throw Error('Update package digest mismatch')
  } finally { clearTimeout(idleTimer) }
}

async function installTarget(app) {
  if (!app.isPackaged) return null
  const executable = await fs.promises.realpath(process.execPath)
  if (process.platform === 'win32' && process.arch === 'x64') {
    const { stdout } = await exec(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'), [
      'query', 'HKCU\\Software\\Altbase\\Wallet', '/v', 'InstallDirectory',
    ], { windowsHide: true, timeout: 5000 })
    const installed = stdout.match(/\bInstallDirectory\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim()
    if (!installed || !path.isAbsolute(installed)) return null
    const directory = await fs.promises.realpath(installed)
    return directory.toLowerCase() === path.dirname(executable).toLowerCase() ? { path: directory, kind: 'msi' } : null
  }
  if (process.platform === 'linux' && process.arch === 'x64' && process.env.APPIMAGE && process.env.APPDIR) {
    const mounted = await fs.promises.realpath(process.env.APPDIR)
    if (!executable.startsWith(mounted + path.sep) || !path.isAbsolute(process.env.APPIMAGE)) return null
    const image = await fs.promises.realpath(process.env.APPIMAGE)
    await validateAppImage(image)
    await fs.promises.access(path.dirname(image), fs.constants.W_OK)
    return { path: image, kind: 'appimage' }
  }
  const directory = process.platform === 'darwin' ? path.resolve(executable, '../../..') : path.dirname(executable)
  if (process.platform === 'linux') {
    if (process.arch !== 'x64' || path.basename(executable) !== 'altcoinwallet-bin') return null
    await fs.promises.access(path.join(directory, 'altcoinwallet'), fs.constants.X_OK)
  } else if (process.platform !== 'darwin' || path.basename(directory) !== 'Altbase Wallet.app') return null
  await fs.promises.access(path.dirname(directory), fs.constants.W_OK)
  const entry = process.platform === 'darwin' ? 'Contents/Resources/app.asar' : 'resources/app.asar'
  await fs.promises.access(path.join(directory, entry), fs.constants.R_OK)
  return { path: directory, kind: 'directory' }
}

async function fileDigest(filename) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk)
  return hash.digest('hex')
}

async function validateAppImage(filename) {
  const file = await fs.promises.open(filename, 'r')
  try {
    const header = Buffer.alloc(11)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    const info = await file.stat()
    if (!info.isFile() || bytesRead !== 11 || header.subarray(0, 4).compare(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
      || header[8] !== 0x41 || header[9] !== 0x49 || header[10] !== 2) throw Error('Invalid AppImage executable')
    return info.mode
  } finally { await file.close() }
}

async function prepareInstaller(target, directory, archive, asset, version) {
  if (target.kind === 'msi') {
    let msi = archive
    if (asset.name.endsWith('.zip')) {
      const name = `Altbase-Wallet-Windows-x64-v${version}.msi`
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      const { stdout } = await exec(tar, ['-tf', archive], { timeout: 30_000, windowsHide: true })
      if (stdout.trim() !== name) throw Error('Unexpected MSI archive contents')
      await exec(tar, ['-xf', archive, '-C', directory, '--', name], { timeout: 120_000, windowsHide: true })
      msi = path.join(directory, name)
    }
    if (!(await fs.promises.lstat(msi)).isFile()) throw Error('Invalid MSI file')
    return { msi, digest: await fileDigest(msi), directory }
  }
  if (target.kind === 'appimage') {
    await validateAppImage(archive)
    const mode = await validateAppImage(target.path)
    await fs.promises.chmod(archive, (mode & 0o777) | 0o100)
    return { image: archive, target: target.path, directory }
  }
  const mac = process.platform === 'darwin'
  const name = mac ? 'Altbase Wallet.app' : 'linux-unpacked'
  if (mac) await exec('/usr/bin/ditto', ['-x', '-k', archive, directory], { timeout: 120_000 })
  else {
    await require('tar').x({ file: archive, cwd: directory, strict: true,
      filter: entry => entry === name || entry.startsWith(`${name}/`) })
  }
  const candidate = path.join(directory, name)
  if (!(await fs.promises.lstat(candidate)).isDirectory()) throw Error('Invalid update application folder')
  await fs.promises.access(path.join(candidate, mac ? 'Contents/Resources/app.asar' : 'resources/app.asar'))
  await fs.promises.access(path.join(candidate, mac ? 'Contents/MacOS/Altbase Wallet' : 'altcoinwallet'), fs.constants.X_OK)
  await fs.promises.unlink(archive)
  return { target: target.path, candidate, directory }
}

async function launchWindowsInstaller(installer) {
  const quote = value => `'${value.replaceAll("'", "''")}'`
  const command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const task = `AltbaseWalletUpdate-${randomUUID()}`
  const status = path.join(installer.directory, 'installer-status.txt')
  const encoded = script => Buffer.from(script, 'utf16le').toString('base64')
  const installerScript = `$ErrorActionPreference='Stop'
$trace=${quote(status)}
try {
  Set-Content -LiteralPath $trace -Value 'Waiting for wallet to exit'
  Wait-Process -Id ${process.pid} -Timeout 45 -ErrorAction SilentlyContinue
  if (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { exit 1 }
  $installer=${quote(installer.msi)}
  Set-Content -LiteralPath $trace -Value 'Verifying staged MSI'
  if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant() -ne ${quote(installer.digest)}) { exit 2 }
  Set-Content -LiteralPath $trace -Value 'Running Windows Installer'
  $log=Join-Path ${quote(installer.directory)} 'installer.log'
  $result=Start-Process -FilePath "$env:SystemRoot\\System32\\msiexec.exe" -ArgumentList @('/i',('"'+$installer+'"'),'/passive','/norestart','/L*',('"'+$log+'"')) -Wait -PassThru
  if ($result.ExitCode -in @(0,3010,1641)) { Remove-Item -LiteralPath ${quote(installer.directory)} -Recurse -Force }
  else { Set-Content -LiteralPath $trace -Value ('Windows Installer exit '+$result.ExitCode) }
  exit $result.ExitCode
} catch {
  Set-Content -LiteralPath $trace -Value ('Installer failed: '+$_.Exception.Message)
  exit 3
} finally {
  Unregister-ScheduledTask -TaskName ${quote(task)} -Confirm:$false -ErrorAction SilentlyContinue
}`
  // Windows can terminate an installer's descendant processes when Electron exits.
  // Run a one-time installer outside the wallet's process tree.
  const register = `$ErrorActionPreference='Stop'
$task=${quote(task)}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal=New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$action=New-ScheduledTaskAction -Execute ${quote(command)} -Argument ${quote('-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + encoded(installerScript))}
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
try {
  Register-ScheduledTask -TaskName $task -Principal $principal -Action $action -Settings $settings | Out-Null
  Start-ScheduledTask -TaskName $task
  $deadline=(Get-Date).AddSeconds(12)
  while (!(Test-Path -LiteralPath ${quote(status)})) {
    if ((Get-Date) -ge $deadline) { throw 'Windows Installer helper did not start' }
    Start-Sleep -Milliseconds 100
  }
} catch {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  throw
}`
  await exec(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(register)], {
    timeout: 25_000,
    windowsHide: true,
  })
}

function applyAfterExit(installer) {
  if (installer.msi) return launchWindowsInstaller(installer)
  let args
  const command = '/bin/sh'
  const wait = `
    i=0
    while kill -0 "$1" 2>/dev/null; do
      [ "$i" -lt 45 ] || exit 1
      i=$((i + 1))
      sleep 1
    done`
  if (installer.image) {
    args = ['-c', `${wait}
      [ -f "$2" ] && [ -f "$3" ] && [ ! -L "$3" ] || exit 2
      mv -fT -- "$2" "$3" || exit 3
      rmdir -- "$4"`, 'altbase-wallet-update', String(process.pid), installer.image, installer.target, installer.directory]
  } else args = ['-c', `${wait}
    [ -d "$2" ] && [ -d "$3" ] && [ ! -e "$4" ] || exit 2
    mv "$3" "$4" || exit 3
    if ! mv "$2" "$3"; then
      mv "$4" "$3"
      exit 4
    fi`, 'altbase-wallet-update', String(process.pid), installer.candidate, installer.target, path.join(installer.directory, 'previous')]
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

function createWalletUpdater(app, emit, { resolveTarget = installTarget, request = fetch } = {}) {
  let state = { phase: 'idle' }
  let pending = null
  let downloadTask = null
  const report = next => { state = next; emit(next) }
  async function prepareUpdate(version, signal) {
    let directory
    try {
      const target = await resolveTarget(app).catch(() => null)
      signal.throwIfAborted()
      if (!target) { report({ phase: 'manual', version }); return state }
      const response = await request(`https://api.github.com/repos/${repository}/releases/tags/v${version}`, {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        headers: { Accept: 'application/vnd.github+json' },
      })
      if (!response.ok) throw Error('Could not verify the wallet release')
      const asset = chooseAsset(await response.json(), version, process.platform, target.kind)
      if (!asset) { report({ phase: 'manual', version }); return state }
      const parent = target.kind === 'msi' ? app.getPath('temp') : path.dirname(target.path)
      directory = await fs.promises.mkdtemp(path.join(parent, '.altbase-update-'))
      const filename = path.join(directory, asset.name)
      await downloadAsset(asset, filename, (received, total) => report({ phase: 'downloading', version, received, total }), request, signal)
      const installer = await prepareInstaller(target, directory, filename, asset, version)
      signal.throwIfAborted()
      pending = installer
      report({ phase: 'ready', version, received: asset.size, total: asset.size })
    } catch {
      if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined)
      report(signal.aborted ? { phase: 'idle' } : { phase: 'failed', version })
    }
    return state
  }
  return {
    status: () => state,
    hasPending: () => Boolean(pending || downloadTask),
    async download(version) {
      if (downloadTask || pending) return state
      if (!versionIsNewer(version, app.getVersion())) throw Error('Invalid wallet update version')
      report({ phase: 'downloading', version, received: 0, total: 0 })
      const controller = new AbortController()
      const done = prepareUpdate(version, controller.signal).finally(() => { downloadTask = null })
      downloadTask = { controller, done }
      return done
    },
    async launchPending() {
      if (downloadTask) {
        downloadTask.controller.abort()
        await downloadTask.done
      }
      if (!pending) return
      const installer = pending
      try { await applyAfterExit(installer); pending = null }
      catch (error) {
        pending = null
        await fs.promises.rm(installer.directory, { recursive: true, force: true }).catch(() => undefined)
        report({ phase: 'failed', version: state.version })
        throw Error('Could not launch the wallet updater', { cause: error })
      }
    },
  }
}

module.exports = { createWalletUpdater, chooseAsset, downloadAsset, versionIsNewer, prepareInstaller, applyAfterExit }
