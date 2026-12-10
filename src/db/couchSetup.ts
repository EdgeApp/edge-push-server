import {
  DatabaseSetup,
  setupDatabase,
  SetupDatabaseOptions
} from 'edge-server-tools'

import { serverConfig } from '../serverConfig'
import { couchApiKeysSetup } from './couchApiKeys'
import { couchCapturesSetup } from './couchCaptures'
import { couchDevicesSetup } from './couchDevices'
import { couchEventsSetup } from './couchPushEvents'
import { settingsSetup, syncedReplicators } from './couchSettings'
import { DbConnections } from './dbConnections'

// ---------------------------------------------------------------------------
// Databases
// ---------------------------------------------------------------------------

const devicesSetup: DatabaseSetup = { name: 'db_devices' }

const usersSetup: DatabaseSetup = {
  name: 'db_user_settings'
  // documents: {
  //   '_design/filter': makeJsDesign('by-currency', ?),
  //   '_design/map': makeJsDesign('currency-codes', ?)
  // }
}

// ---------------------------------------------------------------------------
// Setup routine
// ---------------------------------------------------------------------------

/**
 * Lists the databases the server uses, after `push-settings`.
 * A capture-only server also records its would-be pushes.
 */
export function databaseSetups(captureOnly: boolean): DatabaseSetup[] {
  return [
    couchApiKeysSetup,
    couchDevicesSetup,
    couchEventsSetup,
    devicesSetup,
    usersSetup,
    ...(captureOnly ? [couchCapturesSetup] : [])
  ]
}

export async function setupDatabases(
  connections: DbConnections,
  disableWatching: boolean = false
): Promise<void> {
  const { captureOnly, currentCluster } = serverConfig
  const options: SetupDatabaseOptions = {
    currentCluster,
    replicatorSetup: syncedReplicators,
    disableWatching
  }

  await setupDatabase(connections.couch, settingsSetup, options)
  await Promise.all(
    databaseSetups(captureOnly).map(
      async setup => await setupDatabase(connections.couch, setup, options)
    )
  )
}
