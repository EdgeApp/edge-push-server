import { AMQPProperties } from '@cloudamqp/amqp-client'
import {
  asBoolean,
  asJSON,
  asMaybe,
  asObject,
  asOptional,
  asString,
  uncleaner
} from 'cleaners'
import { randomUUID } from 'crypto'

import { DbConnections } from '../db/dbConnections'
import { serverConfig } from '../serverConfig'
import {
  asBase64,
  asEventPushMessage,
  asPushMessage
} from '../types/pushCleaners'
import { Device, PushEvent, PushMessage } from '../types/pushTypes'
import { isKnownEventText } from './eventText'
import { logger } from './logger'

export interface SendableMessage extends PushMessage {
  /** Some devices ignore these messages: */
  readonly isPriceChange: boolean
  readonly isMarketing: boolean
}

export const asSendableMessage = asObject<SendableMessage>({
  ...asPushMessage.shape,
  isPriceChange: asBoolean,
  isMarketing: asBoolean
})

export const asRabbitMessage = asJSON(
  asObject({
    // What devices are we sending to:
    deviceId: asOptional(asString),
    loginId: asOptional(asBase64),

    // What we are sending:
    message: asSendableMessage
  })
)
const wasRabbitMessage = uncleaner(asRabbitMessage)

/**
 * Queues up a message to be sent to a device.
 * The priority should be 0-5, with the default being 0.
 * Higher priority messages jump to the front of the line.
 */
export interface PushSender {
  sendToEvent: (
    event: PushEvent,
    message: SendableMessage,
    priority?: number
  ) => Promise<void>

  sendToLogin: (
    loginId: Uint8Array,
    message: SendableMessage,
    priority?: number
  ) => Promise<void>

  sendToDevice: (
    device: Device,
    message: SendableMessage,
    priority?: number
  ) => Promise<void>
}

/**
 * Creates a push notification sender object.
 */
export function makePushSender(connections: DbConnections): PushSender {
  // Persistent delivery:
  const deliveryMode = 2

  // A capture-only server also tags each message with an id, so
  // publishDaemon can key its captures by message and device and retry a
  // failed write without duplicates:
  const publishOptions = (priority?: number): AMQPProperties =>
    serverConfig.captureOnly
      ? { deliveryMode, priority, messageId: randomUUID() }
      : { deliveryMode, priority }

  async function sendToEvent(
    event: PushEvent,
    message: SendableMessage,
    priority?: number
  ): Promise<void> {
    const { deviceId, loginId } = event

    // Older events were saved without this check:
    const clean = asMaybe(asEventPushMessage)(message)
    if (clean == null) {
      logger.warn('Skipped an event with an invalid push message')
      return
    }

    // The price-change daemon picks its own safe text:
    if (!message.isPriceChange && !isKnownEventText(clean)) {
      logger.warn('Skipped an event with unknown push text')
      return
    }

    await connections.queue.publish(
      wasRabbitMessage({
        deviceId,
        loginId,
        message: { ...message, ...clean }
      }),
      publishOptions(priority)
    )
  }

  async function sendToLogin(
    loginId: Uint8Array,
    message: SendableMessage,
    priority?: number
  ): Promise<void> {
    await connections.queue.publish(
      wasRabbitMessage({
        deviceId: undefined,
        loginId,
        message
      }),
      publishOptions(priority)
    )
  }

  async function sendToDevice(
    device: Device,
    message: SendableMessage,
    priority?: number
  ): Promise<void> {
    await connections.queue.publish(
      wasRabbitMessage({
        deviceId: device.deviceId,
        loginId: undefined,
        message
      }),
      publishOptions(priority)
    )
  }

  const out: PushSender = {
    sendToEvent,
    sendToLogin,
    sendToDevice
  }
  return out
}
