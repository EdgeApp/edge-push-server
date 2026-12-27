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

/**
 * A send carries the device's API key and token, which it has checked.
 */
export type Delivery =
  | { send: true; apiKey: string; deviceToken: string }
  | { send: false; reason: DeliverySkipReason }

/**
 * True if the device has a token Firebase can send to.
 * Some devices register with an empty string for a token rather than none
 * at all. Firebase rejects those with "Exactly one of topic, token or
 * condition is required", so they count as having none.
 */
export function hasToken<T extends Pick<Device, 'deviceToken'>>(
  device: T
): device is T & { deviceToken: string } {
  return device.deviceToken != null && device.deviceToken !== ''
}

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
  const { apiKey, ignoreMarketing, ignorePriceChanges } = device

  if (message.isMarketing && ignoreMarketing) {
    return { send: false, reason: 'marketing-off' }
  }
  if (message.isPriceChange && ignorePriceChanges) {
    return { send: false, reason: 'price-changes-off' }
  }
  if (apiKey == null) return { send: false, reason: 'no-api-key' }
  if (!hasToken(device)) return { send: false, reason: 'no-token' }
  return { send: true, apiKey, deviceToken: device.deviceToken }
}
