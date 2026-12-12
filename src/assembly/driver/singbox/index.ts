import { createSingboxClient, probeSingbox } from '@/api/singbox/client'
import { defaultConfig } from '@/assembly/config'
import type { Backend } from '@/types'
import { Code, ConnectError } from '@connectrpc/connect'
import type { Driver } from '../types'
import { createConnections } from './connections'
import { createProxies } from './proxies'
import { createLogs, createMetrics } from './telemetry'

const unsupported = () => Promise.reject(new Error('Operation unavailable in sing-box API'))

export function createSingboxDriver(backend: Backend): Driver {
  const client = createSingboxClient(backend)
  const { rpc } = client
  return {
    type: 'singbox',
    system: {
      probe: probeSingbox,
      fetchVersion: async () => (await rpc.getVersion({})).version,
      upgradeCore: unsupported,
      restartCore: unsupported,
      upgradeUI: unsupported,
      getStorage: unsupported,
      setStorage: unsupported,
      deleteStorage: unsupported,
    },
    proxies: createProxies(client),
    connections: createConnections(client),
    metrics: createMetrics(client),
    logs: createLogs(client),
    rules: {
      fetch: async () => ({ rules: [], providers: [] }),
      updateProvider: unsupported,
      toggleDisabled: unsupported,
    },
    config: {
      async fetch() {
        // This optional mode RPC is part of daemon.StartedService.
        try {
          const { modeList, currentMode } = await rpc.getClashModeStatus({})
          if (modeList.length < 2) return { ...defaultConfig, mode: currentMode }
          return { ...defaultConfig, mode: currentMode, 'mode-list': modeList, modes: modeList }
        } catch (error) {
          if (ConnectError.from(error).code !== Code.NotFound) throw error
          return { ...defaultConfig }
        }
      },
      async patch({ mode }) {
        if (typeof mode !== 'string') return unsupported()
        await rpc.setClashMode({ mode })
      },
      reload: unsupported,
      load: unsupported,
      updateGeoData: unsupported,
      flushFakeIP: unsupported,
      flushDNSCache: unsupported,
      queryDNS: unsupported,
    },
  }
}
