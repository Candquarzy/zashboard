import type { SingboxClient } from '@/api/singbox/client'
import { StartedService, type Group, type GroupItem } from '@/api/singbox/daemon/started_service_pb'
import { i18n } from '@/i18n'
import type { Proxy } from '@/types'
import type { ProxiesDriver, ProxiesPayload } from '../types'

function toProxy(item: GroupItem): Proxy {
  const history =
    item.urlTestDelay > 0
      ? [
          {
            time: new Date(Number(item.urlTestTime) * 1000).toISOString(),
            delay: item.urlTestDelay,
          },
        ]
      : []
  return { name: item.tag, type: item.type, now: '', history, extra: {}, icon: '' }
}

export const createProxies = (client: SingboxClient): ProxiesDriver => {
  let groups: Group[] = []
  let outbounds: GroupItem[] = []
  let items = new Map<string, GroupItem>()
  const pending = new Set<(cancelled?: boolean) => void>()

  function snapshot(): ProxiesPayload {
    const proxies: Record<string, Proxy> = Object.create(null)
    for (const item of items.values()) proxies[item.tag] = toProxy(item)
    for (const group of groups) {
      proxies[group.tag] = {
        name: group.tag,
        type: group.type,
        now: group.selected,
        selectable: group.selectable,
        all: group.items.map((i) => i.tag),
        history: [],
        extra: {},
        icon: '',
      }
    }
    // A config may contain only individual outbounds. Keep those nodes
    // visible without inventing a selector or submitting its name to the API.
    const groupNames = groups.map((g) => g.tag)
    const grouped = new Set([...groupNames, ...groups.flatMap((g) => g.items.map((i) => i.tag))])
    const standalone = outbounds.map((o) => o.tag).filter((tag) => !grouped.has(tag))
    if (standalone.length) {
      let name = i18n.global.t('honkStatsOutbounds')
      while (proxies[name]) name += ' ·'
      proxies[name] = {
        name,
        type: 'sing-box',
        all: standalone,
        now: '',
        selectable: false,
        displayOnly: true,
        history: [],
        extra: {},
        icon: '',
      }
      groupNames.push(name)
    }
    return { proxies, providers: [], groupNames }
  }

  // URLTest only starts a job. Correlate subsequent pushes with the tested
  // tags, so a selection change or a different group's result can't finish it.
  async function test(outboundTag: string, targets: string[], timeout: number) {
    const before = new Map(targets.map((tag) => [tag, items.get(tag)]))
    let check: (cancelled?: boolean) => void
    let timer: ReturnType<typeof setTimeout>
    const result = new Promise<Record<string, number>>((resolve, reject) => {
      const delays: Record<string, number> = Object.create(null)
      check = (cancelled) => {
        if (cancelled) return reject(new Error('sing-box session closed'))
        for (const [tag, old] of before) {
          const item = items.get(tag)
          if (
            item &&
            (item.urlTestTime !== old?.urlTestTime || item.urlTestDelay !== old?.urlTestDelay)
          ) {
            delays[tag] = item.urlTestDelay
            before.delete(tag)
          }
        }
        if (!before.size) resolve(delays)
      }
      pending.add(check)
      timer = setTimeout(
        () => {
          if (Object.keys(delays).length) resolve(delays)
          else reject(new Error('sing-box URL test timed out'))
        },
        Math.max(5000, timeout) + 1000,
      )
    })
    try {
      const [, delays] = await Promise.all([client.rpc.uRLTest({ outboundTag }), result])
      return delays
    } finally {
      clearTimeout(timer!)
      pending.delete(check!)
    }
  }

  return {
    preferGroupTest: true,
    subscribe(publish) {
      const update = () => {
        items = new Map(outbounds.map((item) => [item.tag, item]))
        for (const group of groups) {
          for (const item of group.items) {
            const existing = items.get(item.tag)
            if (!existing || item.urlTestTime > existing.urlTestTime) items.set(item.tag, item)
          }
        }
        publish(snapshot())
        pending.forEach((check) => check())
      }
      const groupStream = client.subscribe(StartedService.method.subscribeGroups, {}, (message) => {
        groups = message.group
        update()
      })
      const outboundStream = client.subscribe(
        StartedService.method.subscribeOutbounds,
        {},
        (message) => {
          outbounds = message.outbounds
          update()
        },
      )
      return {
        close() {
          groupStream.close()
          outboundStream.close()
          pending.forEach((check) => check(true))
          groups = []
          outbounds = []
          items.clear()
        },
      }
    },
    fetch: async () => snapshot(),
    async select(groupTag, outboundTag) {
      await client.rpc.selectOutbound({ groupTag, outboundTag })
      const group = groups.find((g) => g.tag === groupTag)
      if (group) group.selected = outboundTag
    },
    async testNode(name, _url, timeout) {
      const delay = (await test(name, [name], timeout))[name]
      if (!delay) throw new Error('sing-box URL test failed')
      return delay
    },
    testGroup(group, _url, timeout) {
      const targets = groups.find((g) => g.tag === group)?.items.map((i) => i.tag) ?? []
      return test(group, targets, timeout)
    },
    clearFixed: unsupported,
    testProviderNode: unsupported,
    updateProvider: unsupported,
    healthCheckProvider: unsupported,
    fetchSmartWeights: async () => ({}),
    flushSmartWeights: unsupported,
  }
}

const unsupported = () => Promise.reject(new Error('sing-box: unsupported proxy operation'))
