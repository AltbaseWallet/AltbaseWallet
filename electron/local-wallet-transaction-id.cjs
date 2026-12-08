'use strict'

function isLocalWalletTransactionId(coin, value) {
  if (typeof value !== 'string') return false
  return coin === 'mwc' ? /^0[89][0-9a-f]{64}$/i.test(value) : /^[0-9a-f]{64}$/i.test(value)
}

module.exports = { isLocalWalletTransactionId }
