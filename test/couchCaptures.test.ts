import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  asCapture,
  couchCapturesSetup,
  makeCapture,
  saveCapture,
  wasCapture
} from '../src/db/couchCaptures'
import { databaseSetups } from '../src/db/couchSetup'
import { DbConnections } from '../src/db/dbConnections'

const date = new Date('2026-01-01T00:00:00.000Z')
const device = {
  deviceId: 'e2e-probe-device',
  apiKey: 'demo-api-key',
  deviceToken: 'probe-token'
}
const send = {
  send: true,
  apiKey: 'demo-api-key',
  deviceToken: 'probe-token'
} as const
const message = {
  title: 'E2 probe',
  body: 'captured',
  data: { kind: 'probe' },
  isMarketing: false,
  isPriceChange: false
}

describe('couchCaptures', function () {
  it('round-trips a capture through its cleaner', function () {
    const capture = makeCapture({
      date,
      device,
      delivery: send,
      loginId: Uint8Array.from([0, 1, 2]),
      message
    })
    const json = JSON.parse(JSON.stringify(wasCapture(capture)))
    expect(asCapture(json)).deep.equals(capture)
    expect(capture).deep.include({
      capturedAt: '2026-01-01T00:00:00.000Z',
      deviceId: 'e2e-probe-device',
      loginId: 'AAEC',
      apiKey: 'demo-api-key',
      hasToken: true,
      title: 'E2 probe',
      body: 'captured',
      data: { kind: 'probe' },
      outcome: 'captured',
      reason: undefined
    })
    expect(capture._id).matches(
      /^2026-01-01T00:00:00\.000Z-e2e-probe-device-[0-9a-f]{8}$/
    )
  })

  it('records a skip and its reason', function () {
    const capture = makeCapture({
      date,
      device: { ...device, deviceToken: undefined },
      delivery: { send: false, reason: 'no-token' },
      message: { isMarketing: true, isPriceChange: false }
    })
    expect(capture).deep.include({
      hasToken: false,
      loginId: undefined,
      title: '',
      body: '',
      data: {},
      isMarketing: true,
      outcome: 'skipped',
      reason: 'no-token'
    })
    expect(asCapture(JSON.parse(JSON.stringify(capture)))).deep.equals({
      ...capture,
      loginId: undefined,
      apiKey: 'demo-api-key'
    })
  })

  it('never stores the device token', function () {
    const capture = makeCapture({
      date,
      device,
      delivery: send,
      message
    })
    expect(capture.hasToken).equals(true)
    expect(JSON.stringify(wasCapture(capture))).not.contains('probe-token')

    const empty = makeCapture({
      date,
      device: { ...device, deviceToken: '' },
      delivery: { send: false, reason: 'no-token' },
      message
    })
    expect(empty.hasToken).equals(false)
  })

  it('gives unique ids to captures in the same millisecond', function () {
    const ids = new Set<string>()
    for (let i = 0; i < 100; ++i) {
      ids.add(makeCapture({ date, device, delivery: send, message })._id)
    }
    expect(ids.size).equals(100)
  })

  it('keys a capture by message id and device when the message has an id', function () {
    const capture = makeCapture({
      date,
      device,
      delivery: send,
      message,
      messageId: 'msg-1'
    })
    expect(capture._id).equals('msg-1-e2e-probe-device')
    expect(capture.messageId).equals('msg-1')
    expect(
      asCapture(JSON.parse(JSON.stringify(wasCapture(capture))))
    ).deep.equals(capture)
  })

  it('leaves a capture already written, and fails on any other error', async function () {
    let failure: unknown = Object.assign(new Error('conflict'), {
      error: 'conflict',
      statusCode: 409
    })
    const connections: any = {
      couch: {
        use: () => ({
          async insert() {
            throw failure
          }
        })
      }
    }
    const capture = makeCapture({
      date,
      device,
      delivery: send,
      message,
      messageId: 'msg-1'
    })
    await saveCapture(connections as DbConnections, capture)

    failure = new Error('no database')
    let caught: unknown
    await saveCapture(connections as DbConnections, capture).catch(
      (error: unknown) => {
        caught = error
      }
    )
    expect(String(caught)).equals('Error: no database')
  })

  it('saves a capture into push-captures', async function () {
    const inserted: Array<{ name: string; doc: unknown }> = []
    const connections: any = {
      couch: {
        use(name: string) {
          return {
            async insert(doc: unknown) {
              inserted.push({ name, doc })
              return { ok: true }
            }
          }
        }
      }
    }
    const capture = makeCapture({
      date,
      device,
      delivery: send,
      message
    })
    await saveCapture(connections as DbConnections, capture)
    expect(inserted).has.length(1)
    expect(inserted[0].name).equals('push-captures')
    expect(asCapture(inserted[0].doc)).deep.equals(capture)
  })

  it('sets up push-captures only in capture mode', function () {
    const names = (captureOnly: boolean): string[] =>
      databaseSetups(captureOnly).map(setup => setup.name)

    expect(names(false)).not.includes('push-captures')
    expect(names(true)).includes('push-captures')
    expect(names(true).filter(name => name !== 'push-captures')).deep.equals(
      names(false)
    )
    expect(Object.keys(couchCapturesSetup.documents ?? {})).deep.equals([
      '_design/loginId',
      '_design/deviceId'
    ])
  })
})
