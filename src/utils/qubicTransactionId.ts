import { k12 } from '@noble/hashes/sha3-addons'
import { QubicHelper } from '@qubic-lib/qubic-ts-library/dist/qubicHelper'

const helper = new QubicHelper()

/** The SDK hashes the complete signed wire bytes before encoding the ID. */
export async function qubicTransactionId(signed: Uint8Array): Promise<string> {
  if (!(signed instanceof Uint8Array) || signed.length < 144 || signed.length > 1024 * 1024) throw new Error('Invalid Qubic transaction bytes')
  return helper.getHumanReadableBytes(k12(signed))
}
