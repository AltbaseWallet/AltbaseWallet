'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const { chooseAsset, createWalletUpdater, downloadAsset, prepareInstaller, versionIsNewer } = require('../electron/wallet-updater.cjs')

const version = '0.1.14'
const name = `Altbase-Wallet-Windows-x64-v${version}.msi`
const url = `https://github.com/AltbaseWallet/AltbaseWallet/releases/download/v${version}/${name}`
const body = Buffer.from('public fixture payload')
const sha256 = createHash('sha256').update(body).digest('hex')
const releaseAsset = { name, browser_download_url: url, state: 'uploaded', size: body.length, digest: `sha256:${sha256}` }

test('wallet updater selects only hashed official assets from the requested stable release', () => {
  const release = { tag_name: `v${version}`, assets: [releaseAsset] }
  assert.deepEqual(chooseAsset(release, version, 'win32'), { name, size: body.length, url, sha256 })
  assert.equal(chooseAsset(release, version, 'darwin'), null)
  assert.equal(chooseAsset({ ...release, prerelease: true }, version, 'win32'), null)
  assert.equal(chooseAsset({ ...release, assets: [{ ...releaseAsset, browser_download_url: 'https://implausible.invalid/asset.msi' }] }, version, 'win32'), null)
  assert.equal(chooseAsset({ ...release, assets: [{ ...releaseAsset, digest: undefined }] }, version, 'win32'), null)
  assert.equal(versionIsNewer(version, '0.1.13'), true)
  assert.equal(versionIsNewer(version, version), false)
  assert.equal(versionIsNewer('../0.1.15', version), false)
})

test('wallet update download reports progress, verifies size and digest, and refuses an unrelated redirect', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'altbase-update-test-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const asset = { url, size: body.length, sha256 }
  const result = path.join(directory, 'release.msi')
  const progress = []
  await downloadAsset(asset, result, (...event) => progress.push(event), async () => new Response(body))
  assert.deepEqual(await fs.readFile(result), body)
  assert.deepEqual(progress.at(-1), [body.length, body.length])
  const corrupt = path.join(directory, 'corrupt.msi')
  await assert.rejects(() => downloadAsset(asset, corrupt, () => {}, async () => new Response(Buffer.alloc(body.length))), /digest mismatch/)
  await assert.rejects(() => downloadAsset(asset, corrupt, () => {}, async () => new Response(null, {
    status: 302, headers: { Location: 'https://implausible.invalid/asset.msi' },
  })), /Untrusted update download URL/)
})

test('a short response retries its byte range and the completed download matches the release digest', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'altbase-update-range-test-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const firstRangeBytes = 8 * 1024 ** 2
  const payload = Buffer.concat([Buffer.alloc(firstRangeBytes, 10), body])
  const asset = { url, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }
  const requested = []
  const progress = []
  const filename = path.join(directory, 'release.bin')
  await downloadAsset(asset, filename, received => progress.push(received), async (_input, options) => {
    requested.push(options.headers.Range)
    const [, start, end] = options.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number)
    const complete = payload.subarray(start, end + 1)
    const data = requested.length === 2 ? complete.subarray(0, 3) : complete
    return new Response(data, { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${payload.length}` } })
  })
  assert.deepEqual(requested, [`bytes=0-${firstRangeBytes-1}`, `bytes=${firstRangeBytes}-${payload.length-1}`, `bytes=${firstRangeBytes}-${payload.length-1}`])
  assert.deepEqual(progress, [firstRangeBytes,payload.length])
  assert.equal((await fs.stat(filename)).size, payload.length)
  assert.equal(createHash('sha256').update(await fs.readFile(filename)).digest('hex'), asset.sha256)
  await assert.rejects(() => downloadAsset(asset, path.join(directory, 'wrong-range.bin'), () => {}, async () =>
    new Response(body, { status: 206, headers: { 'Content-Range': `bytes 1-${body.length}/${payload.length}` } })), /range mismatch/)
})

test('a development wallet cannot queue an installer or claim an update is ready', async () => {
  const progress = []
  const updater = createWalletUpdater({ isPackaged: false, getVersion: () => '0.1.13' }, state => progress.push(state.phase))
  assert.equal((await updater.download(version)).phase, 'manual')
  assert.deepEqual(progress, ['downloading', 'manual'])
  assert.equal(updater.hasPending(), false)
})

test('AppImage updates keep the original path and replace only that file after process exit', { skip: process.platform !== 'linux' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'altbase-appimage-update-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const stage = path.join(root, '.altbase-update-stage')
  await fs.mkdir(stage)
  const target = path.join(root, 'Altbase Wallet.AppImage')
  const candidate = path.join(stage, 'new.AppImage')
  const header = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0x41, 0x49, 2])
  const original = Buffer.concat([header, Buffer.from('old fixture')])
  const next = Buffer.concat([header, Buffer.from('new fixture')])
  await fs.writeFile(target, original, { mode: 0o755 })
  await fs.writeFile(candidate, next, { mode: 0o600 })
  const imageName = `Altbase-Wallet-Linux-x64-v${version}.AppImage`
  const image = { ...releaseAsset, name: imageName, browser_download_url: url.replace(name, imageName) }
  assert.equal(chooseAsset({ tag_name: `v${version}`, assets: [image] }, version, 'linux'), null)
  assert.equal(chooseAsset({ tag_name: `v${version}`, assets: [image] }, version, 'linux', 'appimage').name, imageName)
  const installer = await prepareInstaller({ kind: 'appimage', path: target }, stage, candidate)
  assert.deepEqual(await fs.readFile(target), original)
  const modulePath = require.resolve('../electron/wallet-updater.cjs')
  await promisify(execFile)(process.execPath, ['-e', `require(${JSON.stringify(modulePath)}).applyAfterExit(JSON.parse(process.argv[1])).catch(error => { console.error(error.message); process.exitCode = 1 })`, JSON.stringify(installer)])
  for (let attempt = 0; attempt < 30 && (await fs.readFile(target)).equals(original); attempt++) await delay(100)
  assert.deepEqual(await fs.readFile(target), next)
  assert.notEqual((await fs.stat(target)).mode & 0o100, 0)
  await assert.rejects(fs.stat(stage), { code: 'ENOENT' })
})
