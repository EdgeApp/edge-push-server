import {
  asArray,
  asBoolean,
  asDate,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  uncleaner
} from 'cleaners'
import {
  asCouchDoc,
  asMaybeConflictError,
  asMaybeNotFoundError,
  CouchDoc,
  DatabaseSetup,
  makeJsDesign,
  viewToStream
} from 'edge-server-tools'
import { DocumentScope } from 'nano'
import { base64 } from 'rfc4648'

import { asBase64 } from '../types/pushCleaners'
import { Device } from '../types/pushTypes'
import { isSafeCouchId } from '../util/couchId'
import { DbConnections } from './dbConnections'

// Couch rejects an `_all_docs` request with no keys, and very large key lists
// make for unwieldy requests, so batch lookups at this size:
const FETCH_BATCH_SIZE = 500

/**
 * A device returned from the database.
 * To make changes, edit the `device` object, then call `save`.
 */
export interface DeviceRow {
  device: Device
  exists: boolean
  save: () => Promise<void>
}

type CouchDevice = Omit<Device, 'deviceId'>

/**
 * A single phone or other devIce, as stored in Couch.
 * The document ID is the deviceId.
 */
const asCouchDevice = asCouchDoc(
  asObject<CouchDevice>({
    created: asDate,

    // Status:
    apiKey: asOptional(asString),
    deviceToken: asOptional(asString),
    ignoreMarketing: asOptional(asBoolean, false),
    ignorePriceChanges: asOptional(asBoolean, false),
    ip: asOptional(asString),
    location: asOptional(
      asObject({
        country: asString,
        city: asString,
        region: asOptional(asString, '')
      })
    ),
    loginIds: asArray(asBase64),
    visited: asDate
  })
)
const wasCouchDevice = uncleaner(asCouchDevice)

/**
 * Looks up devices that contain a particular login.
 */
const loginIdDesign = makeJsDesign('loginId', ({ emit }) => ({
  map: function (doc) {
    for (let i = 0; i < doc.loginIds.length; ++i) {
      emit(doc.loginIds[i], null)
    }
  }
}))

/**
 * Looks up devices by the IP location sorted by city.
 */
const locationByCityDesign = makeJsDesign('locationByCity', ({ emit }) => ({
  map: function (doc) {
    if (doc.location == null) return
    emit(
      [
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
        doc.location.country || '',
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
        doc.location.region || '',
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
        doc.location.city || ''
      ],
      null
    )
  },
  reduce: '_count'
}))

/**
 * Looks up devices by the IP location sorted by region/state.
 */
const locationByRegionDesign = makeJsDesign('locationByRegion', ({ emit }) => ({
  map: function (doc) {
    if (doc.location == null) return
    emit(
      [
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
        doc.location.country || '',
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
        doc.location.region || '',
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
        doc.location.city || ''
      ],
      null
    )
  },
  reduce: '_count'
}))

/**
 * Looks up devices by API key, then by IP location.
 *
 * Between them the key and the row value carry everything an audience query
 * needs: the location in the key, and the fields that decide whether the
 * device can be sent to in the value, so the query never has to fetch the
 * documents themselves. Devices with no location are absent from this view,
 * and are therefore unreachable by location targeting.
 *
 * The map runs inside Couch's view server, which has no `??` helper (sucrase
 * compiles it to one), so the null checks are spelled out as ternaries.
 */
const apiKeyLocationDesign = makeJsDesign('apiKeyLocation', ({ emit }) => ({
  map: function (doc) {
    if (doc.apiKey == null || doc.location == null) return
    emit(
      [
        doc.apiKey,
        doc.location.country != null ? doc.location.country : '',
        doc.location.region != null ? doc.location.region : '',
        doc.location.city != null ? doc.location.city : ''
      ],
      {
        deviceToken: doc.deviceToken,
        ignoreMarketing: doc.ignoreMarketing === true,
        visited: doc.visited
      }
    )
  },
  reduce: '_count'
}))

export const couchDevicesSetup: DatabaseSetup = {
  name: 'push-devices',
  documents: {
    '_design/loginId': loginIdDesign,
    '_design/locationByCity': locationByCityDesign,
    '_design/locationByRegion': locationByRegionDesign,
    '_design/apiKeyLocation': apiKeyLocationDesign
  }
}

export const countDevicesByLocation = async (
  connections: DbConnections,
  location: { country?: string; region?: string; city?: string }
): Promise<
  Array<{
    key: string[]
    count: number
  }>
> => {
  const db = connections.couch.use(couchDevicesSetup.name)

  const { country, region, city } = location

  let startKey: string[]
  let viewName: string
  const isRegionlessQuery = city != null && region == null

  if (isRegionlessQuery) {
    // Query by country and maybe city:
    startKey = [
      ...(country == null ? [] : [country]),
      ...(city == null ? [] : [city])
    ]
    viewName = 'locationByCity'
  } else {
    // Query by country, region, and maybe city:
    startKey = [
      ...(country == null ? [] : [country]),
      ...(region == null ? [] : [region]),
      ...(city == null ? [] : [city])
    ]
    viewName = 'locationByRegion'
  }

  const endKey = [...startKey, 'zzzzzz']

  const queryParams = {
    start_key: startKey,
    end_key: endKey
  }

  const results = await db.view(viewName, viewName, {
    ...queryParams,
    reduce: true,
    group: true,
    // Use grouping for country/city queries to expose the regions.
    // This is useful to verify your query matches a single target region.
    group_level: startKey.length + (isRegionlessQuery ? 1 : 0)
  })

  return results.rows.map(row => {
    const key = asOptional(asArray(asString), [])(row.key)
    const count: number = asNumber(row.value)
    return { key: key, count }
  })
}

/**
 * Counts the located devices under an API key, by country, straight from the
 * view's reduce, so it answers in milliseconds however large the key is. The
 * names are exactly what ip-api stored, which is what an audience filter
 * matches on. These are registration counts before the token and opt-out
 * checks, so they run above what an audience query returns.
 */
export async function countDevicesByCountry(
  connections: DbConnections,
  apiKey: string
): Promise<Array<{ country: string; count: number }>> {
  const db = connections.couch.use(couchDevicesSetup.name)
  const response = await db.view('apiKeyLocation', 'apiKeyLocation', {
    reduce: true,
    group_level: 2,
    start_key: [apiKey],
    end_key: [apiKey, 'zzzzzz']
  })
  return response.rows.flatMap(row => {
    const key = asMaybe(asArray(asString))(row.key)
    const count = asMaybe(asNumber)(row.value)
    if (key == null || count == null) return []
    return [{ country: key[1] ?? '', count }]
  })
}

/**
 * Looks up a device by its id.
 * If the device does not exist in the database, creates a fresh row.
 */
export async function getDeviceById(
  connections: DbConnections,
  deviceId: string,
  date: Date
): Promise<DeviceRow> {
  const db = connections.couch.use(couchDevicesSetup.name)

  const emptyDevice = {
    id: deviceId,
    doc: {
      created: date,
      apiKey: undefined,
      deviceToken: undefined,
      ignoreMarketing: false,
      ignorePriceChanges: false,
      loginIds: [],
      visited: date
    }
  }
  if (!isSafeCouchId(deviceId)) return makeDeviceRow(db, emptyDevice)

  const raw = await db.get(deviceId).catch(error => {
    if (asMaybeNotFoundError(error) != null) return
    throw error
  })

  if (raw == null) return makeDeviceRow(db, emptyDevice)
  return makeDeviceRow(db, asCouchDevice(raw))
}

/** One batch of a by-id lookup, along with how far through the ids we are. */
export interface DeviceBatch {
  deviceRows: DeviceRow[]
  /** How many of the requested ids have been read so far. */
  idsRead: number
}

/**
 * Looks up many devices at once, skipping any ids that are missing, deleted, or
 * unreadable. Ids are de-duplicated, and the lookup runs in batches to keep
 * individual Couch requests small.
 *
 * This yields per batch rather than returning everything at once, so a caller
 * working through hundreds of thousands of ids can report progress instead of
 * going quiet for the whole lookup.
 */
export async function* streamDeviceBatchesByIds(
  connections: DbConnections,
  deviceIds: string[]
): AsyncIterableIterator<DeviceBatch> {
  const db = connections.couch.use(couchDevicesSetup.name)
  const unique = [...new Set(deviceIds)]

  for (let i = 0; i < unique.length; i += FETCH_BATCH_SIZE) {
    const keys = unique.slice(i, i + FETCH_BATCH_SIZE)
    const response = await db.fetch({ keys })

    const deviceRows: DeviceRow[] = []
    for (const row of response.rows) {
      // Missing and deleted ids come back as rows without a document:
      if ('error' in row || row.doc == null) continue
      const couchDevice = asMaybe(asCouchDevice)(row.doc)
      if (couchDevice == null) continue
      deviceRows.push(makeDeviceRow(db, couchDevice))
    }
    yield { deviceRows, idsRead: Math.min(i + keys.length, unique.length) }
  }
}

/**
 * Finds all the devices that have logged into this account.
 */
export async function getDevicesByLoginId(
  connections: DbConnections,
  loginId: Uint8Array
): Promise<DeviceRow[]> {
  const db = connections.couch.use(couchDevicesSetup.name)
  const response = await db.view('loginId', 'loginId', {
    include_docs: true,
    key: base64.stringify(loginId)
  })
  return response.rows.map(row => makeDeviceRow(db, asCouchDevice(row.doc)))
}

function makeDeviceRow(
  db: DocumentScope<unknown>,
  clean: CouchDoc<CouchDevice>
): DeviceRow {
  const device = { ...clean.doc, deviceId: clean.id }
  let rev = clean.rev
  let base = { ...device }

  return {
    device,

    get exists(): boolean {
      return rev != null
    },

    async save(): Promise<void> {
      // Never create things like design documents:
      if (clean.id !== '' && !isSafeCouchId(clean.id)) {
        throw new Error('Invalid deviceId')
      }

      while (true) {
        // Write to the database:
        const doc: CouchDoc<CouchDevice> = {
          doc: device,
          id: clean.id,
          rev
        }
        const response = await db.insert(wasCouchDevice(doc)).catch(error => {
          if (asMaybeConflictError(error) == null) throw error
        })

        // If that worked, the merged document is now the latest:
        if (response?.ok === true) {
          rev = response.rev
          base = { ...device }
          return
        }

        // Something went wrong, so grab the latest remote document:
        const raw = await db.get(doc.id)
        const remote = asCouchDevice(raw)
        rev = remote.rev

        // If we don't have local edits, take the remote field:
        if (device.apiKey === base.apiKey) {
          device.apiKey = remote.doc.apiKey
        }
        if (device.deviceToken === base.deviceToken) {
          device.deviceToken = remote.doc.deviceToken
        }
        if (device.ignoreMarketing === base.ignoreMarketing) {
          device.ignoreMarketing = remote.doc.ignoreMarketing
        }
        if (device.ignorePriceChanges === base.ignorePriceChanges) {
          device.ignorePriceChanges = remote.doc.ignorePriceChanges
        }
        if (device.loginIds === base.loginIds) {
          device.loginIds = remote.doc.loginIds
        }
        if (device.visited < remote.doc.visited) {
          device.visited = remote.doc.visited
        }
      }
    }
  }
}

export async function* streamDevicesByLocation(
  connections: DbConnections,
  location: { country?: string; region?: string; city?: string }
): AsyncIterableIterator<DeviceRow> {
  const db = connections.couch.use(couchDevicesSetup.name)

  const { country, region, city } = location

  let startKey: string[]
  let viewName: string
  const isRegionlessQuery = city != null && region == null

  if (isRegionlessQuery) {
    // Query by country and maybe city:
    startKey = [
      ...(country == null ? [] : [country]),
      ...(city == null ? [] : [city])
    ]
    viewName = 'locationByCity'
  } else {
    // Query by country, region, and maybe city:
    startKey = [
      ...(country == null ? [] : [country]),
      ...(region == null ? [] : [region]),
      ...(city == null ? [] : [city])
    ]
    viewName = 'locationByRegion'
  }

  const endKey = [...startKey, 'zzzzzz']

  const queryParams = {
    start_key: startKey,
    end_key: endKey
  }

  for await (const doc of viewToStream(async params => {
    return await db.view(viewName, viewName, {
      reduce: false,
      ...queryParams,
      ...params
    })
  })) {
    const couchDevice = asMaybe(asCouchDevice)(doc)
    if (couchDevice == null) continue
    yield makeDeviceRow(db, couchDevice)
  }
}

/**
 * Builds a CouchDB start key of [apiKey, country, region, city], stopping at the
 * first missing location field so the range stays a valid prefix.
 */
function makeApiKeyLocationStartKey(
  apiKey: string,
  location: { country?: string; region?: string; city?: string }
): string[] {
  const key = [apiKey]
  for (const part of [location.country, location.region, location.city]) {
    if (part == null) break
    key.push(part)
  }
  return key
}

/**
 * What the `apiKeyLocation` view stores alongside each device, so that an
 * audience query can work from the index alone.
 */
export interface DeviceSummary {
  deviceId: string
  apiKey: string
  country: string
  region: string
  city: string
  deviceToken: string | undefined
  ignoreMarketing: boolean
  visited: Date
}

const asViewValue = asObject({
  deviceToken: asOptional(asString),
  ignoreMarketing: asOptional(asBoolean, false),
  visited: asOptional(asDate, () => new Date(0))
})

// Rows to pull per request while paging through the view. Measured against
// the production index: pages of 2,048 rows scanned at about 9,000 rows a
// second and pages of 20,000 at about 18,000, with the bytes per row the
// same, so the larger page halves a whole-country audience query. Each page
// is about 6 MB of JSON, which the server parses comfortably.
const VIEW_PAGE_SIZE = 20_000

/**
 * Streams a summary of every device registered under an API key, optionally
 * narrowed by location. With no country at all this walks the key's whole
 * slice of the index, every country included.
 *
 * This reads the view rows only. Fetching the documents would mean pulling
 * hundreds of megabytes to read a handful of fields, since the view spans a
 * whole country and the location filters are applied afterwards.
 */
export async function* streamDeviceSummariesByApiKeyLocation(
  connections: DbConnections,
  apiKey: string,
  location: { country?: string; region?: string; city?: string }
): AsyncIterableIterator<DeviceSummary> {
  const db = connections.couch.use(couchDevicesSetup.name)
  const startKey = makeApiKeyLocationStartKey(apiKey, location)
  const endKey = [...startKey, 'zzzzzz']

  let params: object = { start_key: startKey }
  while (true) {
    const response = await db.view('apiKeyLocation', 'apiKeyLocation', {
      reduce: false,
      include_docs: false,
      limit: VIEW_PAGE_SIZE,
      end_key: endKey,
      ...params
    })
    const { rows } = response
    if (rows.length === 0) return

    for (const row of rows) {
      const value = asMaybe(asViewValue)(row.value)
      if (value == null) continue
      // The location lives in the key, not the value:
      const key = asMaybe(asArray(asString))(row.key) ?? []
      yield {
        ...value,
        deviceId: row.id,
        apiKey,
        country: key[1] ?? '',
        region: key[2] ?? '',
        city: key[3] ?? ''
      }
    }

    if (rows.length < VIEW_PAGE_SIZE) return
    // Resume after the last row, which needs the doc id to break ties between
    // devices sharing a location:
    const last = rows[rows.length - 1]
    params = { start_key: last.key, start_key_doc_id: last.id, skip: 1 }
  }
}
