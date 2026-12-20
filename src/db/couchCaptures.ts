import {
  asBoolean,
  asObject,
  asOptional,
  asString,
  asValue,
  uncleaner
} from 'cleaners'
import { randomBytes } from 'crypto'
import {
  asMaybeConflictError,
  DatabaseSetup,
  makeMangoIndex
} from 'edge-server-tools'
import { base64 } from 'rfc4648'

import { Device } from '../types/pushTypes'
import { Delivery, hasToken } from '../util/delivery'
import { SendableMessage } from '../util/pushSender'
import { DbConnections } from './dbConnections'

/**
 * A message that a capture-only server would have sent to one device,
 * or decided not to send. The device token itself is never stored.
 */
export const asCapture = asObject({
  _id: asString,
  messageId: asOptional(asString),
  capturedAt: asString,
  deviceId: asString,
  loginId: asOptional(asString),
  apiKey: asOptional(asString),
  hasToken: asBoolean,
  title: asString,
  body: asString,
  data: asObject(asString),
  isPriceChange: asBoolean,
  isMarketing: asBoolean,
  outcome: asValue('captured', 'skipped'),
  reason: asOptional(
    asValue('marketing-off', 'price-changes-off', 'no-api-key', 'no-token')
  )
})
export type Capture = ReturnType<typeof asCapture>
export const wasCapture = uncleaner(asCapture)

export const couchCapturesSetup: DatabaseSetup = {
  name: 'push-captures',
  documents: {
    // CouchDB uses a Mango index only for a selector naming all its fields,
    // so each field the captures are read by has its own:
    '_design/loginId': makeMangoIndex('loginId', ['loginId']),
    '_design/deviceId': makeMangoIndex('deviceId', ['deviceId'])
  }
}

/**
 * Builds the record of one would-be send. With the queued message's id, the
 * capture's id is the message id and device id, the same on every delivery
 * of that message. Without one, it is the time, device id and random bytes.
 */
export function makeCapture(opts: {
  date: Date
  device: Pick<Device, 'deviceId' | 'apiKey' | 'deviceToken'>
  delivery: Delivery
  loginId?: Uint8Array
  message: SendableMessage
  messageId?: string
}): Capture {
  const { date, device, delivery, loginId, message, messageId } = opts
  const capturedAt = date.toISOString()

  return {
    _id:
      messageId != null
        ? `${messageId}-${device.deviceId}`
        : `${capturedAt}-${device.deviceId}-${randomBytes(4).toString('hex')}`,
    messageId,
    capturedAt,
    deviceId: device.deviceId,
    loginId: loginId == null ? undefined : base64.stringify(loginId),
    apiKey: device.apiKey,
    hasToken: hasToken(device),
    title: message.title ?? '',
    body: message.body ?? '',
    data: message.data ?? {},
    isPriceChange: message.isPriceChange,
    isMarketing: message.isMarketing,
    outcome: delivery.send ? 'captured' : 'skipped',
    reason: delivery.send ? undefined : delivery.reason
  }
}

/**
 * Writes a capture to the `push-captures` database. A capture whose id is
 * already there was written by an earlier delivery of the same message, so
 * it is left as it is.
 */
export async function saveCapture(
  connections: DbConnections,
  capture: Capture
): Promise<void> {
  const db = connections.couch.use(couchCapturesSetup.name)
  await db.insert(wasCapture(capture)).catch(error => {
    if (asMaybeConflictError(error) != null) return
    throw error
  })
}
