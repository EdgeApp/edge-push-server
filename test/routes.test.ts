import { expect } from 'chai'
import { utils } from 'ethers'
import express from 'express'
import http from 'http'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'
import * as nodeFetchModule from 'node-fetch'
import { withCors } from 'serverlet'
import { makeExpressRoute } from 'serverlet/express'

import { withLogging } from '../src/server/middleware/withLogging'
import { allRoutes } from '../src/server/urls'
import { base58 } from '../src/util/base58'
import { logger } from '../src/util/logger'
import {
  adminKey,
  appKey,
  FakeServices,
  makeFakeServices
} from './util/fakeServices'
import { knownFailure } from './util/knownFailure'
import { FakeChain, makeFakeChain, runPass } from './util/triggerDaemons'

// The server's modules look `default` up on each call, so it can be replaced:
const nodeFetch = nodeFetchModule as unknown as { default: Function }

const lostLocationIssue =
  'https://github.com/EdgeApp/edge-push-server/issues/95'
const lostTokenIssue = 'https://github.com/EdgeApp/edge-push-server/issues/91'
const badUserIssue = 'https://github.com/EdgeApp/edge-push-server/issues/92'

/** The logins of two accounts, in the two forms the routes use. */
const loginId = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const otherLoginId = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA='
const toUserId = (loginId: string): string =>
  base58.stringify(Buffer.from(loginId, 'base64'))

const ip = '203.0.113.5'
const otherIp = '203.0.113.6'

const pushMessage = {
  title: 'Action Complete',
  body: 'Edge has finished working on your behalf.'
}
const address = utils.getAddress('0x' + '11'.repeat(20))
const trigger = {
  type: 'address-balance',
  pluginId: 'polygon',
  address,
  aboveAmount: '5'
}
const makeEvent = (eventId: string, extra: object = {}): any => ({
  eventId,
  pushMessage,
  trigger,
  ...extra
})

interface Reply {
  status: number
  body: any
}

describe('routes', function () {
  const realFetch = nodeFetch.default
  const { level } = logger
  let services: FakeServices
  let server: http.Server
  let baseUrl: string
  let ipLookups: string[]
  let canLocate: boolean
  /** When this is set, lookups wait here until the test lets them go on. */
  let heldLookups: Array<() => void> | undefined

  before(function () {
    logger.level = 'silent'

    // The only outside service these routes use is the IP lookup:
    nodeFetch.default = async (url: string) => {
      const match = /^https:\/\/pro\.ip-api\.com\/json\/([^?]*)\?/.exec(url)
      if (match == null) throw new Error(`Unexpected request to ${url}`)
      ipLookups.push(match[1])
      if (heldLookups != null) {
        await new Promise<void>(resolve => heldLookups?.push(resolve))
      }
      const reply = canLocate
        ? {
            status: 'success',
            country: 'Canada',
            countryCode: 'CA',
            region: 'QC',
            regionName: 'Quebec',
            city: `City of ${match[1]}`
          }
        : { status: 'fail', message: 'reserved range' }
      return { ok: true, json: async () => reply }
    }
  })
  after(function () {
    logger.level = level
    nodeFetch.default = realFetch
  })

  beforeEach(async function () {
    services = makeFakeServices()
    ipLookups = []
    canLocate = true
    heldLookups = undefined

    // The same setup as src/server/index.ts, which starts itself on import,
    // without the marketing tool:
    const { connections } = services
    const app = express()
    app.enable('trust proxy')
    app.use(express.json({ limit: '1mb' }))
    app.use(
      '/',
      makeExpressRoute(
        withCors(withLogging(request => allRoutes({ ...request, connections })))
      )
    )
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${port}`
  })
  afterEach(async function () {
    for (const resume of heldLookups ?? []) resume()
    heldLookups = undefined
    await new Promise(resolve => server.close(resolve))
  })

  async function send(
    method: string,
    path: string,
    body?: object,
    headers: object = {}
  ): Promise<Reply> {
    const response = await realFetch(baseUrl + path, {
      body: body == null ? undefined : JSON.stringify(body),
      headers: {
        connection: 'close',
        'content-type': 'application/json',
        'x-forwarded-for': ip,
        ...headers
      },
      method
    })
    // Some answers have no body:
    const text: string = await response.text()
    return {
      status: response.status,
      body: text === '' ? undefined : JSON.parse(text)
    }
  }

  /** Calls a v2 route as the app does. */
  const callV2 = async (
    path: string,
    body: object = {},
    headers: object = {}
  ): Promise<Reply> =>
    await send(
      'POST',
      path,
      { apiKey: appKey, deviceId: 'phone', ...body },
      headers
    )

  /** Calls a v1 route, which has its API key in the headers. */
  const callV1 = async (
    method: string,
    path: string,
    body?: object,
    apiKey: string = appKey
  ): Promise<Reply> => await send(method, path, body, { 'x-api-key': apiKey })

  const getDevice = (id: string = 'phone'): any =>
    services.getDoc('push-devices', id)
  const listEventIds = (reply: Reply): string[] => {
    expect(reply.status).equals(200)
    return reply.body.events.map((event: any) => event.eventId)
  }

  /** Registers a device with its own token, and logs it into accounts. */
  async function addDevice(
    deviceId: string,
    loginIds: string[]
  ): Promise<void> {
    const reply = await callV2('/v2/device/update/', {
      deviceId,
      deviceToken: `${deviceId}-token`,
      data: { loginIds }
    })
    expect(reply.status).equals(200)
  }

  it('answer the health check, and refuse unknown paths', async function () {
    expect((await send('GET', '/')).status).equals(200)
    expect((await send('GET', '/v2/nowhere')).status).equals(404)
  })

  describe('v2 requests', function () {
    const paths = [
      '/v2/device',
      '/v2/device/update',
      '/v2/login',
      '/v2/login/update'
    ]
    for (const path of paths) {
      it(`${path} refuses a wrong key or a bad request`, async function () {
        const wrongKey = await callV2(path, { apiKey: 'wrong', loginId })
        expect(wrongKey.status).equals(401)
        const noKey = await callV2(path, { apiKey: undefined, loginId })
        expect(noKey.status).equals(400)
        const badToken = await callV2(path, { deviceToken: 'a b', loginId })
        expect(badToken.status).equals(400)
        expect(services.listDocs('push-devices')).deep.equals([])
      })
    }
  })

  describe('/v2/device', function () {
    it('saves a new device', async function () {
      // The app ends its device paths with a slash:
      const reply = await callV2('/v2/device/', { deviceToken: 'token' })
      expect(reply.status).equals(200)
      expect(reply.body.events).deep.equals([])
      expect(reply.body.ignoreMarketing).equals(false)
      expect(reply.body.ignorePriceChanges).equals(false)

      const device = getDevice()
      expect(device.apiKey).equals(appKey)
      expect(device.deviceToken).equals('token')
      expect(device.loginIds).deep.equals([])
    })

    it('keeps the token when Firebase gives the app a blank one', async function () {
      await callV2('/v2/device', { deviceToken: 'token' })
      const reply = await callV2('/v2/device', { deviceToken: '' })
      expect(reply.status).equals(200)
      expect(getDevice().deviceToken).equals('token')
    })

    it('records the visit', async function () {
      await callV2('/v2/device')
      const { _rev, ...device } = getDevice()
      const old = '2026-01-01T00:00:00.000Z'
      services.putDoc('push-devices', { ...device, created: old, visited: old })

      const start = new Date().toISOString()
      await callV2('/v2/device')
      expect(getDevice().created).equals(old)
      expect(getDevice().visited >= start).equals(true)
    })

    for (const path of ['/v2/device', '/v2/device/update']) {
      it(`${path} locates the device when its IP changes`, async function () {
        const data = {}
        await callV2(path, { data })
        await callV2(path, { data })
        expect(ipLookups).deep.equals([ip])
        expect(getDevice().location).deep.equals({
          country: 'Canada',
          region: 'QC',
          city: `City of ${ip}`
        })

        const headers = { 'x-forwarded-for': otherIp }
        await callV2(path, { data }, headers)
        expect(ipLookups).deep.equals([ip, otherIp])
        expect(getDevice().location.city).equals(`City of ${otherIp}`)
      })

      it(`${path} answers when the device cannot be located`, async function () {
        canLocate = false
        const reply = await callV2(path, { data: {} })
        expect(reply.status).equals(200)
        expect(getDevice().location).equals(undefined)
      })

      knownFailure(
        lostLocationIssue,
        `${path} locates the device once the lookup works again`,
        async function () {
          canLocate = false
          await callV2(path, { data: {} })
          canLocate = true
          await callV2(path, { data: {} })
          return () => {
            expect(getDevice().location?.country).equals('Canada')
          }
        }
      )
    }
  })

  describe('/v2/device/update', function () {
    it('saves settings, and keeps the ones it is not given', async function () {
      const data = {
        ignoreMarketing: true,
        ignorePriceChanges: true,
        loginIds: [loginId]
      }
      const reply = await callV2('/v2/device/update', { data })
      expect(reply.status).equals(200)
      expect(reply.body.ignoreMarketing).equals(true)
      expect(reply.body.ignorePriceChanges).equals(true)

      // Change one setting at a time, and read them back:
      const update = async (data: object): Promise<boolean[]> => {
        await callV2('/v2/device/update', { data })
        const { body } = await callV2('/v2/device')
        return [body.ignoreMarketing, body.ignorePriceChanges]
      }
      expect(await update({})).deep.equals([true, true])
      expect(await update({ ignoreMarketing: false })).deep.equals([
        false,
        true
      ])
      expect(await update({ ignoreMarketing: true })).deep.equals([true, true])
      expect(await update({ ignorePriceChanges: false })).deep.equals([
        true,
        false
      ])
      expect(getDevice().loginIds).deep.equals([loginId])
    })

    // The app makes both calls when someone logs in, without waiting:
    for (const updateIsLast of [true, false]) {
      const name = updateIsLast ? 'last' : 'first'
      it(`saves settings when another call overlaps, and it ends ${name}`, async function () {
        await callV2('/v2/device')
        const headers = { 'x-forwarded-for': otherIp }
        const data = { ignoreMarketing: true, loginIds: [loginId] }
        const update = async (): Promise<Reply> =>
          await callV2('/v2/device/update', { data }, headers)
        const fetch = async (): Promise<Reply> =>
          await callV2('/v2/device', {}, headers)

        // Both calls have read the device once they look the new IP up:
        const lookups: Array<() => void> = []
        heldLookups = lookups
        const replies: Array<Promise<Reply>> = []
        for (const call of updateIsLast ? [fetch, update] : [update, fetch]) {
          replies.push(call())
          const end = Date.now() + 1000
          while (lookups.length < replies.length) {
            if (Date.now() > end) throw new Error('No lookup in time')
            await new Promise(resolve => setTimeout(resolve, 5))
          }
        }
        for (const [i, reply] of replies.entries()) {
          lookups[i]()
          expect((await reply).status).equals(200)
        }
        expect(getDevice().ignoreMarketing).equals(true)
        expect(getDevice().loginIds).deep.equals([loginId])
      })
    }

    it('refuses bad settings without saving them', async function () {
      const data = {
        createEvents: [makeEvent('good'), { eventId: 'bad' }],
        ignoreMarketing: true
      }
      const reply = await callV2('/v2/device/update', { data })
      expect(reply.status).equals(400)
      expect(getDevice().ignoreMarketing).equals(false)
      expect(services.listDocs('push-events')).deep.equals([])
    })

    it('keeps every event it is given', async function () {
      const broadcastTxs = [{ pluginId: 'polygon', rawTx: 'AAEC' }]
      const createEvents = [
        makeEvent('one', { broadcastTxs }),
        makeEvent('two')
      ]
      const reply = await callV2('/v2/device/update', {
        data: { createEvents }
      })
      expect(listEventIds(reply)).deep.equals(['one', 'two'])

      const saved = await callV2('/v2/device')
      expect(listEventIds(saved)).deep.equals(['one', 'two'])
      const { state, ...rest } = saved.body.events[0]
      expect(rest).deep.equals(createEvents[0])
      expect(state).equals('waiting')
    })

    it('replaces an event with the same id', async function () {
      const update = async (aboveAmount: string): Promise<Reply> =>
        await callV2('/v2/device/update', {
          data: {
            createEvents: [
              makeEvent('one', { trigger: { ...trigger, aboveAmount } })
            ]
          }
        })
      await update('5')
      const reply = await update('6')
      for (const { body } of [reply, await callV2('/v2/device')]) {
        expect(body.events.length).equals(1)
        expect(body.events[0].trigger.aboveAmount).equals('6')
      }
    })

    it("leaves other devices' events alone", async function () {
      const createEvents = [makeEvent('one')]
      await callV2('/v2/device/update', { data: { createEvents } })
      const tablet = { deviceId: 'tablet' }
      expect(listEventIds(await callV2('/v2/device', tablet))).deep.equals([])

      const data = { createEvents, removeEvents: ['one'] }
      await callV2('/v2/device/update', { ...tablet, data })
      await callV2('/v2/device/update', {
        ...tablet,
        data: { removeEvents: ['one'] }
      })
      expect(listEventIds(await callV2('/v2/device'))).deep.equals(['one'])
    })
  })

  // Devices and logins have a view of their own for this:
  for (const path of ['/v2/device', '/v2/login']) {
    it(`${path} loses the events that are removed, before and after they fire`, async function () {
      await addDevice('phone', [loginId])
      const call = async (path: string, data?: object): Promise<string[]> =>
        listEventIds(await callV2(path, { loginId, data }))

      const createEvents = ['waiting', 'fired', 'kept'].map(id => makeEvent(id))
      await call(`${path}/update`, { createEvents })
      const fired = services
        .listDocs('push-events')
        .find(doc => doc.eventId === 'fired')
      services.putDoc('push-events', { ...fired, state: 'triggered' })
      expect(await call(path)).deep.equals(['waiting', 'fired', 'kept'])

      const remove = async (eventId: string): Promise<string[]> =>
        await call(`${path}/update`, { removeEvents: [eventId] })
      expect(await remove('waiting')).deep.equals(['fired', 'kept'])
      expect(await call(path)).deep.equals(['fired', 'kept'])
      expect(await remove('fired')).deep.equals(['kept'])
      expect(await call(path)).deep.equals(['kept'])

      // A daemon must only see the one that is left:
      const chain = await makeFakeChain()
      try {
        chain.balances[address] = '5'
        await runPass('balanceDaemon', services, { chain, prices: {} })
      } finally {
        await chain.close()
      }
      expect((await services.deliver()).length).equals(1)
      expect(
        services.listDocs('push-events').map(doc => doc.state)
      ).deep.equals(['cancelled', 'hidden', 'triggered'])
    })
  }

  describe('/v2/login', function () {
    for (const path of ['/v2/login', '/v2/login/update']) {
      it(`${path} needs a login`, async function () {
        const reply = await callV2(path, {
          data: { createEvents: [makeEvent('one')] }
        })
        expect(reply.status).equals(400)
        expect(services.listDocs('push-events')).deep.equals([])
      })
    }

    it('refuses a bad event', async function () {
      await addDevice('phone', [loginId])
      const data = { createEvents: [makeEvent('good'), { eventId: 'bad' }] }
      const reply = await callV2('/v2/login/update', { loginId, data })
      expect(reply.status).equals(400)
      expect(services.listDocs('push-events')).deep.equals([])
    })

    it('shares events between the devices of a login', async function () {
      await addDevice('phone', [loginId])
      await addDevice('tablet', [loginId])
      await addDevice('stranger', [otherLoginId])
      const createEvents = [makeEvent('one'), makeEvent('two')]
      const created = await callV2('/v2/login/update', {
        loginId,
        data: { createEvents }
      })
      expect(listEventIds(created)).deep.equals(['one', 'two'])

      const tablet = { deviceId: 'tablet', loginId }
      const seen = await callV2('/v2/login', tablet)
      expect(listEventIds(seen)).deep.equals(['one', 'two'])
      const removed = await callV2('/v2/login/update', {
        ...tablet,
        data: { removeEvents: ['one'] }
      })
      expect(listEventIds(removed)).deep.equals(['two'])
      const left = await callV2('/v2/login', { loginId })
      expect(listEventIds(left)).deep.equals(['two'])

      const other = await callV2('/v2/login', {
        deviceId: 'stranger',
        loginId: otherLoginId
      })
      expect(listEventIds(other)).deep.equals([])
    })

    it('pushes to every device of the login once a daemon sees the trigger', async function () {
      await addDevice('phone', [loginId])
      await addDevice('tablet', [otherLoginId, loginId])
      await addDevice('stranger', [otherLoginId])
      const broadcastTxs = [{ pluginId: 'nowhere', rawTx: 'AAEC' }]
      await callV2('/v2/login/update', {
        loginId,
        data: { createEvents: [makeEvent('one', { broadcastTxs })] }
      })

      const chain: FakeChain = await makeFakeChain()
      try {
        chain.balances[address] = '5'
        await runPass('balanceDaemon', services, { chain, prices: {} })
      } finally {
        await chain.close()
      }
      expect(await services.deliver()).deep.equals([
        { token: 'phone-token', ...pushMessage, data: {} },
        { token: 'tablet-token', ...pushMessage, data: {} }
      ])

      const { body } = await callV2('/v2/login', { loginId })
      expect(body.events[0].state).equals('triggered')
      expect(body.events[0].broadcastTxErrors).deep.equals([
        'No pluginId "nowhere"'
      ])
    })
  })

  describe('/v1/notification/send', function () {
    const path = '/v1/notification/send'
    const message = {
      title: 'Edge Login Request',
      body: 'Another device is trying to log in.',
      data: { type: 'login' }
    }
    const request = { ...message, userId: toUserId(loginId) }

    it('needs an admin key and a whole message', async function () {
      await addDevice('phone', [loginId])
      const noKey = await send('POST', path, request)
      expect(noKey).deep.equals({
        status: 401,
        body: { error: 'Missing API key' }
      })
      const wrongKey = await callV1('POST', path, request, 'wrong')
      expect(wrongKey.status).equals(401)
      expect((await callV1('POST', path, request)).status).equals(401)

      for (const field of ['title', 'body', 'userId']) {
        const partial = { ...request, [field]: undefined }
        const reply = await callV1('POST', path, partial, adminKey)
        expect(reply.status).equals(400)
      }
      expect(services.queue).deep.equals([])
    })

    it('reaches every device of the login, queued at priority 5', async function () {
      await addDevice('phone', [loginId])
      await addDevice('tablet', [loginId])
      await addDevice('stranger', [otherLoginId])
      const data = { ignoreMarketing: true, ignorePriceChanges: true }
      await callV2('/v2/device/update', { data })

      const reply = await callV1('POST', path, request, adminKey)
      expect(reply.status).equals(200)
      expect(services.queue.map(item => item.priority)).deep.equals([5])
      expect(await services.deliver()).deep.equals([
        { token: 'phone-token', ...message },
        { token: 'tablet-token', ...message }
      ])
    })
  })

  describe('legacy v1 routes', function () {
    const user = `userId=${toUserId(loginId)}`
    const registration = {
      appId: 'co.edgesecure.app',
      tokenId: 'phone-token',
      deviceDescription: 'phone',
      osType: 'ios',
      edgeVersion: '1.0.0',
      edgeBuildNumber: 1
    }

    // The old app reads these answers, although nothing is stored any more:
    const userState = {
      devices: {},
      notifications: { enabled: false, currencyCodes: {} }
    }

    it('register a device and attach its logins', async function () {
      const reply = await callV1(
        'POST',
        '/v1/device?deviceId=phone',
        registration
      )
      expect(reply.status).equals(200)
      expect(getDevice().apiKey).equals(appKey)
      expect(getDevice().deviceToken).equals('phone-token')

      for (const id of [otherLoginId, loginId, loginId]) {
        const query = `deviceId=phone&userId=${toUserId(id)}`
        const path = `/v1/user/device/attach?${query}`
        const attached = await callV1('POST', path)
        expect(attached).deep.equals({ status: 200, body: userState })
      }
      expect(getDevice().loginIds).deep.equals([otherLoginId, loginId])

      // The old app registers again each time it starts:
      await callV1('POST', '/v1/device?deviceId=phone', registration)
      expect(getDevice().loginIds).deep.equals([otherLoginId, loginId])

      const message = { ...pushMessage, userId: toUserId(loginId) }
      await callV1('POST', '/v1/notification/send', message, adminKey)
      expect(await services.deliver()).deep.equals([
        { token: 'phone-token', ...pushMessage, data: {} }
      ])
    })

    const cases: Array<[string, string, object | undefined, object]> = [
      ['GET', '/v1//user', undefined, userState],
      ['POST', '/v1/user/notifications', { currencyCodes: ['BTC'] }, userState],
      ['POST', '/v1/user/notifications/toggle', { enabled: true }, userState],
      [
        'GET',
        '/v1/user/notifications/BTC',
        undefined,
        { '1': false, '24': false, fallbackSettings: true }
      ],
      [
        'PUT',
        '/v1/user/notifications/BTC',
        { hours: '24', enabled: true },
        { '1': false, '24': false }
      ]
    ]
    for (const [method, path, body, answer] of cases) {
      it(`${method} ${path} answers the old app`, async function () {
        const reply = await callV1(method, `${path}?${user}`, body)
        expect(reply).deep.equals({ status: 200, body: answer })

        const noUser = await callV1(method, path, body)
        expect(noUser.status).equals(400)
        const wrongKey = await callV1(method, `${path}?${user}`, body, 'wrong')
        expect(wrongKey.status).equals(401)
        if (body != null) {
          const badBody = await callV1(method, `${path}?${user}`, {})
          expect(badBody.status).equals(400)
        }
      })
    }

    it('refuse a registration without a key, a device or its details', async function () {
      const noDevice = await callV1('POST', '/v1/device', registration)
      expect(noDevice.status).equals(400)
      const noDetails = await callV1('POST', '/v1/device?deviceId=phone', {})
      expect(noDetails.status).equals(400)
      const attach = '/v1/user/device/attach'
      for (const query of ['deviceId=phone', user]) {
        const reply = await callV1('POST', `${attach}?${query}`)
        expect(reply.status).equals(400)
      }

      for (const [path, body] of [
        ['/v1/device?deviceId=phone', registration],
        [`${attach}?deviceId=phone&${user}`, undefined]
      ] as const) {
        const wrongKey = await callV1('POST', path, body, 'wrong')
        expect(wrongKey.status).equals(401)
        expect((await send('POST', path, body)).status).equals(401)
      }
      expect(services.listDocs('push-devices')).deep.equals([])
    })

    knownFailure(
      lostTokenIssue,
      'keep the token when Firebase gives the app none',
      async function () {
        const path = '/v1/device?deviceId=phone'
        await callV1('POST', path, registration)
        await callV1('POST', path, { ...registration, tokenId: undefined })
        return () => {
          expect(getDevice().deviceToken).equals('phone-token')
        }
      }
    )

    knownFailure(badUserIssue, 'refuse a bad user id', async function () {
      const path = '/v1/user/device/attach?deviceId=phone&userId=0OIl'
      const reply = await callV1('POST', path)
      return () => {
        expect(reply.status).equals(400)
      }
    })
  })

  it('C790118: a device that forgets a login gets no more of its messages', async function () {
    await addDevice('phone', [loginId])
    await addDevice('tablet', [loginId, otherLoginId])
    await addDevice('tablet', [otherLoginId])

    const message = { ...pushMessage, userId: toUserId(loginId) }
    await callV1('POST', '/v1/notification/send', message, adminKey)
    const pushes = await services.deliver()
    expect(pushes.map(push => push.token)).deep.equals(['phone-token'])
  })
})
