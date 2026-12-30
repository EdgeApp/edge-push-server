import { expect } from 'chai'
import { describe, it } from 'mocha'

import { withLogging } from '../src/server/middleware/withLogging'
import { allRoutes } from '../src/server/urls'
import { hashId, hashUrlIds } from '../src/util/hashId'
import { logger } from '../src/util/logger'
import { makePushSender } from '../src/util/pushSender'

const loginId = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const ip = '127.0.0.1'

const priceTrigger = {
  type: 'price-change',
  pluginId: 'bitcoin',
  currencyPair: 'BTC_iso:USD',
  directions: ['up #change# to #to_price#', 'down', 'up', 'down'],
  hourlyChange: 3
}

/** Just enough of CouchDB for the v2 routes, with one existing device. */
function makeConnections(): any {
  const device: any = {
    _id: 'device',
    _rev: '1-a',
    created: new Date(0).toISOString(),
    visited: new Date(0).toISOString(),
    ip,
    loginIds: [loginId]
  }
  const events: any[] = []
  const published: any[] = []
  const databases: any = {
    db_api_keys: {
      get: async () => ({ _id: 'key', _rev: '1-a', appId: 'a', admin: false })
    },
    'push-devices': {
      get: async () => ({ ...device }),
      insert: async (doc: any) => {
        Object.assign(device, doc)
        return { ok: true, rev: '2-a' }
      }
    },
    'push-events': {
      view: async () => ({ rows: [] }),
      insert: async (doc: any) => {
        events.push(doc)
        return { ok: true, rev: '1-a' }
      }
    }
  }
  const use = (name: string): any => databases[name]
  return {
    couch: { use, db: { use } },
    device,
    events,
    published,
    queue: {
      publish: async (body: string) => {
        published.push(JSON.parse(body))
      }
    }
  }
}

async function post(connections: any, path: string, data: any): Promise<any> {
  const log: any = () => {}
  log.debug = () => {}
  log.debugTime = async (_: string, promise: Promise<unknown>) => await promise
  const request: any = {
    connections,
    date: new Date(),
    headers: {},
    ip,
    log,
    method: 'POST',
    path,
    req: { body: { apiKey: 'key', deviceId: 'device', loginId, data } }
  }
  const response: any = await allRoutes(request)
  const { body, status = 200 } = response
  return { body: status === 200 ? JSON.parse(body) : body, status }
}

const makeEvent = (pushMessage: any, trigger: any = priceTrigger): any => ({
  createEvents: [{ eventId: 'BTC', pushMessage, trigger }]
})

describe('device privacy', function () {
  it('never returns login ids, but still saves them', async function () {
    const connections = makeConnections()
    const fetched = await post(connections, '/v2/device', undefined)
    expect(fetched.status).equals(200)
    expect(fetched.body.loginIds).deep.equals([])

    const updated = await post(connections, '/v2/device/update', {
      loginIds: [loginId, loginId]
    })
    expect(updated.status).equals(200)
    expect(updated.body.loginIds).deep.equals([])
    expect(connections.device.loginIds).deep.equals([loginId, loginId])
  })
})

describe('event push messages', function () {
  it('accepts everything the app sends', async function () {
    const connections = makeConnections()
    const price = await post(
      connections,
      '/v2/device/update',
      makeEvent({
        title: 'Price Alert',
        body: '#direction#',
        data: { type: 'price-change', pluginId: 'bitcoin' }
      })
    )
    const loan = await post(
      connections,
      '/v2/login/update',
      makeEvent(
        { title: 'Loan Liquidation Alert!', body: 'Tap to view your loan.' },
        { type: 'price-level', currencyPair: 'WBTC_iso:USD', belowRate: 1 }
      )
    )
    const silent = await post(
      connections,
      '/v2/login/update',
      makeEvent(undefined)
    )
    expect([price.status, loan.status, silent.status]).deep.equals([
      200, 200, 200
    ])
    expect(connections.events.length).equals(3)
  })

  it('refuses links and other message types', async function () {
    const connections = makeConnections()
    for (const pushMessage of [
      { title: 'x', data: { type: 'marketing', campaignId: 'x', url: 'x' } },
      { title: 'x', data: { url: 'https://example.com' } },
      { title: 'See https://example.com' },
      { body: 'edge://pay' },
      { body: 'x'.repeat(501) }
    ]) {
      for (const path of ['/v2/device/update', '/v2/login/update']) {
        const { status } = await post(connections, path, makeEvent(pushMessage))
        expect(status, JSON.stringify(pushMessage)).equals(400)
      }
    }
    expect(connections.events).deep.equals([])
  })

  it('checks events that were saved earlier', async function () {
    const connections = makeConnections()
    const sender = makePushSender(connections)
    const event: any = { deviceId: 'device' }
    const flags = { isMarketing: false, isPriceChange: false }

    await sender.sendToEvent(event, {
      ...flags,
      title: 'x',
      data: { type: 'marketing', campaignId: 'x', url: 'https://example.com' }
    })
    await sender.sendToEvent(event, { ...flags, body: 'https://example.com' })
    expect(connections.published).deep.equals([])

    // Text the app doesn't use:
    const title = 'Loan Liquidation Alert!'
    await sender.sendToEvent(event, { ...flags, title, body: 'Call us now' })
    await sender.sendToEvent(event, { ...flags, title })
    expect(connections.published).deep.equals([])

    const loan = {
      ...flags,
      title,
      body: 'You loan is coming close to liquidation and requires your immediate attention!'
    }
    await sender.sendToEvent(event, loan)
    expect(connections.published.length).equals(1)
    expect(connections.published[0].message).deep.equals(loan)
  })

  it('leaves messages from our own servers alone', async function () {
    const connections = makeConnections()
    const sender = makePushSender(connections)
    const data = { type: 'marketing', campaignId: 'x', url: 'https://edge.app' }
    await sender.sendToDevice({ deviceId: 'device' } as any, {
      isMarketing: true,
      isPriceChange: false,
      data
    })
    expect(connections.published[0].message.data).deep.equals(data)
  })
})

describe('id logging', function () {
  it('hashes ids consistently', function () {
    // printf %s device | shasum -a 256 | cut -c1-12
    expect(hashId('device')).equals('#263a4dbe4148')
  })

  it('hashes the ids in URLs', function () {
    expect(
      hashUrlIds('/v1/user/device/attach?deviceId=device&userId=a%2Fb&x=1')
    ).equals(
      `/v1/user/device/attach?deviceId=${hashId('device')}&userId=${hashId(
        'a/b'
      )}&x=1`
    )
    expect(hashUrlIds('/v1/device?deviceId=%zz')).not.contains('%zz')
    expect(hashUrlIds('/v2/device')).equals('/v2/device')
  })

  it('keeps ids out of the request log', async function () {
    const lines: string[] = []
    const { info } = logger
    logger.info = (line: any) => lines.push(JSON.stringify(line))
    try {
      const server = withLogging(() => ({ status: 200 }))
      const originalUrl = '/v1/device?deviceId=secret-device'
      const request: any = { method: 'POST', req: { ip, originalUrl } }
      await server(request)
    } finally {
      logger.info = info
    }
    expect(lines.length).equals(1)
    expect(lines[0]).not.contains('secret-device')
    expect(lines[0]).contains(hashId('secret-device'))
  })
})
