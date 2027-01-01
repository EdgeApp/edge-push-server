import { utils } from 'ethers'
import http from 'http'
import { AddressInfo } from 'net'

import * as runDaemonModule from '../../src/daemons/runDaemon'
import { makeEvmPlugin } from '../../src/miniPlugins/evm'
import { logger } from '../../src/util/logger'
import { makePushSender } from '../../src/util/pushSender'
import { FakeServices } from './fakeServices'

type DaemonLoop = Parameters<typeof runDaemonModule.runDaemon>[0]

export type DaemonName =
  | 'balanceDaemon'
  | 'confirmationDaemon'
  | 'priceLevelDaemon'

/** A daemon only hands over its loop once, when it is first imported. */
const loops = new Map<DaemonName, DaemonLoop>()

/**
 * The daemons start themselves as soon as they are imported,
 * so take the loop from the runner instead of running it.
 */
function getLoop(name: DaemonName): DaemonLoop {
  const mutableModule = runDaemonModule as {
    runDaemon: (loop: DaemonLoop) => void
  }
  const realRunDaemon = mutableModule.runDaemon
  mutableModule.runDaemon = loop => {
    loops.set(name, loop)
  }
  try {
    require(`../../src/daemons/${name}`)
  } finally {
    mutableModule.runDaemon = realRunDaemon
  }
  const loop = loops.get(name)
  if (loop == null) throw new Error(`${name} was imported somewhere else`)
  return loop
}

export interface World {
  chain: FakeChain
  /** The rates server has none for a missing pair, and fails for an error. */
  prices: { [currencyPair: string]: number | Error }
}

/**
 * Runs one iteration of a daemon, or of several at the same time,
 * and returns what they warned about.
 */
export async function runPass(
  names: DaemonName | DaemonName[],
  services: FakeServices,
  world: World,
  iteration: number = 1
): Promise<unknown[]> {
  const { connections } = services
  const warnings: unknown[] = []
  const realWarn = logger.warn
  logger.warn = (warning: unknown) => {
    warnings.push(warning)
  }
  try {
    const loops = [names].flat().map(getLoop)
    const tools = {
      connections,
      heartbeat() {},
      iteration,
      plugins: { polygon: makeEvmPlugin(world.chain.url) },
      rates: {
        async getRate(pair: string) {
          const price = world.prices[pair] ?? null
          if (price instanceof Error) throw price
          return price
        },
        trimCache() {}
      },
      sender: makePushSender(connections)
    }
    await Promise.all(loops.map(async loop => await loop(tools)))
  } finally {
    logger.warn = realWarn
  }
  return warnings
}

/** The JSON-RPC server of an EVM chain. Amounts are in Wei. */
export interface FakeChain {
  url: string
  height: number
  balances: { [address: string]: string }
  tokenBalances: { [tokenId: string]: { [address: string]: string } }
  /** The block each transaction is in, or null while it is pending. */
  transactions: { [txid: string]: number | null }
  /** Transactions to refuse, and the ones that were accepted. */
  refused: string[]
  broadcast: string[]
  /** Addresses and txids that the chain fails to look up. */
  broken: string[]
  /** Every address or txid that was asked about. */
  lookups: string[]
  close: () => Promise<void>
}

const balanceOf = new utils.Interface([
  'function balanceOf(address) view returns (uint256)'
])

export async function makeFakeChain(): Promise<FakeChain> {
  const hex = (value: string | number): string =>
    utils.hexValue(utils.parseUnits(value.toString(), 0))
  const checkBroken = (key: string): void => {
    if (chain.broken.includes(key)) throw new Error('The chain is down')
  }
  const find = <T>(table: { [key: string]: T }, key: string): T => {
    chain.lookups.push(key)
    checkBroken(key)
    const out = table[key]
    if (out === undefined) throw new Error(`The chain has no ${key}`)
    return out
  }

  const methods: { [method: string]: (...params: any[]) => unknown } = {
    eth_chainId: () => '0x89',
    eth_blockNumber: () => hex(chain.height),
    eth_getBalance: address =>
      hex(find(chain.balances, utils.getAddress(address))),
    eth_call({ data, to }) {
      const [address] = balanceOf.decodeFunctionData('balanceOf', data)
      const balances = chain.tokenBalances[utils.getAddress(to)]
      return balanceOf.encodeFunctionResult('balanceOf', [
        find(balances, address)
      ])
    },
    eth_getTransactionByHash(txid) {
      chain.lookups.push(txid)
      checkBroken(txid)
      const height = chain.transactions[txid]
      if (height === undefined) return null
      return { blockNumber: height == null ? null : hex(height) }
    },
    eth_getBlockByNumber: () => ({
      difficulty: '0x0',
      extraData: '0x',
      gasLimit: '0x0',
      gasUsed: '0x0',
      hash: utils.id('block'),
      miner: utils.getAddress('0x' + '00'.repeat(20)),
      nonce: '0x0000000000000000',
      number: hex(chain.height),
      parentHash: utils.id('parent'),
      timestamp: '0x0',
      transactions: []
    }),
    eth_sendRawTransaction(rawTx) {
      if (chain.refused.includes(rawTx)) throw new Error('nonce too low')
      chain.broadcast.push(rawTx)
      return utils.keccak256(rawTx)
    }
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const { id, method, params } = JSON.parse(
        Buffer.concat(chunks).toString()
      )
      const reply: object = (() => {
        try {
          return { result: methods[method](...params) }
        } catch (error) {
          return { error: { code: -32000, message: String(error) } }
        }
      })()
      res.setHeader('connection', 'close')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const chain: FakeChain = {
    url: `http://127.0.0.1:${port}`,
    height: 1000,
    balances: {},
    tokenBalances: {},
    transactions: {},
    refused: [],
    broadcast: [],
    broken: [],
    lookups: [],
    async close() {
      await new Promise(resolve => server.close(resolve))
    }
  }
  return chain
}
