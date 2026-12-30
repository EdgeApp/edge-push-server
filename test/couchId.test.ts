import { expect } from 'chai'
import { createServer, Server } from 'http'
import { afterEach, beforeEach, describe, it } from 'mocha'
import nano from 'nano'
import { AddressInfo } from 'net'

import { getDeviceById } from '../src/db/couchDevices'
import { allRoutes } from '../src/server/urls'
import { isSafeCouchId } from '../src/util/couchId'

const goodKey = 'goodkey123'

// Everything here either escapes the database or names a CouchDB endpoint:
const badIds = [
  '_local/../../_all_dbs',
  '_local/../../_node/_local/_config',
  'x_local/../../_users/_all_docs',
  '_design/../../_all_dbs',
  '_design/evil',
  '_all_docs',
  '_changes',
  '_find',
  '..',
  '.'
]

describe('isSafeCouchId', function () {
  it('accepts the ids we really use', function () {
    for (const id of [
      goodKey,
      'F2CF40C5-AE71-4395-9535-2AC295752750',
      'device_with_underscores',
      'a/b',
      '../other'
    ]) {
      expect(isSafeCouchId(id), id).equals(true)
    }
  })

  it('rejects special ids and other types', function () {
    for (const id of [...badIds, '', undefined, null, ['_local/x'], {}]) {
      expect(isSafeCouchId(id), String(id)).equals(false)
    }
  })
})

describe('untrusted CouchDB ids', function () {
  let couch: Server
  let connections: any
  let couchRequests: string[]

  // Talks to a stand-in CouchDB through the real nano,
  // so these tests see the exact paths it would send:
  beforeEach(async function () {
    couchRequests = []
    couch = createServer((req, res) => {
      couchRequests.push(`${req.method ?? ''} ${req.url ?? ''}`)
      res.setHeader('content-type', 'application/json')
      // Before Node 19, `close` waits for idle connections:
      res.setHeader('connection', 'close')
      if (req.url === `/db_api_keys/${goodKey}`) {
        res.end(JSON.stringify({ _id: goodKey, appId: 'test', admin: false }))
      } else if (req.method === 'POST') {
        res.end(JSON.stringify({ ok: true, id: 'x', rev: '1-x' }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found', reason: 'missing' }))
      }
    })
    await new Promise<void>(resolve => couch.listen(0, '127.0.0.1', resolve))
    const { port } = couch.address() as AddressInfo
    connections = { couch: nano(`http://127.0.0.1:${port}`) }
  })

  afterEach(async function () {
    await new Promise(resolve => couch.close(resolve))
  })

  async function post(
    path: string,
    opts: { headers?: object; query?: object; body?: object }
  ): Promise<number | undefined> {
    const { headers = {}, query = {}, body = {} } = opts
    const log: any = () => {}
    log.debug = () => {}
    log.debugTime = async (_: string, promise: Promise<unknown>) =>
      await promise
    const request: any = {
      connections,
      date: new Date(),
      headers,
      ip: '127.0.0.1',
      log,
      method: 'POST',
      path,
      req: { body, query }
    }
    const response = await allRoutes(request)
    return response.status
  }

  const deviceBody = {
    appId: 'test',
    deviceDescription: 'test',
    osType: 'ios',
    edgeVersion: '1.0.0',
    edgeBuildNumber: 1
  }

  it('refuses bad legacy API keys without asking CouchDB', async function () {
    for (const id of badIds) {
      const status = await post('/v1/device', {
        headers: { 'x-api-key': id },
        query: { deviceId: 'device' },
        body: deviceBody
      })
      expect(status, id).equals(401)
    }
    expect(couchRequests).deep.equals([])
  })

  it('refuses bad v2 API keys without asking CouchDB', async function () {
    for (const id of badIds) {
      const status = await post('/v2/device', {
        body: { apiKey: id, deviceId: 'device' }
      })
      expect(status, id).equals(401)
    }
    expect(couchRequests).deep.equals([])
  })

  it('refuses bad device ids', async function () {
    for (const id of badIds) {
      const headers = { 'x-api-key': goodKey }
      const statuses = [
        await post('/v1/device', {
          headers,
          query: { deviceId: id },
          body: deviceBody
        }),
        await post('/v1/user/device/attach', {
          headers,
          query: { deviceId: id, userId: 'abc' }
        }),
        await post('/v2/device', { body: { apiKey: goodKey, deviceId: id } }),
        await post('/v2/login', { body: { apiKey: goodKey, deviceId: id } })
      ]
      expect(statuses, id).deep.equals([400, 400, 400, 400])
    }
    // Checking the legacy API key is the only thing that may reach CouchDB:
    expect([...new Set(couchRequests)]).deep.equals([
      `GET /db_api_keys/${goodKey}`
    ])
  })

  it('does not look up or save a bad id from the database', async function () {
    for (const id of badIds) {
      const row = await getDeviceById(connections, id, new Date())
      expect(row.exists, id).equals(false)
      const error = await row.save().catch((error: unknown) => error)
      expect(String(error), id).equals('Error: Invalid deviceId')
    }
    expect(couchRequests).deep.equals([])
  })

  it('still registers an ordinary device', async function () {
    const status = await post('/v1/device', {
      headers: { 'x-api-key': goodKey },
      query: { deviceId: 'F2CF40C5-AE71' },
      body: deviceBody
    })
    expect(status ?? 200).equals(200)
    expect(couchRequests).deep.equals([
      `GET /db_api_keys/${goodKey}`,
      'GET /push-devices/F2CF40C5-AE71',
      'POST /push-devices'
    ])
  })
})
