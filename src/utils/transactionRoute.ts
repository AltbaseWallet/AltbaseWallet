import type { Transaction } from '../types/transaction'

export const transactionRoute = ({ coinId, txHash }: Pick<Transaction, 'coinId' | 'txHash'>) =>
  `/app/tx/${encodeURIComponent(txHash)}?${new URLSearchParams({ coin: coinId })}`

export const matchesTransactionRoute = (transaction: Transaction, txId?: string, coinId?: string | null) =>
  (!coinId || transaction.coinId === coinId) && (transaction.txHash === txId || transaction.id === txId)
