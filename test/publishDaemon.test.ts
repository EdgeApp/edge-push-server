import { expect } from 'chai'
import { generateKeyPairSync } from 'crypto'
import admin from 'firebase-admin'
import { after, afterEach, before, describe, it } from 'mocha'

import {
  consumeMessages,
  getSender,
  handleMessage,
  MessageSender,
  PublishTools
} from '../src/daemons/publishDaemon'
import { asCapture, Capture } from '../src/db/couchCaptures'
import { DbConnections } from '../src/db/dbConnections'
import { serverConfig } from '../src/serverConfig'
import { hashId } from '../src/util/hashId'
import { logger } from '../src/util/logger'
import { makePushSender } from '../src/util/pushSender'

const date = new Date('2026-01-01T00:00:00.000Z')

/**
 * The handler logs every message, which would bury the test report,
 * so silence the logger for the duration of a suite.
 */
function quietLogs(): void {
  let level = logger.level
  before(function () {
    level = logger.level
    logger.level = 'silent'
  })
  after(function () {
    logger.level = level
  })
}

interface FakeDevice {
  _id: string
  apiKey?: string
  deviceToken?: string
  ignoreMarketing?: boolean
  ignorePriceChanges?: boolean
  loginIds?: string[]
}

/** The api key the fake devices use, with no Firebase credentials. */
const demoApiKeys = { 'demo-api-key': { appId: 'demo', admin: false } }

/**
 * A fake CouchDB holding devices and api keys,
 * which records every capture and device write.
 */
function makeFakeCouch(
  devices: FakeDevice[],
  apiKeys: { [key: string]: unknown } = demoApiKeys
): {
  connections: DbConnections
  captures: Capture[]
  deviceWrites: any[]
} {
  const captures: Capture[] = []
  const deviceWrites: any[] = []
  const notFound = Object.assign(new Error('missing'), {
    error: 'not_found',
    statusCode: 404
  })

  function rawDevice(device: FakeDevice): object {
    return {
      created: date.toISOString(),
      visited: date.toISOString(),
      loginIds: [],
      _rev: '1-a',
      ...device
    }
  }

  const dbs: { [name: string]: unknown } = {
    'push-devices': {
      async get(id: string) {
        const device = devices.find(device => device._id === id)
        if (device == null) throw notFound
        return rawDevice(device)
      },
      async view(design: string, view: string, opts: { key: string }) {
        expect([design, view]).deep.equals(['loginId', 'loginId'])
        return {
          rows: devices
            .filter(device => (device.loginIds ?? []).includes(opts.key))
            .map(device => ({ doc: rawDevice(device) }))
        }
      },
      async insert(doc: unknown) {
        deviceWrites.push(doc)
        return { ok: true, rev: '2-b' }
      }
    },
    'push-captures': {
      async insert(doc: unknown) {
        const capture = asCapture(doc)
        if (captures.some(old => old._id === capture._id)) {
          throw Object.assign(new Error('conflict'), {
            error: 'conflict',
            statusCode: 409
          })
        }
        captures.push(capture)
        return { ok: true }
      }
    },
    db_api_keys: {
      async get(key: string) {
        const doc = apiKeys[key]
        if (doc == null) throw notFound
        return { _id: key, _rev: '1-a', ...(doc as object) }
      }
    }
  }
  const use = (name: string): unknown => dbs[name]
  const connections: any = { couch: { use, db: { use } } }
  return { connections, captures, deviceWrites }
}

/** A fake RabbitMQ message, with the id a capture-only publisher gives it. */
function makeQueueMessage(
  body: object,
  messageId?: string
): {
  acked: () => boolean
  ack: () => Promise<void>
  bodyToString: () => string
  properties: { messageId?: string }
} {
  let acked = false
  return {
    acked: () => acked,
    async ack() {
      acked = true
    },
    bodyToString: () => JSON.stringify(body),
    properties: { messageId }
  }
}

const message = {
  title: 'E2 probe',
  body: 'captured',
  data: {},
  isMarketing: false,
  isPriceChange: false
}

const probeDevice: FakeDevice = {
  _id: 'e2e-probe-device',
  apiKey: 'demo-api-key',
  deviceToken: 'probe-token',
  loginIds: ['AAEC']
}

/** Captures written concurrently land in any order. */
function byDeviceId(captures: Capture[]): Capture[] {
  return [...captures].sort((a, b) => a.deviceId.localeCompare(b.deviceId))
}

const throwingSender = async (): Promise<MessageSender | null> => {
  throw new Error('Firebase must not be reached in capture mode')
}

function captureTools(connections: DbConnections): PublishTools {
  return {
    connections,
    captureOnly: true,
    getSender: throwingSender,
    now: () => date
  }
}

describe('publishDaemon handleMessage', function () {
  quietLogs()

  describe('capture mode', function () {
    it('captures a message sent to a device', async function () {
      const { connections, captures } = makeFakeCouch([probeDevice])
      const queued = makeQueueMessage({ deviceId: 'e2e-probe-device', message })

      await handleMessage(captureTools(connections), queued)

      expect(queued.acked()).equals(true)
      expect(captures).has.length(1)
      expect(captures[0]).deep.include({
        deviceId: 'e2e-probe-device',
        loginId: undefined,
        apiKey: 'demo-api-key',
        hasToken: true,
        title: 'E2 probe',
        body: 'captured',
        outcome: 'captured',
        reason: undefined
      })
      expect(JSON.stringify(captures)).not.contains('probe-token')
    })

    it('captures once per device of a login', async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        {
          _id: 'e2e-probe-device-2',
          apiKey: 'demo-api-key',
          loginIds: ['AAEC']
        },
        { _id: 'e2e-other-device', apiKey: 'demo-api-key', loginIds: ['AQID'] }
      ])
      const queued = makeQueueMessage({ loginId: 'AAEC', message })

      await handleMessage(captureTools(connections), queued)

      expect(
        byDeviceId(captures).map(capture => [
          capture.deviceId,
          capture.loginId,
          capture.outcome,
          capture.reason
        ])
      ).deep.equals([
        ['e2e-probe-device', 'AAEC', 'captured', undefined],
        ['e2e-probe-device-2', 'AAEC', 'skipped', 'no-token']
      ])
    })

    it("writes a login's captures concurrently", async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        { ...probeDevice, _id: 'e2e-probe-device-2' },
        { ...probeDevice, _id: 'e2e-probe-device-3' }
      ])
      // Each write waits until all three have started, so serial writes
      // would never finish:
      const capturesDb: any = connections.couch.use('push-captures')
      const realInsert = capturesDb.insert
      let started = 0
      let allStarted = (): void => {}
      const allStartedPromise = new Promise<void>(resolve => {
        allStarted = resolve
      })
      capturesDb.insert = async (doc: unknown) => {
        if (++started === 3) allStarted()
        await allStartedPromise
        return realInsert(doc)
      }
      const queued = makeQueueMessage({ loginId: 'AAEC', message })

      await Promise.race([
        handleMessage(captureTools(connections), queued),
        new Promise((resolve, reject) =>
          setTimeout(() => reject(new Error('writes ran serially')), 1000)
        )
      ])

      expect(queued.acked()).equals(true)
      expect(byDeviceId(captures).map(capture => capture.deviceId)).deep.equals(
        ['e2e-probe-device', 'e2e-probe-device-2', 'e2e-probe-device-3']
      )
    })

    it('keys each capture by message id and device', async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        { ...probeDevice, _id: 'e2e-probe-device-2' }
      ])
      const queued = makeQueueMessage({ loginId: 'AAEC', message }, 'msg-1')

      await handleMessage(captureTools(connections), queued)
      // A redelivery finds every capture written, and writes no duplicate:
      await handleMessage(captureTools(connections), queued)

      expect(
        byDeviceId(captures).map(capture => [capture._id, capture.messageId])
      ).deep.equals([
        ['msg-1-e2e-probe-device', 'msg-1'],
        ['msg-1-e2e-probe-device-2', 'msg-1']
      ])
    })

    it('fails a message with an id when a capture cannot be written, so it is retried', async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        { ...probeDevice, _id: 'e2e-probe-device-2' }
      ])
      const capturesDb: any = connections.couch.use('push-captures')
      const realInsert = capturesDb.insert
      let down = true
      capturesDb.insert = async (doc: { deviceId: string }) => {
        if (down && doc.deviceId === 'e2e-probe-device') {
          throw new Error('no database')
        }
        return realInsert(doc)
      }
      const errors: unknown[] = []
      const realError = logger.error
      logger.error = ((details: unknown) => {
        errors.push(details)
      }) as typeof logger.error
      const first = makeQueueMessage({ loginId: 'AAEC', message }, 'msg-2')

      let failure: unknown
      try {
        await handleMessage(captureTools(connections), first).catch(
          (error: unknown) => {
            failure = error
          }
        )
      } finally {
        logger.error = realError
      }

      expect(String(failure)).equals('Error: no database')
      expect(first.acked()).equals(false)
      expect(captures.map(capture => capture.deviceId)).deep.equals([
        'e2e-probe-device-2'
      ])
      expect(errors).has.length(1)
      expect(errors[0]).deep.include({
        device: hashId('e2e-probe-device'),
        messageId: 'msg-2',
        error: 'Error: no database'
      })

      // The queue redelivers it once the database is back:
      down = false
      const again = makeQueueMessage({ loginId: 'AAEC', message }, 'msg-2')
      await handleMessage(captureTools(connections), again)

      expect(again.acked()).equals(true)
      expect(byDeviceId(captures).map(capture => capture._id)).deep.equals([
        'msg-2-e2e-probe-device',
        'msg-2-e2e-probe-device-2'
      ])
    })

    it('fails a message with an id sent to one device when its capture cannot be written', async function () {
      const { connections, captures } = makeFakeCouch([probeDevice])
      const capturesDb: any = connections.couch.use('push-captures')
      capturesDb.insert = async () => {
        throw new Error('no database')
      }
      const queued = makeQueueMessage(
        { deviceId: 'e2e-probe-device', message },
        'msg-3'
      )

      let failure: unknown
      await handleMessage(captureTools(connections), queued).catch(
        (error: unknown) => {
          failure = error
        }
      )

      expect(String(failure)).equals('Error: no database')
      expect(queued.acked()).equals(false)
      expect(captures).has.length(0)
    })

    it('fails a message with an id when an api key cannot be looked up', async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        { ...probeDevice, _id: 'e2e-probe-device-2', apiKey: 'broken-key' }
      ])
      const apiKeysDb: any = connections.couch.db.use('db_api_keys')
      const realGet = apiKeysDb.get
      apiKeysDb.get = async (key: string) => {
        if (key === 'broken-key') throw new Error('no key database')
        return realGet(key)
      }
      const errors: unknown[] = []
      const realError = logger.error
      logger.error = ((details: unknown) => {
        errors.push(details)
      }) as typeof logger.error
      const queued = makeQueueMessage({ loginId: 'AAEC', message }, 'msg-4')

      let failure: unknown
      try {
        await handleMessage(captureTools(connections), queued).catch(
          (error: unknown) => {
            failure = error
          }
        )
      } finally {
        logger.error = realError
      }

      expect(String(failure)).equals('Error: no key database')
      expect(queued.acked()).equals(false)
      // Nothing is recorded for the device whose key is unknown:
      expect(captures.map(capture => capture.deviceId)).deep.equals([
        'e2e-probe-device'
      ])
      expect(errors).deep.equals([
        {
          device: hashId('e2e-probe-device-2'),
          messageId: 'msg-4',
          error: 'Error: no key database'
        }
      ])
    })

    it('without a message id, logs a capture that cannot be written, and still acks the message', async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        {
          _id: 'e2e-probe-device-2',
          apiKey: 'demo-api-key',
          deviceToken: 'probe-token-2',
          loginIds: ['AAEC']
        }
      ])
      const capturesDb: any = connections.couch.use('push-captures')
      const realInsert = capturesDb.insert
      capturesDb.insert = async (doc: { deviceId: string }) => {
        if (doc.deviceId === 'e2e-probe-device') throw new Error('no database')
        return realInsert(doc)
      }
      const errors: unknown[] = []
      const realError = logger.error
      logger.error = ((details: unknown) => {
        errors.push(details)
      }) as typeof logger.error
      const queued = makeQueueMessage({ loginId: 'AAEC', message })

      try {
        await handleMessage(captureTools(connections), queued)
      } finally {
        logger.error = realError
      }

      expect(queued.acked()).equals(true)
      expect(captures.map(capture => capture.deviceId)).deep.equals([
        'e2e-probe-device-2'
      ])
      expect(errors).has.length(1)
      expect(errors[0]).deep.include({
        device: hashId('e2e-probe-device'),
        error: 'Error: no database'
      })
    })

    it('records marketing to an opted-out device as skipped', async function () {
      const { connections, captures } = makeFakeCouch([
        { ...probeDevice, ignoreMarketing: true }
      ])
      const queued = makeQueueMessage({
        deviceId: 'e2e-probe-device',
        message: { ...message, isMarketing: true }
      })

      await handleMessage(captureTools(connections), queued)

      expect(captures).has.length(1)
      expect(captures[0]).deep.include({
        outcome: 'skipped',
        reason: 'marketing-off',
        isMarketing: true
      })
    })

    it('records a device without a token as skipped', async function () {
      const { connections, captures } = makeFakeCouch([
        { ...probeDevice, deviceToken: undefined }
      ])
      const queued = makeQueueMessage({ deviceId: 'e2e-probe-device', message })

      await handleMessage(captureTools(connections), queued)

      expect(captures).has.length(1)
      expect(captures[0]).deep.include({
        hasToken: false,
        outcome: 'skipped',
        reason: 'no-token'
      })
    })

    it('records a device whose api key has no row as having no api key', async function () {
      const { connections, captures } = makeFakeCouch(
        [
          probeDevice,
          { ...probeDevice, _id: 'e2e-typo-device', apiKey: 'demo-api-kye' }
        ],
        { 'demo-api-key': demoApiKeys['demo-api-key'] }
      )

      await handleMessage(
        captureTools(connections),
        makeQueueMessage({ deviceId: 'e2e-typo-device', message })
      )
      await handleMessage(
        captureTools(connections),
        makeQueueMessage({ deviceId: 'e2e-probe-device', message })
      )

      expect(
        captures.map(capture => [
          capture.deviceId,
          capture.apiKey,
          capture.hasToken,
          capture.outcome,
          capture.reason
        ])
      ).deep.equals([
        ['e2e-typo-device', 'demo-api-kye', true, 'skipped', 'no-api-key'],
        // A row without Firebase credentials is enough:
        ['e2e-probe-device', 'demo-api-key', true, 'captured', undefined]
      ])
    })

    it('records an unknown device as having no api key', async function () {
      const { connections, captures } = makeFakeCouch([])
      const queued = makeQueueMessage({
        deviceId: 'e2e-missing-device',
        message
      })

      await handleMessage(captureTools(connections), queued)

      expect(captures[0]).deep.include({
        deviceId: 'e2e-missing-device',
        outcome: 'skipped',
        reason: 'no-api-key'
      })
    })
  })

  describe('production mode', function () {
    it('sends through Firebase, and captures nothing', async function () {
      const { connections, captures } = makeFakeCouch([probeDevice])
      const sent: any[] = []
      const factoryCalls: string[] = []
      const tools: PublishTools = {
        connections,
        captureOnly: false,
        async getSender(connections, apiKey) {
          factoryCalls.push(apiKey)
          return {
            async send(payload) {
              sent.push(payload)
              return 'message-id'
            }
          }
        }
      }
      const queued = makeQueueMessage({ deviceId: 'e2e-probe-device', message })

      await handleMessage(tools, queued)

      expect(queued.acked()).equals(true)
      expect(factoryCalls).deep.equals(['demo-api-key'])
      expect(sent).deep.equals([
        {
          token: 'probe-token',
          notification: { title: 'E2 probe', body: 'captured' },
          data: {}
        }
      ])
      expect(captures).has.length(0)
    })

    it('sends to each device of a login in turn', async function () {
      const { connections, captures } = makeFakeCouch([
        probeDevice,
        {
          ...probeDevice,
          _id: 'e2e-probe-device-2',
          deviceToken: 'probe-token-2'
        },
        { ...probeDevice, _id: 'e2e-other-device', loginIds: ['AQID'] }
      ])
      // The first send stays open until the test releases it:
      let releaseFirst = (): void => {}
      const firstReleased = new Promise<void>(resolve => {
        releaseFirst = resolve
      })
      const sent: string[] = []
      const tools: PublishTools = {
        connections,
        captureOnly: false,
        getSender: async () => ({
          async send(payload) {
            sent.push((payload as { token: string }).token)
            if (sent.length === 1) await firstReleased
            return 'message-id'
          }
        })
      }
      const queued = makeQueueMessage({ loginId: 'AAEC', message })

      const handled = handleMessage(tools, queued)
      // Long enough for a concurrent second send to start:
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(sent).deep.equals(['probe-token'])
      expect(queued.acked()).equals(false)
      releaseFirst()
      await handled

      expect(queued.acked()).equals(true)
      expect(sent).deep.equals(['probe-token', 'probe-token-2'])
      expect(captures).has.length(0)
    })

    it('neither sends nor captures a skipped device', async function () {
      const { connections, captures } = makeFakeCouch([
        { ...probeDevice, deviceToken: '' }
      ])
      const tools: PublishTools = {
        connections,
        captureOnly: false,
        getSender: throwingSender
      }
      const queued = makeQueueMessage({ deviceId: 'e2e-probe-device', message })

      await handleMessage(tools, queued)

      expect(queued.acked()).equals(true)
      expect(captures).has.length(0)
    })

    it('skips an api key with no sender', async function () {
      const { connections, captures } = makeFakeCouch([probeDevice])
      const tools: PublishTools = {
        connections,
        captureOnly: false,
        getSender: async () => null
      }
      const queued = makeQueueMessage({
        deviceId: 'e2e-probe-device',
        message: { isMarketing: false, isPriceChange: false }
      })

      await handleMessage(tools, queued)

      expect(queued.acked()).equals(true)
      expect(captures).has.length(0)
    })

    it('clears the token of an unregistered device', async function () {
      const { connections, deviceWrites } = makeFakeCouch([probeDevice])
      const tools: PublishTools = {
        connections,
        captureOnly: false,
        getSender: async () => ({
          async send() {
            throw Object.assign(new Error('gone'), {
              code: 'messaging/registration-token-not-registered'
            })
          }
        })
      }

      await handleMessage(
        tools,
        makeQueueMessage({ deviceId: 'e2e-probe-device', message })
      )

      expect(deviceWrites).has.length(1)
      expect(deviceWrites[0]._id).equals('e2e-probe-device')
      expect(deviceWrites[0].deviceToken).equals(undefined)
    })

    it('keeps the device on any other Firebase error', async function () {
      const { connections, deviceWrites } = makeFakeCouch([probeDevice])
      const tools: PublishTools = {
        connections,
        captureOnly: false,
        getSender: async () => ({
          async send() {
            throw new Error('quota exceeded')
          }
        })
      }
      const queued = makeQueueMessage({ deviceId: 'e2e-probe-device', message })

      await handleMessage(tools, queued)

      expect(queued.acked()).equals(true)
      expect(deviceWrites).has.length(0)
    })
  })
})

describe('publishDaemon consumeMessages', function () {
  quietLogs()

  it('handles each queued message, and nacks the ones that fail', async function () {
    const { connections: couch, captures } = makeFakeCouch([probeDevice])
    const nacks: string[] = []

    function queueMessage(body: string, nackWorks: boolean): object {
      return {
        bodyToString: () => body,
        properties: {},
        async ack() {},
        async nack(requeue: boolean) {
          expect(requeue).equals(true)
          nacks.push(body)
          if (!nackWorks) throw new Error('channel closed')
        }
      }
    }

    const connections: any = {
      ...couch,
      queue: {
        async subscribe(
          opts: { noAck: boolean },
          callback: (message: unknown) => void
        ) {
          expect(opts).deep.equals({ noAck: false })
          callback(
            queueMessage(
              JSON.stringify({ deviceId: 'e2e-probe-device', message }),
              true
            )
          )
          callback(queueMessage('not json', true))
          callback(queueMessage('{}', false))
          return {
            // Let the handlers finish before the channel "closes":
            wait: async () =>
              await new Promise(resolve => setTimeout(resolve, 20))
          }
        }
      }
    }

    await consumeMessages({ ...captureTools(couch), connections })

    expect(captures).has.length(1)
    expect(nacks).deep.equals(['not json', '{}'])
  })

  /**
   * A fake queue holding one message. Like RabbitMQ, it delivers a message
   * nacked with requeue again, marked as redelivered, up to `limit` times.
   */
  function makeRedeliveringQueue(
    opts: { limit?: number; redelivered?: boolean; ackWorks?: boolean } = {}
  ): { queue: object; events: string[] } {
    const { limit = 5, redelivered = false, ackWorks = true } = opts
    const events: string[] = []
    const queue = {
      async subscribe(opts: object, onMessage: (message: unknown) => void) {
        let deliveries = 0
        function deliver(redelivered: boolean): void {
          ++deliveries
          onMessage({
            bodyToString: () => JSON.stringify({ loginId: 'AAEC', message }),
            properties: { messageId: 'msg-1' },
            redelivered,
            async ack() {
              events.push('ack')
              if (!ackWorks) throw new Error('channel closed')
            },
            async nack(requeue: boolean) {
              events.push(`nack ${String(requeue)}`)
              if (requeue && deliveries < limit) deliver(true)
            }
          })
        }
        deliver(redelivered)
        return {
          wait: async () =>
            await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
    }
    return { queue, events }
  }

  it('retries a capture that fails once, then writes it', async function () {
    const { connections: couch, captures } = makeFakeCouch([
      probeDevice,
      { ...probeDevice, _id: 'e2e-probe-device-2' }
    ])
    const capturesDb: any = couch.couch.use('push-captures')
    const realInsert = capturesDb.insert
    let failures = 1
    capturesDb.insert = async (doc: unknown) => {
      if (failures-- > 0) throw new Error('no database')
      return realInsert(doc)
    }
    const { queue, events } = makeRedeliveringQueue()
    const connections: any = { ...couch, queue }

    await consumeMessages({ ...captureTools(couch), connections })

    expect(events).deep.equals(['nack true', 'ack'])
    expect(byDeviceId(captures).map(capture => capture._id)).deep.equals([
      'msg-1-e2e-probe-device',
      'msg-1-e2e-probe-device-2'
    ])
  })

  for (const ackWorks of [true, false]) {
    it(`drops a capture that fails again${
      ackWorks ? '' : ', even if the ack fails'
    }`, async function () {
      const { connections: couch, captures } = makeFakeCouch([probeDevice])
      const capturesDb: any = couch.couch.use('push-captures')
      let inserts = 0
      capturesDb.insert = async () => {
        ++inserts
        throw new Error('disk full')
      }
      const { queue, events } = makeRedeliveringQueue({ ackWorks })
      const connections: any = { ...couch, queue }
      const errors: any[] = []
      const realError = logger.error
      logger.error = ((details: unknown) => {
        errors.push(details)
      }) as typeof logger.error

      try {
        await consumeMessages({ ...captureTools(couch), connections })
      } finally {
        logger.error = realError
      }

      expect(events).deep.equals(['nack true', 'ack'])
      expect(inserts).equals(2)
      expect(captures).has.length(0)
      expect(errors[errors.length - 1]).deep.include({
        msg:
          'Dropped message that failed again' +
          (ackWorks ? '' : ', ack failed'),
        messageId: 'msg-1',
        error: 'Error: disk full'
      })
    })
  }

  it('requeues a redelivered message that fails outside capture mode', async function () {
    const { connections: couch } = makeFakeCouch([probeDevice])
    const { queue, events } = makeRedeliveringQueue({
      limit: 3,
      redelivered: true
    })
    const connections: any = { ...couch, queue }

    await consumeMessages({
      connections,
      captureOnly: false,
      getSender: async () => {
        throw new Error('no database')
      }
    })

    expect(events).deep.equals(['nack true', 'nack true', 'nack true'])
  })
})

describe('makePushSender message ids', function () {
  const published: Array<{ body: string; options: object }> = []
  const connections: any = {
    queue: {
      async publish(body: string, options: object) {
        published.push({ body, options })
      }
    }
  }
  const device: any = { deviceId: 'e2e-probe-device' }

  // Events may only send what the app does:
  const eventMessage = {
    title: 'Action Complete',
    body: 'Edge has completed processing your loan operation.',
    isMarketing: false,
    isPriceChange: false
  }
  const realCaptureOnly = serverConfig.captureOnly
  afterEach(function () {
    serverConfig.captureOnly = realCaptureOnly
    published.length = 0
  })

  it('publishes exactly as before outside capture mode', async function () {
    serverConfig.captureOnly = false
    const sender = makePushSender(connections)
    await sender.sendToDevice(device, message)
    await sender.sendToLogin(Uint8Array.from([0, 1, 2]), message, 3)
    await sender.sendToEvent(
      { deviceId: 'e2e-probe-device', loginId: undefined } as any,
      eventMessage
    )

    expect(published.map(({ options }) => options)).deep.equals([
      { deliveryMode: 2, priority: undefined },
      { deliveryMode: 2, priority: 3 },
      { deliveryMode: 2, priority: undefined }
    ])
  })

  it('gives each message its own id in capture mode', async function () {
    serverConfig.captureOnly = true
    const sender = makePushSender(connections)
    await sender.sendToDevice(device, message)
    await sender.sendToLogin(Uint8Array.from([0, 1, 2]), message, 3)
    await sender.sendToEvent(
      { deviceId: 'e2e-probe-device', loginId: undefined } as any,
      eventMessage
    )

    const ids = published.map(
      ({ options }) => (options as { messageId: string }).messageId
    )
    expect(new Set(ids).size).equals(3)
    for (const id of ids) expect(id).matches(/^[0-9a-f-]{36}$/)
    expect(published[1].options).deep.include({ deliveryMode: 2, priority: 3 })
  })
})

describe('publishDaemon getSender', function () {
  it('answers null for a key without Firebase credentials', async function () {
    const { connections } = makeFakeCouch([], {
      'e2e-plain-key': { appId: 'demo', admin: false }
    })
    expect(await getSender(connections, 'e2e-plain-key')).equals(null)
    expect(await getSender(connections, 'e2e-missing-key')).equals(null)
  })

  it('makes one Firebase app per project, and caches the sender', async function () {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const adminsdk = {
      type: 'service_account',
      project_id: 'e2e-probe-project',
      client_email: 'probe@e2e-probe-project.example.test',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' })
    }
    const { connections } = makeFakeCouch([], {
      'e2e-key-a': { appId: 'demo', admin: false, adminsdk },
      'e2e-key-b': { appId: 'demo', admin: false, adminsdk }
    })

    try {
      const a = await getSender(connections, 'e2e-key-a')
      const b = await getSender(connections, 'e2e-key-b')
      expect(a).not.equals(null)
      expect(await getSender(connections, 'e2e-key-a')).equals(a)
      expect(
        admin.apps.filter(app => app?.name === 'e2e-probe-project')
      ).has.length(1)
      expect(b).not.equals(null)
    } finally {
      await Promise.all(admin.apps.map(async app => await app?.delete()))
    }
  })
})
