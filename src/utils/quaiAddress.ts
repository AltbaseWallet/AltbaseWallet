import { isAddress, isQuaiAddress } from 'quais'
import { isAltbaseAccountAddress } from './altbaseAddress'

export const isValidQuaiAddress = (address: string) => {
  const normalized = address.trim()
  return isAddress(normalized) && isQuaiAddress(normalized)
}

export const isValidAltbaseAddress = (address: string) => {
  const normalized = address.trim()
  return isAltbaseAccountAddress(normalized) && isValidQuaiAddress(normalized)
}
