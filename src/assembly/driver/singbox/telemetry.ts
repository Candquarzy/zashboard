import type { SingboxClient } from '@/api/singbox/client'
import { StartedService, type Status } from '@/api/singbox/daemon/started_service_pb'
import { LOG_LEVEL } from '@/constant'
import { shallowRef } from 'vue'
import type { LogsDriver, MetricsDriver, Stream, Subscription } from '../types'

// SubscribeStatus and SubscribeConnections both expect nanoseconds.
export const interval = 1_000_000_000n

export function createMetrics(client: SingboxClient): MetricsDriver {
  const listeners = new Set<(value: Status) => void>()
  let subscription: Subscription | undefined
  function sample<T>(map: (value: Status) => T): Stream<T> {
    const data = shallowRef<T>()
    const listener = (value: Status) => {
      data.value = map(value)
    }
    listeners.add(listener)
    subscription ??= client.subscribe(
      StartedService.method.subscribeStatus,
      { interval },
      (status) => {
        listeners.forEach((fn) => fn(status))
      },
    )
    return {
      data,
      close() {
        listeners.delete(listener)
        if (!listeners.size) {
          subscription?.close()
          subscription = undefined
        }
      },
    }
  }

  return {
    memory: () => sample((s) => ({ inuse: Number(s.memory) })),
    traffic: () =>
      sample((s) => ({
        up: Number(s.uplink),
        down: Number(s.downlink),
        upTotal: Number(s.uplinkTotal),
        downTotal: Number(s.downlinkTotal),
      })),
    fetchRuntimeStats: () => Promise.reject(new Error('sing-box: no per-outbound statistics')),
  }
}

// Wire levels are ordered from most to least severe (0..6).
const levels = [
  LOG_LEVEL.Panic,
  LOG_LEVEL.Fatal,
  LOG_LEVEL.Error,
  LOG_LEVEL.Warning,
  LOG_LEVEL.Info,
  LOG_LEVEL.Debug,
  LOG_LEVEL.Trace,
]

export const createLogs = (client: SingboxClient): LogsDriver => ({
  subscribe(level, onBatch) {
    if (level === LOG_LEVEL.Silent) return { close() {} }
    const threshold = levels.indexOf(level as LOG_LEVEL)
    return client.subscribe(StartedService.method.subscribeLog, {}, ({ messages, reset }) => {
      const batch = messages
        .filter((m) => m.level <= threshold)
        .map((m) => ({
          type: levels[m.level],
           
          payload: m.message.replace(/\u001b\[[\d;]*m/g, ''),
        }))
      onBatch(batch, reset)
    })
  },
  async clear() {
    await client.rpc.clearLogs({})
  },
})
