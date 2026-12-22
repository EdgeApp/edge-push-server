# edge-push-server

[![Build Status](https://app.travis-ci.com/EdgeApp/edge-push-server.svg?branch=master)](https://app.travis-ci.com/EdgeApp/edge-push-server)

This server sends push notifications to Edge client apps. It contains an HTTP server that clients can use to register for notifications, and a background process that checks for price changes and actually sends the messages.

The docs folder has can find [an example of how to use the v2 API](./docs/demo.ts).

## Setup

This server requires a working copies of Node.js, Yarn, PM2, and CouchDB. We also recommend using Caddy to terminate SSL connections.

### Set up logging

Run these commands as a server admin:

```sh
mkdir /var/log/pm2
chown edgy /var/log/pm2
cp ./docs/logrotate /etc/logrotate.d/loginServer
```

### Manage server using `pm2`

First, tell pm2 how to run the server script:

```sh
# install:
pm2 start pm2.json
pm2 save

# check status:
pm2 monit
tail -f /var/log/pushServer.log
tail -f /var/log/priceDaemon.log

# manage:
pm2 reload pm2.json
pm2 restart pm2.json
pm2 stop pm2.json

pm2 restart pushServer // Just the HTTP server
pm2 restart priceDaemon // Just the price checker
```

### Updating

To update the code running on the production server, use the following procedure:

```sh
git pull
yarn
yarn prepare
pm2 restart pm2.json
```

Each deployment should come with its own version bump, changelog update, and git tag.

## Capture-only

Test environments can run every part of the server except delivery. Set `"captureOnly": true` in `pushServerConfig.json`:

- `publishDaemon` handles each queued message as usual, finding the target device, or every device of the target login, and deciding whether that device should get the message.
- Instead of sending, it writes one document per target device to the `push-captures` database. Firebase is never initialized, so no API key needs an `adminsdk`, but the device's API key still needs a row in `db_api_keys`: production drops a push to a key with no row, so capture mode records it as skipped with `no-api-key`. The smallest valid row is `{ "_id": "<api key>", "appId": "<app id>", "admin": false }`; a row without `appId` or `admin` cannot be read, which fails the message as a failed lookup does (see below).
- Each document records the queued message's id (`messageId`, when it has one), the device id, the login id (base64, when the message went to a login), the API key, whether the device has a token (`hasToken`; the token itself is never written), the title, body and data, the `isPriceChange` and `isMarketing` flags, and the `outcome`: `captured` for a would-be send, or `skipped` with a `reason` of `marketing-off`, `price-changes-off`, `no-api-key` or `no-token`.
- `push-captures` has one Mango index on `loginId` and another on `deviceId`, so a query selecting on either uses an index, and is only created in capture-only mode.
- In this mode everything that queues a message gives it an AMQP message id, and each capture's `_id` is that message id and the device id, so every delivery of a message writes the same documents. A capture that cannot be written (or whose API key cannot be looked up) is logged for its device and fails the message, which goes back to the queue at once for one retry; a capture already written is left as it is, so the retry adds no duplicates. The other devices of a login are still written first. A message that fails on a redelivery, for this or any other reason, is logged (`Dropped message that failed again`) and acknowledged, so a failure that lasts costs two passes rather than an endless loop, and leaves that capture missing. RabbitMQ also marks a message as redelivered when the daemon stopped before finishing it, and that delivery then counts as the retry. A message without an id (one queued by a process without `captureOnly`) gets a capture `_id` from the time, the device id and random bytes instead, so its failed capture is only logged and the message is still acknowledged.

Everything that queues messages (the HTTP routes, the daemons and the CLI) still publishes to RabbitMQ, so capture-only mode still needs a broker.
