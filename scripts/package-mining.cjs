'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const tar = require('tar')
const { MiningModuleManager } = require('../electron/mining-module-manager.cjs')

async function main() {
  const project = path.resolve(__dirname, '..')
  const moduleDirectory = path.join(project, 'modules/mining')
  const output = path.join(project, 'artifacts')
  await fs.mkdir(output, { recursive: true })
  const stage = await fs.mkdtemp(path.join(output, '.mining-package-'))
  try {
    const app = { isPackaged: false, getAppPath: () => project, getPath: () => stage }
    const manager = new MiningModuleManager(app, {}, () => {})
    const manifest = await manager.verifyPackage(moduleDirectory, null, true)
    const files = ['package.manifest.json', ...manifest.files.map(file => file.path)].sort()
    assert.ok(files.every(file => !/wallet[ _-]?secret/i.test(file)))
    const release = path.join(stage, 'release')
    const verification = path.join(stage, 'verification')
    await fs.mkdir(release)
    await fs.mkdir(verification)
    const basename = 'altbase-mining-module-' + manifest.version
    const archiveName = basename + '.tar.gz'
    const manifestName = basename + '.manifest.json'
    const archive = path.join(release, archiveName)
    await tar.c({ cwd: moduleDirectory, gzip: true, file: archive, portable: true, noMtime: true, strict: true }, files)
    await tar.x({ cwd: verification, file: archive, strict: true })
    await manager.verifyPackage(verification, manifest)
    await fs.copyFile(path.join(verification, 'package.manifest.json'), path.join(release, manifestName))
    const sums = []
    for (const name of [archiveName, manifestName]) {
      const digest = createHash('sha256').update(await fs.readFile(path.join(release, name))).digest('hex')
      sums.push(digest + '  ' + name)
    }
    await fs.writeFile(path.join(release, 'SHA256SUMS'), sums.join('\n') + '\n')
    const destination = path.join(output, 'mining-' + manifest.version)
    await fs.rename(release, destination)
    console.log(JSON.stringify({ version: manifest.version, directory: destination, files: manifest.files.length }))
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
