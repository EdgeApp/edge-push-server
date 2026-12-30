import {
  asArray,
  asCodec,
  asDate,
  asEither,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner
} from 'cleaners'
import { base64 } from 'rfc4648'

import { base58 } from '../util/base58'
import { isSafeCouchId } from '../util/couchId'
import {
  AddressBalanceTrigger,
  AllTrigger,
  AnyTrigger,
  BroadcastTx,
  PriceChangeTrigger,
  PriceLevelTrigger,
  PushEventState,
  PushMessage,
  PushTrigger,
  PushTriggerState,
  TxConfirmTrigger
} from './pushTypes'

export const asBase58 = asCodec(
  raw => base58.parse(asString(raw)),
  clean => base58.stringify(clean)
)

export const asBase64 = asCodec(
  raw => base64.parse(asString(raw)),
  clean => base64.stringify(clean)
)

/**
 * A device id from an untrusted source. This becomes a CouchDB document id.
 * Blank ids are allowed, since `getDeviceById` handles those.
 */
export const asDeviceId: Cleaner<string> = raw => {
  const clean = asString(raw)
  if (clean !== '' && !isSafeCouchId(clean)) {
    throw new TypeError('Invalid deviceId')
  }
  return clean
}

export const asAddressBalanceTrigger = asObject<AddressBalanceTrigger>({
  type: asValue('address-balance'),
  pluginId: asString,
  tokenId: asOptional(asString),
  address: asString,
  aboveAmount: asOptional(asString), // Satoshis or Wei or such
  belowAmount: asOptional(asString) // Satoshis or Wei or such
})

export const asAllTrigger = asObject<AllTrigger>({
  type: asValue('all'),
  triggers: asArray(raw => asPushTrigger(raw))
})

export const asAnyTrigger = asObject<AnyTrigger>({
  type: asValue('any'),
  triggers: asArray(raw => asPushTrigger(raw))
})

export const asPriceChangeTrigger = asObject<PriceChangeTrigger>({
  type: asValue('price-change'),
  pluginId: asOptional(asString),
  currencyPair: asString, // From our rates server
  directions: asOptional(asArray(asString)), // [hourUp, hourDown, dayUp, dayDown]
  dailyChange: asOptional(asNumber), // Percentage
  hourlyChange: asOptional(asNumber) // Percentage
})

export const asPriceLevelTrigger = asObject<PriceLevelTrigger>({
  type: asValue('price-level'),
  currencyPair: asString, // From our rates server
  aboveRate: asOptional(asNumber),
  belowRate: asOptional(asNumber)
})

export const asTxConfirmTrigger = asObject<TxConfirmTrigger>({
  type: asValue('tx-confirm'),
  pluginId: asString,
  confirmations: asNumber,
  txid: asString
})

export const asPushTrigger: Cleaner<PushTrigger> = asEither(
  asAddressBalanceTrigger,
  asAllTrigger,
  asAnyTrigger,
  asPriceChangeTrigger,
  asPriceLevelTrigger,
  asTxConfirmTrigger
)

export const asPushTriggerState: Cleaner<PushTriggerState> = asOptional(
  asEither(
    asArray(raw => asPushTriggerState(raw)),
    asDate
  )
)

export const asBroadcastTx = asObject<BroadcastTx>({
  pluginId: asString,
  rawTx: asBase64
})

export const asPushMessage = asObject<PushMessage>({
  title: asOptional(asString),
  body: asOptional(asString),
  data: asOptional(asObject(asString))
})

/**
 * Event text comes from the app, since that knows the user's language.
 * It never contains links.
 */
const asEventText: Cleaner<string> = raw => {
  const clean = asString(raw)
  if (clean.length > 500 || clean.includes('://')) {
    throw new TypeError('Invalid push message text')
  }
  return clean
}

/**
 * A push message for an event that the app creates.
 * This only allows what the app itself sends. In particular, the `marketing`
 * data type would open a link, so that is only for the marketing endpoint.
 */
export const asEventPushMessage = asObject<PushMessage>({
  title: asOptional(asEventText),
  body: asOptional(asEventText),
  data: asOptional(
    asObject({
      type: asValue('price-change'),
      pluginId: asString
    })
  )
})

export const asPushEventState: Cleaner<PushEventState> = asValue(
  'waiting',
  'cancelled',
  'triggered',
  'hidden'
)
