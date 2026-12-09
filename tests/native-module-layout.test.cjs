'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { nativeModuleLayout } = require('../electron/native-module-layout.cjs')

test('older module metadata still makes the Zano core library available to the bridge', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'altbase-zano-layout-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const shared = path.join(root, '_core')
  const zano = path.join(root, 'zano')
  fs.mkdirSync(shared)
  fs.mkdirSync(zano)
  const suffix = { linux: '.so', darwin: '.dylib', win32: '.dll' }[process.platform]
  const prefix = process.platform === 'win32' ? '' : 'lib'
  const bridge = 'altbase_core_bridge' + (process.platform === 'win32' ? '.exe' : '')
  const filename = prefix + 'altbase_zano_core' + suffix
  fs.writeFileSync(path.join(zano, filename), 'fixture Zano library')
  fs.writeFileSync(path.join(shared, bridge), 'fixture bridge')
  fs.writeFileSync(path.join(shared, 'runtime-package.json'), JSON.stringify({
    schemaVersion: 1, target: `${process.platform}-${process.arch}`,
    bridge, libraryDirectories: ['zano'], adjacentLibraries: [],
  }))

  assert.equal(nativeModuleLayout(root).executable, fs.realpathSync(path.join(shared, bridge)))
  const source = fs.statSync(path.join(zano, filename))
  const linked = fs.statSync(path.join(shared, filename))
  assert.equal(linked.ino, source.ino)
  assert.equal(linked.dev, source.dev)
  assert.equal(nativeModuleLayout(root).executable, fs.realpathSync(path.join(shared, bridge)))
})
