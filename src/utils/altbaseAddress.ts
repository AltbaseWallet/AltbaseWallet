import network from '../../ops/backend/altbaseNetwork.json'

export const isAltbaseAccountAddress = (address: string) =>
  /^0x[0-9a-f]{2}[0-7][0-9a-f]{37}$/i.test(address) && address.toLowerCase().startsWith(network.zone)
