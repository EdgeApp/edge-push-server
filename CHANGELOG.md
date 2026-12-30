# edge-notification-server

## Unreleased

- added: A `captureOnly` server option for test environments. `publishDaemon` records each would-be push, or the reason it skipped a device, in a `push-captures` database instead of sending it, and never initializes Firebase.
- added: A marketing push endpoint, `POST /marketing/push`. One call sends a message to a single device or login (a test), to an explicit list of device ids, or to the audience a location filter resolves to: include/exclude lists of countries, cities and regions, where the lines within a list are alternatives, the lists narrow each other, and an empty country include means every country. Region and city rules are accepted only with exactly one included country, since those values are stored without their country. With `dryRun: true` it resolves the audience and reports it without sending, so the caller can review the list and then send exactly those ids. Sends to a list stream a progress log, and each send may carry an optional Edge deep link (`url`) that the app opens after login, accepted only from an allow-list of buy, sell, swap, exchange, plugin (without a query), promotion, fund-account and earn links since the app follows any link it can parse, and an optional `label` that the server logs beside the campaign id. Tests obey the marketing opt-out like any other send.
- added: `GET /marketing/countries`, the countries devices are located in under the caller's targeted keys, with counts, so a caller can offer exactly the names an audience filter matches.
- added: A `marketer` flag and a `targetApiKeys` list on API keys. The marketing endpoint requires the flag (or `admin`) and only reaches devices registered under the listed keys, so the api keys baked into the apps cannot call it.
- fixed: Recognize Firebase's current "token not registered" error, so devices whose app has been uninstalled get their tokens cleared instead of being retried on every send forever.
- fixed: Skip devices registered with an empty token instead of sending them to Firebase, which rejected every one with "Exactly one of topic, token or condition is required".
- fixed: Log the device and error when a push fails. The details were being passed to Pino in the wrong argument order, so every failure logged as a bare "Unknown error".
- security: Reject API keys and device ids that CouchDB would treat as something other than a document, such as `_local/../../_all_dbs`. Nano leaves these unescaped, so a caller could reach any path on the database server with our login.
- security: Stop returning a device's `loginIds`, so a device id no longer reveals who uses the device. The field is now always an empty array.
- security: Only accept the push messages the app itself creates for events, which excludes links and marketing messages. Events saved earlier are checked before sending.
- security: Only send event text that the app is known to use, so callers can no longer write their own notifications. Price alerts with unknown text go out in plain English instead, and other events are skipped.
- security: Log a short hash in place of device and login ids.

## 2.5.0 (2025-05-08)

- changed: Move API keys to a separate settings document.
- fixed: Close the AMQP client when the CLI exits. This keeps the CLI from hanging.
- fixed: Limit the number of in-flight messages to prevent the publisher from crashing.

## 2.4.1 (2024-12-23)

- fixed: Do not exit the price-change daemon when a rate is missing
- fixed: Make the rates backend configurable.
- fixed: Send a NACK when we fail to deliver a message.

## 2.4.0 (2024-12-16)

- added: Validate deviceTokens with a RegExp.
- changed: Add a RabbitMQ queue in front of the publishing process.
- removed: Unused legacy databases. The v1 routes continue to support security message registration, but won't remember any preferences.

## 2.3.3 (2024-10-08)

- fixed: Do not return 500 errors when CouchDB views are out-of-date.

## 2.3.2 (2024-09-14)

- fixed: Broken notifications due to deprecated Firebase API.

## 2.3.1 (2024-02-28)

- fixed: Don't fail sends when multiple Edge API keys share the same Firebase credentials.

## 2.3.0 (2023-05-01)

- added: Pino logging
- fixed: Avoid devices with invalid tokens in the `push-marketing` tool.
- fixed: Correctly report the device count in the `push-marketing` tool.

## 2.2.2 (2023-01-11)

- added: Marketing push-server notification CLI tool (`yarn cli push-marketing`)
- added: Record device IP and location
- added: Marketing opt-out setting for devices

## 2.2.1 (2022-10-18)

- changed: Optimize daemon loop processes, so we check more recent events more frequently.

## 2.2.0 (2022-10-11)

- added: Implement `any` and `all` trigger types for merging multiple triggers.
- removed: Do not broadcast transactions in response to price changes.
- removed: Stop performing string replacements for the messages associated with address-balance, price-level, and tx-confirm triggers.

## 2.1.0 (2022-10-06)

- added: Add a `send-message` CLI command for sending test messages,
- changed: Run daemon loops in Node.js child processes for stability.
- fixed: Do not push duplicate messages if the same phone is registered twice.
- fixed: Correctly read balances for EVM native currencies.

## 2.0.0 (2022-09-09)

- added: Introduce v2 API endpoints with more symmetry between devices & logins and support for more advanced subscription types.
- added: Migrate v1 login notification subscriptions to the new v2 database.
- removed: Stop sending push notifications for v1 price subscriptions.

## 1.4.0 (2022-08-26)

- added: Return a `fallbackSettings` flag when fetching missing currency settings.
- changed: Return better error messages when cleaners fail.
- changed: Return error messages as `error` instead of `message`.

## 1.3.1 (2022-08-02)

- fixed: Handle missing database items more correctly, either with proper errors or with fallbacks.

## 1.3.0 (2022-07-28)

- changed: Replace the Express routing with Serverlet.

## 1.2.0 (2022-07-27)

- changed: Move the logs to `/var/log/pm2`.
- fixed: Do not crash when accessing unregistered currency codes.

## 1.1.1 (2022-07-19)

- added: Travis CI integration.
- fixed: Upgrade vulnerable dependencies.

## 1.1.0 (2022-06-17)

- added: Document the deployment process.
- added: pm2 and logrotate config files.
- added: Automatically create & replicate necessary CouchDB databases.
- added: A new `push-settings` database to hold configuration documents.
- added: A new `pushServerConfig.json` file, created & managed by cleaner-config.
- changed: Rename the repo to `edge-push-server`.
- changed: Add modern code-quality and build tooling, and fix resulting errors.
- removed: Stop reading the old `serverConfig.json`, moving its contents to `pushServerConfig.json` and the `push-settings/settings` CouchDB document.

## 1.0.0 (2022-06-08)

- added: Began keeping a changelog.
