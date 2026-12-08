export const ZANO_NATIVE_ASSET_ID = 'd6329b5b1f7c0805b5c345f4957554002a2f557845f64d7645dae0e051a6498a'

type PrivacySubtransfer = { amount?: string | number; asset_id?: string; is_income?: boolean }

export type PrivacySubtransfers = {
  subtransfers?: PrivacySubtransfer[]
  subtransfers_by_pid?: Array<{ subtransfers?: PrivacySubtransfer[] }>
}

const privacySubtransfers = (transfer: PrivacySubtransfers) => {
  const grouped = Array.isArray(transfer.subtransfers_by_pid) ? transfer.subtransfers_by_pid : []
  const items = (grouped.length
    ? grouped.flatMap(entry => Array.isArray(entry?.subtransfers) ? entry.subtransfers : [])
    : Array.isArray(transfer.subtransfers) ? transfer.subtransfers : []
  ).filter(item => item && typeof item === 'object')

  return { items, tagged: grouped.length > 0 || items.some(item => item.asset_id !== undefined) }
}

const isNativeZanoSubtransfer = (item: PrivacySubtransfer) =>
  typeof item.asset_id === 'string' && item.asset_id.toLowerCase() === ZANO_NATIVE_ASSET_ID

export const nativePrivacySubtransfers = (transfer: PrivacySubtransfers) => {
  const { items, tagged } = privacySubtransfers(transfer)
  return tagged ? items.filter(isNativeZanoSubtransfer) : items
}

export const isZanoForeignAssetTransfer = (transfer: PrivacySubtransfers) => {
  const { items } = privacySubtransfers(transfer)
  return items.length > 0 && items.every(item => typeof item.asset_id === 'string' && /^[a-f\d]{64}$/i.test(item.asset_id))
    && items.every(item => !isNativeZanoSubtransfer(item))
}
