import { Device } from '../types/pushTypes'
import { SendableMessage } from './pushSender'

/**
 * Why a device does not receive a message.
 */
export type DeliverySkipReason =
  | 'marketing-off'
  | 'price-changes-off'
  | 'no-api-key'
  | 'no-token'

export type Delivery =
  | { send: true }
  | { send: false; reason: DeliverySkipReason }

/**
 * Decides whether a message should go to a device.
 * The checks run in a fixed order, and the first one that fails names the
 * reason.
 */
export function deliveryOf(
  device: Pick<
    Device,
    'apiKey' | 'deviceToken' | 'ignoreMarketing' | 'ignorePriceChanges'
  >,
  message: Pick<SendableMessage, 'isMarketing' | 'isPriceChange'>
): Delivery {
  const { apiKey, deviceToken, ignoreMarketing, ignorePriceChanges } = device

  if (message.isMarketing && ignoreMarketing) {
    return { send: false, reason: 'marketing-off' }
  }
  if (message.isPriceChange && ignorePriceChanges) {
    return { send: false, reason: 'price-changes-off' }
  }
  if (apiKey == null) return { send: false, reason: 'no-api-key' }
  // Some devices register with an empty string for a token rather than none
  // at all. Firebase rejects those with "Exactly one of topic, token or
  // condition is required", so treat them as missing:
  if (deviceToken == null || deviceToken === '') {
    return { send: false, reason: 'no-token' }
  }
  return { send: true }
}
