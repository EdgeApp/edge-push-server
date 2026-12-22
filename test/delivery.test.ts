import { expect } from 'chai'
import { describe, it } from 'mocha'

import { deliveryOf, hasToken } from '../src/util/delivery'

const device = {
  apiKey: 'demo-api-key',
  deviceToken: 'probe-token',
  ignoreMarketing: false,
  ignorePriceChanges: false
}
const plain = { isMarketing: false, isPriceChange: false }
const sent = {
  send: true,
  apiKey: 'demo-api-key',
  deviceToken: 'probe-token'
}

describe('deliveryOf', function () {
  it('sends to a device with a key and a token', function () {
    expect(deliveryOf(device, plain)).deep.equals(sent)
  })

  it('skips marketing for a device that ignores it', function () {
    expect(
      deliveryOf(
        { ...device, ignoreMarketing: true },
        { ...plain, isMarketing: true }
      )
    ).deep.equals({ send: false, reason: 'marketing-off' })
    // Other messages still go:
    expect(deliveryOf({ ...device, ignoreMarketing: true }, plain)).deep.equals(
      sent
    )
  })

  it('skips price changes for a device that ignores them', function () {
    expect(
      deliveryOf(
        { ...device, ignorePriceChanges: true },
        { ...plain, isPriceChange: true }
      )
    ).deep.equals({ send: false, reason: 'price-changes-off' })
  })

  it('skips a device with no api key', function () {
    expect(deliveryOf({ ...device, apiKey: undefined }, plain)).deep.equals({
      send: false,
      reason: 'no-api-key'
    })
  })

  it('skips a device with a missing or empty token', function () {
    for (const deviceToken of [undefined, '']) {
      expect(deliveryOf({ ...device, deviceToken }, plain)).deep.equals({
        send: false,
        reason: 'no-token'
      })
    }
  })

  it('names the first reason, in order', function () {
    const nothing = {
      apiKey: undefined,
      deviceToken: undefined,
      ignoreMarketing: true,
      ignorePriceChanges: true
    }
    const both = { isMarketing: true, isPriceChange: true }

    expect(deliveryOf(nothing, both)).deep.equals({
      send: false,
      reason: 'marketing-off'
    })
    expect(deliveryOf(nothing, { ...both, isMarketing: false })).deep.equals({
      send: false,
      reason: 'price-changes-off'
    })
    expect(deliveryOf(nothing, plain)).deep.equals({
      send: false,
      reason: 'no-api-key'
    })
    expect(
      deliveryOf({ ...nothing, apiKey: 'demo-api-key' }, plain)
    ).deep.equals({ send: false, reason: 'no-token' })
  })
})

describe('hasToken', function () {
  it('counts a missing or empty token as none', function () {
    expect(hasToken({ deviceToken: 'probe-token' })).equals(true)
    expect(hasToken({ deviceToken: undefined })).equals(false)
    expect(hasToken({ deviceToken: '' })).equals(false)
  })
})
