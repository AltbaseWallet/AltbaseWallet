'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const { createJiti } = require('jiti')
const { QubicHelper } = require('@qubic-lib/qubic-ts-library/dist/qubicHelper')
const referenceCrypto = require('@qubic-lib/qubic-ts-library/dist/crypto').default
test('Qubic transaction IDs match independent KangarooTwelve digests and the SDK canonical encoder offline', async () => {
  const { qubicTransactionId } = await createJiti(__filename).import('../src/utils/qubicTransactionId.ts')
  const sdk = new QubicHelper()
  const { K12 } = await referenceCrypto
  for (const size of [144, 145, 256, 8192]) {
    const wire = Uint8Array.from({ length: size }, (_, i) => (i * 17 + size) & 255)
    const digest = new Uint8Array(32)
    K12(wire, digest, digest.length)
    const expected = await sdk.getHumanReadableBytes(digest)
    assert.equal(await qubicTransactionId(wire), expected)
    assert.match(expected, /^[a-z]{60}$/)
  }
  await assert.rejects(qubicTransactionId(new Uint8Array(143)), /Invalid/)
})
