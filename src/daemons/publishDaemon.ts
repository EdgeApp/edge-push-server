import { AMQPMessage } from '@cloudamqp/amqp-client'
import admin from 'firebase-admin'
import { base64 } from 'rfc4648'

import { getApiKeyByKey } from '../db/couchApiKeys'
import { makeCapture, saveCapture } from '../db/couchCaptures'
import {
  DeviceRow,
  getDeviceById,
  getDevicesByLoginId
} from '../db/couchDevices'
import { DbConnections } from '../db/dbConnections'
import { serverConfig } from '../serverConfig'
import { Delivery, deliveryOf } from '../util/delivery'
import { isUnregisteredToken } from '../util/firebaseErrors'
import { logger } from '../util/logger'
import { asRabbitMessage, SendableMessage } from '../util/pushSender'
import { runDaemon } from './runDaemon'

/**
 * Sends a message to a single device.
 */
export type MessageSender = Pick<admin.messaging.Messaging, 'send'>

/**
 * Finds the Firebase sender for an API key, or `null` if it has none.
 */
export type GetSender = (
  connections: DbConnections,
  apiKey: string
) => Promise<MessageSender | null>

export interface PublishTools {
  connections: DbConnections

  /** Record each would-be send in `push-captures` instead of sending it. */
  captureOnly: boolean

  getSender: GetSender
  now?: () => Date
}

if (require.main === module) {
  runDaemon(async tools => {
    const { connections } = tools
    await consumeMessages({
      connections,
      captureOnly: serverConfig.captureOnly,
      getSender
    })
  })
}

/**
 * Handles queued messages until the channel closes.
 */
export async function consumeMessages(tools: PublishTools): Promise<void> {
  const consumer = await tools.connections.queue.subscribe(
    { noAck: false },
    message => {
      handleMessage(tools, message).catch(async error => {
        // A capture-only message is retried once. Requeueing has no delay or
        // limit, so a failure that lasts would otherwise loop at full speed:
        if (tools.captureOnly && message.redelivered) {
          const ackStatus = await message.ack().then(
            () => '',
            () => ', ack failed'
          )
          logger.error({
            msg: 'Dropped message that failed again' + ackStatus,
            body: message.bodyToString(),
            messageId: message.properties.messageId,
            error: String(error)
          })
          return
        }
        const nackStatus = await message.nack(true).then(
          () => '',
          () => ', nack failed'
        )
        logger.warn({
          msg: 'Failed to handle message' + nackStatus,
          body: message.bodyToString(),
          error
        })
      })
    }
  )

  // Will wait until we have an error, which closes the channel:
  await consumer.wait()
}

export async function handleMessage(
  tools: PublishTools,
  amqpMessage: Pick<AMQPMessage, 'ack' | 'bodyToString' | 'properties'>
): Promise<void> {
  const { connections } = tools
  const { deviceId, loginId, message } = asRabbitMessage(
    amqpMessage.bodyToString() ?? '{}'
  )
  // A capture-only publisher gives each message an id (see makePushSender):
  const messageId = tools.captureOnly
    ? amqpMessage.properties.messageId
    : undefined

  // Send it where it needs to go:
  if (deviceId != null) {
    logger.info(`Send to device: ${deviceId}`)
    const deviceRow = await getDeviceById(connections, deviceId, new Date())
    await sendToDevice(tools, deviceRow, message, undefined, messageId)
  }
  if (loginId != null) {
    logger.info(`Send to login: ${base64.stringify(loginId)}`)
    const deviceRows = await getDevicesByLoginId(connections, loginId)
    if (tools.captureOnly) {
      // Write the login's captures at once rather than one after another,
      // and let every write finish before failing, so a retry finds the
      // written ones in place:
      const results = await Promise.allSettled(
        deviceRows.map(
          async deviceRow =>
            await sendToDevice(tools, deviceRow, message, loginId, messageId)
        )
      )
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
      }
    } else {
      for (const deviceRow of deviceRows) {
        await sendToDevice(tools, deviceRow, message, loginId)
      }
    }
  }

  // We need to send an ACK to clear the message:
  await amqpMessage.ack()
}

async function sendToDevice(
  tools: PublishTools,
  deviceRow: DeviceRow,
  message: SendableMessage,
  loginId?: Uint8Array,
  messageId?: string
): Promise<void> {
  const { captureOnly, connections, now = () => new Date() } = tools
  const { device } = deviceRow
  const { deviceId } = device
  const delivery = deliveryOf(device, message)

  // Record the decision instead of acting on it:
  if (captureOnly) {
    try {
      const capture = makeCapture({
        date: now(),
        device,
        delivery: await withApiKeyRow(connections, delivery),
        loginId,
        message,
        messageId
      })
      await saveCapture(connections, capture)
      logger.info({ captureId: capture._id }, 'Captured push')
    } catch (error) {
      logger.error(
        { deviceId, messageId, error: String(error) },
        'Capture failed'
      )
      // With a message id the capture's id is the same on every delivery, so
      // fail the message and let the queue redeliver it, once (see
      // `consumeMessages`). Without one, a retry would duplicate the captures
      // already written, so log and go on:
      if (messageId != null) throw error
    }
    return
  }

  if (!delivery.send) return
  const { apiKey, deviceToken } = delivery

  const sender = await tools.getSender(connections, apiKey)
  if (sender == null) return

  const highPriority = !message.isPriceChange && !message.isMarketing

  try {
    await sender.send({
      token: deviceToken,
      notification: {
        title: message.title ?? '',
        body: message.body ?? ''
      },
      data: message.data ?? {},
      android: {
        priority: highPriority ? 'high' : 'normal'
      },
      apns: {
        headers: {
          'apns-priority': highPriority ? '10' : '5'
        }
      }
    })
  } catch (error) {
    if (isUnregisteredToken(error)) {
      logger.info(`Disabling device: ${deviceId}`)
      deviceRow.device.deviceToken = undefined
      await deviceRow.save()
    } else {
      // Pino takes the details first and the message second. Passing them the
      // other way around silently drops them:
      logger.info({ deviceId, error: String(error) }, 'Unknown error')
    }
  }
}

/**
 * Production drops a push whose API key has no row in `db_api_keys`, since
 * `getSender` finds no sender for it, so capture mode records that as a skip.
 * It does not read the key's `adminsdk`, so no row needs Firebase credentials.
 */
async function withApiKeyRow(
  connections: DbConnections,
  delivery: Delivery
): Promise<Delivery> {
  if (!delivery.send) return delivery
  const apiKeyRow = await getApiKeyByKey(connections, delivery.apiKey)
  if (apiKeyRow == null) return { send: false, reason: 'no-api-key' }
  return delivery
}

// Map apiKey's to message senders, or `null` if missing:
const senders = new Map<string, admin.messaging.Messaging | null>()

export async function getSender(
  connections: DbConnections,
  apiKey: string
): Promise<MessageSender | null> {
  const cached = senders.get(apiKey)
  // Null is a valid cache hit:
  if (cached !== undefined) {
    return cached
  }

  // Look up the API key for this appId:
  const apiKeyRow = await getApiKeyByKey(connections, apiKey)
  if (apiKeyRow == null || apiKeyRow.adminsdk == null) {
    senders.set(apiKey, null)
    return null
  }

  // TODO: We have never passed the correct data type here,
  // so either update our database or write a translation layer:
  const serviceAccount: any = apiKeyRow.adminsdk
  const projectId = serviceAccount.projectId ?? serviceAccount.project_id

  // Create a sender if we have an API key for them.
  // It is possible that multiple API keys will use the same
  // Firebase project, so check for existing instances
  // before creating new ones:
  const app =
    admin.apps.find(app => app?.name === projectId) ??
    admin.initializeApp(
      { credential: admin.credential.cert(serviceAccount) },
      projectId
    )
  const sender = app.messaging()
  senders.set(apiKey, sender)
  return sender
}
