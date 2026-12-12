import type { SingboxClient } from '@/api/singbox/client'
import {
  ConnectionEventType,
  StartedService,
  type Connection as WireConnection,
} from '@/api/singbox/daemon/started_service_pb'
import type { Connection, SingboxConnection } from '@/types'
import { shallowRef } from 'vue'
import type { ConnectionAccessor, ConnectionsDriver, ConnectionsPayload } from '../types'
import { interval } from './telemetry'

function snapshot(c: WireConnection): SingboxConnection {
  return {
    ...c,
    createdAt: Number(c.createdAt),
    closedAt: Number(c.closedAt),
    uplink: Number(c.uplink),
    downlink: Number(c.downlink),
    uplinkTotal: Number(c.uplinkTotal),
    downlinkTotal: Number(c.downlinkTotal),
  }
}

function subscribe(client: SingboxClient) {
  const data = shallowRef<ConnectionsPayload>()
  const active = new Map<string, SingboxConnection>()
  const stream = client.subscribe(
    StartedService.method.subscribeConnections,
    { interval },
    (msg) => {
      if (msg.reset) active.clear()
      const closed: SingboxConnection[] = []
      for (const event of msg.events) {
        const id = event.id || event.connection?.id
        if (!id) continue
        const current = event.connection ? snapshot(event.connection) : active.get(id)
        if (!current) continue
        // Keep the previous snapshot intact for the shared speed calculation.
        const next = event.connection
          ? current
          : {
              ...current,
              uplinkTotal: current.uplinkTotal + Number(event.uplinkDelta),
              downlinkTotal: current.downlinkTotal + Number(event.downlinkDelta),
            }
        if (
          event.type === ConnectionEventType.CONNECTION_EVENT_CLOSED ||
          next.closedAt ||
          event.closedAt
        ) {
          active.delete(id)
          closed.push({ ...next, closedAt: Number(event.closedAt) || next.closedAt })
        } else {
          active.set(id, next)
        }
      }
      data.value = { connections: Array.from(active.values()), closed }
    },
  )
  return { data, close: stream.close }
}
// 拆分 "ip:port" / "[ipv6]:port"
const splitHostPort = (value: string): [string, string] => {
  if (!value) return ['', '']
  const idx = value.lastIndexOf(':')
  if (idx === -1) return [value, '']

  let host = value.slice(0, idx)
  const port = value.slice(idx + 1)

  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }

  return [host, port]
}

const asSingbox = (connection: Connection) => connection as SingboxConnection

const getNetwork = (c: SingboxConnection) => {
  const [, destinationPort] = splitHostPort(c.destination)

  if ((destinationPort === '443' || c.domain) && c.network === 'udp') {
    return 'quic'
  }

  return c.network
}

const getHostname = (c: SingboxConnection) => c.domain || splitHostPort(c.destination)[0]

const accessor: ConnectionAccessor = {
  chains: (connection) => {
    const c = asSingbox(connection)

    return c.chainList.length ? c.chainList : [c.outbound].filter(Boolean)
  },
  download: (connection) => Number(asSingbox(connection).downlinkTotal),
  upload: (connection) => Number(asSingbox(connection).uplinkTotal),
  start: (connection) => Number(asSingbox(connection).createdAt),
  rule: (connection) => asSingbox(connection).rule,
  rulePayload: () => '',
  sourceIP: (connection) => splitHostPort(asSingbox(connection).source)[0],
  sourcePort: (connection) => splitHostPort(asSingbox(connection).source)[1],
  network: (connection) => getNetwork(asSingbox(connection)),
  networkType: (connection) => {
    const c = asSingbox(connection)

    return `${c.inboundType} | ${getNetwork(c)}`
  },
  hostname: (connection) => getHostname(asSingbox(connection)),
  host: (connection) => {
    const c = asSingbox(connection)
    const [, destinationPort] = splitHostPort(c.destination)
    const host = getHostname(c)

    if (host.includes(':')) {
      return `[${host}]:${destinationPort}`
    }
    return `${host}:${destinationPort}`
  },
  process: (connection) => {
    const processInfo = asSingbox(connection).processInfo
    const processPath = processInfo?.processPath ?? ''

    return processInfo?.packageNames[0] || processPath.replace(/^.*[/\\](.*)$/, '$1') || '-'
  },
  destination: (connection) => {
    const c = asSingbox(connection)

    return splitHostPort(c.destination)[0] || c.domain
  },
  inboundUser: (connection) => {
    const c = asSingbox(connection)

    return c.user || c.inbound || '-'
  },
  sniffHost: (connection) => asSingbox(connection).domain,
  remoteAddress: (connection) => asSingbox(connection).destination,
  smartBlock: () => undefined,
  isDirect: (connection) => asSingbox(connection).outboundType === 'direct',
}

export const createConnections = (client: SingboxClient): ConnectionsDriver => ({
  accessor,
  subscribe: () => subscribe(client),
  async disconnect(id) {
    await client.rpc.closeConnection({ id })
  },
  async disconnectAll(filter) {
    if (filter) throw new Error('sing-box: filtered close unavailable')
    await client.rpc.closeAllConnections({})
  },
  block: () => Promise.reject(new Error('sing-box: connection blocking unavailable')),
})
