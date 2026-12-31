import vm from 'vm'

import { handleMessage } from '../../src/daemons/publishDaemon'
import { databaseSetups } from '../../src/db/couchSetup'
import { DbConnections } from '../../src/db/dbConnections'

/** A notification that reached Firebase. */
export interface Push {
  token: string
  title: string
  body: string
  data: { [key: string]: string }
}

/**
 * CouchDB, RabbitMQ and Firebase, kept in memory. Their own checks throw a
 * plain `Error`, so that `knownFailure` does not take one for its test's.
 */
export interface FakeServices {
  connections: DbConnections

  /** What is waiting in the queue. */
  queue: Array<{ body: string; priority?: number }>

  putDoc: (database: string, doc: { _id: string }) => void
  getDoc: (database: string, id: string) => any
  listDocs: (database: string) => any[]

  /** Runs the publish daemon's work over the queue. */
  deliver: () => Promise<Push[]>
}

export const appKey = 'app-key'
export const adminKey = 'admin-key'

export function makeFakeServices(): FakeServices {
  const databases = new Map(
    databaseSetups(false).map(({ name, documents = {} }) => [
      name,
      makeFakeDatabase(documents)
    ])
  )
  const use = (name: string): FakeDatabase => {
    const out = databases.get(name)
    if (out == null) throw new Error(`No database "${name}"`)
    return out
  }

  const queue: FakeServices['queue'] = []
  const connections: any = {
    couch: { use, db: { use } },
    queue: {
      async publish(body: string, opts: { priority?: number }) {
        queue.push({ body, priority: opts.priority })
      }
    }
  }

  const out: FakeServices = {
    connections,
    queue,
    putDoc(database, doc) {
      const { docs } = use(database)
      const _rev = nextRev(docs.get(doc._id)?._rev)
      docs.set(doc._id, clone({ ...doc, _rev }))
    },
    getDoc: (database, id) => clone(use(database).docs.get(id)),
    listDocs: database => [...use(database).docs.values()].map(clone),

    async deliver() {
      const pushes: Push[] = []
      for (const { body } of queue.splice(0)) {
        let acked = false
        await handleMessage(
          {
            connections,
            captureOnly: false,
            async getSender(_connections, apiKey) {
              if (apiKey !== appKey) throw new Error(`No sender for ${apiKey}`)
              return {
                async send({ data, notification, token }: any) {
                  pushes.push({ token, ...notification, data })
                  return 'sent'
                }
              }
            }
          },
          {
            async ack() {
              acked = true
            },
            bodyToString: () => body,
            properties: {}
          }
        )
        if (!acked) throw new Error('The message is still in the queue')
      }
      return pushes
    }
  }

  out.putDoc('db_api_keys', { _id: appKey, appId: 'app', admin: false } as any)
  out.putDoc('db_api_keys', { _id: adminKey, appId: '', admin: true } as any)
  return out
}

interface FakeDatabase {
  docs: Map<string, any>
  get: (id: string) => Promise<any>
  insert: (doc: any) => Promise<{ ok: true; rev: string }>
  view: (design: string, view: string, params: ViewParams) => Promise<any>
}

interface ViewParams {
  include_docs: true
  key?: string
  limit?: number
  skip?: number
  start_key?: string
  start_key_doc_id?: string
}

/**
 * Checks revisions like CouchDB, and answers views by running the map
 * functions in the server's own design documents.
 */
function makeFakeDatabase(designs: { [id: string]: any }): FakeDatabase {
  const docs = new Map<string, any>()

  return {
    docs,

    async get(id) {
      const doc = docs.get(id)
      if (doc == null) throw couchError(404, 'not_found')
      return clone(doc)
    },

    async insert(doc) {
      const { _id, _rev } = doc
      const old = docs.get(_id)
      if (old?._rev !== _rev) throw couchError(409, 'conflict')
      const rev = nextRev(_rev)
      docs.set(_id, clone({ ...doc, _rev: rev }))
      return { ok: true, rev }
    },

    async view(design, view, params) {
      const {
        include_docs: includeDocs,
        key,
        limit = Infinity,
        skip = 0,
        start_key: startKey,
        start_key_doc_id: startId = '',
        ...unknownParams
      } = params
      if (!includeDocs || Object.keys(unknownParams).length > 0) {
        throw new Error(`Unknown view options: ${JSON.stringify(params)}`)
      }

      const rows: Array<{ id: string; key: string; doc: any }> = []
      const { map } = designs[`_design/${design}`].views[view]
      for (const doc of docs.values()) {
        const emit = (key: string): void => {
          rows.push({ id: doc._id, key, doc: clone(doc) })
        }
        vm.runInNewContext(`(${String(map)})`, { emit })(clone(doc))
      }

      const matches = rows
        .filter(row => key == null || row.key === key)
        .filter(
          row =>
            startKey == null ||
            row.key > startKey ||
            (row.key === startKey && row.id >= startId)
        )
        .sort((a, b) =>
          a.key === b.key ? compare(a.id, b.id) : compare(a.key, b.key)
        )
      return { rows: matches.slice(skip, skip + limit) }
    }
  }
}

function nextRev(rev: string = '0'): string {
  return `${parseInt(rev) + 1}-a`
}

function couchError(statusCode: number, error: string): Error {
  return Object.assign(new Error(error), { error, statusCode })
}

/** Documents travel as JSON, which drops undefined and turns dates to text. */
function clone(doc: any): any {
  return doc == null ? undefined : JSON.parse(JSON.stringify(doc))
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
