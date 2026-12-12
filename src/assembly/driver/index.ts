import { activeBackend } from '@/store/setup'
import type { Backend } from '@/types'
import { clashDriver } from './clash'
import { daeDriver } from './dae'
import { createSingboxDriver } from './singbox'
import type { Driver } from './types'

// Editing an endpoint replaces its Backend object. Keep credentials and
// stream snapshots scoped to that endpoint, including during setup probes.
const nativeDrivers = new WeakMap<Backend, Driver>()

export function driverFor(backend?: Backend | null): Driver {
  if (backend?.type === 'dae') return daeDriver
  if (backend?.type === 'singbox') {
    let native = nativeDrivers.get(backend)
    if (!native) {
      native = createSingboxDriver(backend)
      nativeDrivers.set(backend, native)
    }
    return native
  }
  return clashDriver
}

export const driver = () => driverFor(activeBackend.value)

export * from './types'
