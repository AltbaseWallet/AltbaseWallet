import {
  QuaiHDWallet,
  QuaiTransaction,
  Zone,
  formatQuai,
  getAddress,
  parseQuai,
} from 'quais'
import { atomicAmountToBigInt, coinApiService } from './coinApiService'
import { ALTBASE_COIN_ID } from '../builtin-coins/altbase'
import altbaseNetwork from '../../ops/backend/altbaseNetwork.json'
import { quaiDebugLog } from '../utils/quaiDebugLog'
import { isValidAltbaseAddress, isValidQuaiAddress } from '../utils/quaiAddress'
import { assertApprovedSpend } from '../utils/sendFeePolicy'
import { submitIdentifiedTransaction } from '../utils/broadcastOutcome'

const QUAI_COIN_ID = 'quai'
const QUAI_NATIVE_TRANSFER_GAS = 21_000n
// Quai transfers can require more than the bare 21000 intrinsic depending on
// the route, so estimated sends keep a 60000 floor and fall back to the server's
// configured 80000 limit when estimateGas is unavailable. The larger value is a
// signing/broadcast reserve; the wallet balance preview should still use the
// native transfer gas actually charged by the network.
const QUAI_MIN_TRANSFER_GAS_LIMIT = 60_000n

const trimCoinText = (value: string, decimals = 12) => {
  const [whole, fraction = ''] = value.split('.')
  const trimmed = fraction.slice(0, decimals).replace(/0+$/, '')
  return trimmed ? `${whole}.${trimmed}` : whole
}

const ceilQuaiText = (wei: bigint, decimals = 8) => {
  const factor = 10n ** BigInt(18 - decimals)
  const rounded = wei === 0n ? 0n : ((wei + factor - 1n) / factor) * factor
  return trimCoinText(formatQuai(rounded), decimals)
}

const floorQuaiText = (wei: bigint, decimals = 8) => {
  const factor = 10n ** BigInt(18 - decimals)
  const rounded = (wei / factor) * factor
  return trimCoinText(formatQuai(rounded), decimals)
}

const ceilDiv = (value: bigint, divisor: bigint) =>
  value === 0n ? 0n : (value + divisor - 1n) / divisor

const precisionFor = (coinId: string) => coinId === ALTBASE_COIN_ID ? altbaseNetwork.decimals : 8
const weiPerBaseUnit = (decimals: number) => 10n ** BigInt(18 - decimals)
const validAddressFor = (coinId: string) => coinId === ALTBASE_COIN_ID ? isValidAltbaseAddress : isValidQuaiAddress

const ensureQuaiWallet = (mnemonic: string) => {
  const wallet = QuaiHDWallet.fromPhrase(mnemonic)
  const address = wallet.getNextAddressSync(0, Zone.Cyprus1).address
  return { wallet, address }
}

const parsePositiveBigInt = (value: unknown, fallback: bigint) => {
  try {
    const parsed = BigInt(String(value ?? ''))
    return parsed > 0n ? parsed : fallback
  } catch {
    return fallback
  }
}

type QuaiGasContext = {
  fee?: string | number
  gasPrice?: string | number | bigint
  gasLimit?: string | number | bigint
  estimatedGasUsed?: string
  source?: string
}

const gasLimitFromEstimate = (fee: { gasLimit?: string | number | bigint }) =>
  parsePositiveBigInt(fee.gasLimit, QUAI_MIN_TRANSFER_GAS_LIMIT)

const feeWeiFromEstimate = (fee: QuaiGasContext) => {
  try {
    const parsed = parseQuai(String(fee.fee ?? ''))
    if (parsed > 0n) return parsed
  } catch {
    // Fall back to gasPrice * gasLimit below.
  }
  return parsePositiveBigInt(fee.gasPrice, 0n) * gasLimitFromEstimate(fee)
}

const effectiveGasPlan = (
  context: QuaiGasContext,
  freshFee?: QuaiGasContext | null,
  feeCoin?: string,
) => {
  const estimateGasLimit = gasLimitFromEstimate(context)
  const signGasLimit = estimateGasLimit > QUAI_MIN_TRANSFER_GAS_LIMIT ? estimateGasLimit : QUAI_MIN_TRANSFER_GAS_LIMIT
  const estimatedGasUsed = parsePositiveBigInt(context.estimatedGasUsed, QUAI_NATIVE_TRANSFER_GAS)
  const expectedGasUsed = estimatedGasUsed <= signGasLimit ? estimatedGasUsed : signGasLimit
  const contextGasPrice = parsePositiveBigInt(context.gasPrice, 0n)
  const freshGasPrice = parsePositiveBigInt(freshFee?.gasPrice, 0n)
  const baseGasPrice = freshGasPrice > contextGasPrice ? freshGasPrice : contextGasPrice
  // Use the freshest server gas price directly. Adding local headroom makes
  // low-balance MAX sends impossible even when the node accepts the current fee.
  const networkGasPrice = baseGasPrice
  const gasPrice = feeCoin
    ? (() => {
        const requested = parseQuai(feeCoin) / signGasLimit
        return requested > networkGasPrice ? requested : networkGasPrice
      })()
    : networkGasPrice
  return {
    signGasLimit,
    gasPrice,
    reserveFeeWei: gasPrice * signGasLimit,
    feeWei: gasPrice * expectedGasUsed,
  }
}

type PreparedQuaiTransaction = {
  txid: string
  amountCoin: string
  feeCoin: string
}

export const quaiWalletService = {
  deriveAddress(mnemonic: string) {
    return ensureQuaiWallet(mnemonic).address
  },

  getPrivateKey(mnemonic: string) {
    const { wallet, address } = ensureQuaiWallet(mnemonic)
    return wallet.getPrivateKey(address)
  },

  isValidAddress(address: string) {
    return isValidQuaiAddress(address)
  },

  async estimateFee(coinId = QUAI_COIN_ID, options: {
    force?: boolean
    fromAddress?: string
    toAddress?: string
    amountCoin?: string
  } = {}) {
    const validate = validAddressFor(coinId)
    const from = options.fromAddress && validate(options.fromAddress) ? getAddress(options.fromAddress.trim()) : undefined
    const to = options.toAddress && validate(options.toAddress) ? getAddress(options.toAddress.trim()) : undefined
    const amountWei = (() => {
      if (!options.amountCoin || !/^\d+(\.\d+)?$/.test(options.amountCoin.trim())) return undefined
      try {
        const parsed = parseQuai(options.amountCoin.trim())
        return parsed > 0n ? parsed : undefined
      } catch {
        return undefined
      }
    })()
    const fee = from && to
      ? await coinApiService.getAccountTxContext(
          coinId,
          from,
          to,
          { valueWeiHex: amountWei === undefined ? undefined : `0x${amountWei.toString(16)}` },
        )
      : await coinApiService.getAccountFeeEstimate(coinId, 12_000, options)
    const plan = effectiveGasPlan(fee, null)
    const feeWei = plan.reserveFeeWei > 0n ? plan.reserveFeeWei : feeWeiFromEstimate(fee)
    const decimals = precisionFor(coinId)
    return {
      satoshis: Math.max(1, Number(ceilDiv(feeWei, weiPerBaseUnit(decimals)))),
      coin: ceilQuaiText(feeWei, decimals),
    }
  },

  async estimateMaxSend(coinId: string, address: string, feeCoin?: string, toAddress?: string) {
    const from = getAddress(address.trim())
    const recipient = toAddress && validAddressFor(coinId)(toAddress) ? getAddress(toAddress.trim()) : undefined
    const [balance, context, freshFee] = await Promise.all([
      coinApiService.getBalance(coinId, from, { priority: true }),
      coinApiService.getAccountTxContext(coinId, from, recipient),
      coinApiService.getAccountFeeEstimate(coinId, 8_000, { force: true }).catch(() => null),
    ])
    const rawSpendableBase = atomicAmountToBigInt(balance.balance_spendable ?? balance.balance)
    const spendableBase = rawSpendableBase > 0n ? rawSpendableBase : 0n
    const decimals = precisionFor(coinId)
    const factor = weiPerBaseUnit(decimals)
    const spendableWei = spendableBase * factor
    const { signGasLimit, gasPrice, reserveFeeWei, feeWei } = effectiveGasPlan(context, freshFee, feeCoin)
    const maxWei = spendableWei > reserveFeeWei ? spendableWei - reserveFeeWei : 0n
    quaiDebugLog('send.quai.maxPlan', {
      address,
      to: recipient,
      spendable: formatQuai(spendableWei),
      gasLimit: signGasLimit.toString(),
      gasPrice: gasPrice.toString(),
      reserveFee: formatQuai(reserveFeeWei),
      expectedFee: formatQuai(feeWei),
      fee: formatQuai(feeWei),
      amount: formatQuai(maxWei),
      context: {
        gasLimit: context.gasLimit,
        gasPrice: context.gasPrice,
        fee: context.fee,
        source: context.source,
      },
      freshFee: freshFee
        ? {
            gasLimit: freshFee.gasLimit,
            gasPrice: freshFee.gasPrice,
            fee: freshFee.fee,
            source: freshFee.source,
          }
        : null,
    })
    return {
      amountCoin: floorQuaiText(maxWei, decimals),
      feeCoin: ceilQuaiText(reserveFeeWei, decimals),
      feeSatoshis: Number(ceilDiv(reserveFeeWei, factor)),
    }
  },

  async send(params: {
    coinId: string
    mnemonic: string
    fromAddress: string
    toAddress: string
    amountCoin: string
    feeCoin?: string
    maxFeeCoin?: string
    sendMax?: boolean
    onPrepared?: (prepared: PreparedQuaiTransaction) => void | Promise<void>
  }) {
    if (!validAddressFor(params.coinId)(params.toAddress)) throw new Error('Invalid address for this account network')

    const { wallet, address } = ensureQuaiWallet(params.mnemonic)
    const fromAddress = getAddress((params.fromAddress || address).trim())
    const toAddress = getAddress(params.toAddress.trim())
    if (fromAddress.toLowerCase() !== address.toLowerCase()) {
      throw new Error('Quai address does not match this wallet')
    }

    const requestedValueWei = params.sendMax ? undefined : parseQuai(params.amountCoin)
    const [context, balance, freshFee] = await Promise.all([
      coinApiService.getAccountTxContext(
        params.coinId,
        fromAddress,
        toAddress,
        { valueWeiHex: requestedValueWei === undefined ? undefined : `0x${requestedValueWei.toString(16)}` },
      ),
      coinApiService.getBalance(params.coinId, fromAddress, { priority: true }),
      // Quai's network gas price drifts and the gateway caches it ~15 min, so the
      // tx-context price can be stale-low and the node bounces the send with
      // "incorrect or low gas price". Pull a forced fresh estimate too and take
      // the higher of the two.
      coinApiService.getAccountFeeEstimate(params.coinId, 8_000, { force: true }).catch(() => null),
    ])
    const isAltbase = params.coinId === ALTBASE_COIN_ID
    if (isAltbase && (context.chainId !== altbaseNetwork.chainId || context.genesisHash !== altbaseNetwork.genesisHash)) {
      throw new Error('Altbase transaction context is for a different chain')
    }
    // Preserve the approved MAX amount when the network price falls between
    // estimation and signing. The confirmed reserve bounds the signing price;
    // a price increase still has to pass assertApprovedSpend below.
    const approvedGasFee = params.feeCoin ?? (params.sendMax ? params.maxFeeCoin : undefined)
    const { signGasLimit, gasPrice, reserveFeeWei, feeWei } = effectiveGasPlan(context, freshFee, approvedGasFee)
    const rawSpendableBase = atomicAmountToBigInt(balance.balance_spendable ?? balance.balance)
    const spendableBase = rawSpendableBase > 0n ? rawSpendableBase : 0n
    const decimals = precisionFor(params.coinId)
    const spendableWei = spendableBase * weiPerBaseUnit(decimals)
    const valueWei = params.sendMax
      ? (() => {
          if (spendableWei <= reserveFeeWei) throw new Error('Insufficient balance for the amount and network fee')
          return parseQuai(floorQuaiText(spendableWei - reserveFeeWei, decimals))
        })()
      : requestedValueWei ?? parseQuai(params.amountCoin)
    if (valueWei + reserveFeeWei > spendableWei) {
      throw new Error('Insufficient balance for gas * price + value')
    }
    assertApprovedSpend({ actualFee: formatQuai(reserveFeeWei), maxFee: params.maxFeeCoin ?? params.feeCoin,
      actualAmount: formatQuai(valueWei), approvedAmount: params.amountCoin, sendMax: params.sendMax })
    quaiDebugLog('send.quai.gasPlan', {
      from: fromAddress,
      to: toAddress,
      sendMax: params.sendMax === true,
      requestedAmount: params.amountCoin,
      amount: formatQuai(valueWei),
      spendable: formatQuai(spendableWei),
      gasLimit: signGasLimit.toString(),
      gasPrice: gasPrice.toString(),
      reserveFee: formatQuai(reserveFeeWei),
      expectedFee: formatQuai(feeWei),
      fee: formatQuai(feeWei),
      context: {
        gasLimit: context.gasLimit,
        gasPrice: context.gasPrice,
        fee: context.fee,
        nonce: context.nonce,
        source: context.source,
      },
      freshFee: freshFee
        ? {
            gasLimit: freshFee.gasLimit,
            gasPrice: freshFee.gasPrice,
            fee: freshFee.fee,
            source: freshFee.source,
          }
        : null,
    })

    const signedTx = await wallet.signTransaction({
      type: 0,
      from: fromAddress,
      to: toAddress,
      value: valueWei,
      chainId: BigInt(context.chainId ?? 9),
      nonce: context.nonce,
      gasLimit: signGasLimit,
      gasPrice,
      data: '0x',
    })
    const txid = QuaiTransaction.from(signedTx).hash
    if (!txid) throw new Error('Quai wallet engine did not return a transaction hash')
    const amountCoin = floorQuaiText(valueWei, decimals)
    const feeCoin = ceilQuaiText(feeWei, decimals)
    await params.onPrepared?.({ txid, amountCoin, feeCoin })
    await submitIdentifiedTransaction(txid, () => coinApiService.broadcast(params.coinId, signedTx, txid))
    return {
      txid,
      amountCoin,
      feeCoin,
    }
  },
}
