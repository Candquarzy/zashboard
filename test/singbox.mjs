// Build first. SING_BOX_BIN=/path/to/sing-box pnpm test:singbox
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectBrowser, waitFor } from './lib/cdp.mjs'
import { launchChrome } from './lib/chrome.mjs'
import { DIST_DIR } from './lib/harness.mjs'
import { findFreePort } from './lib/ports.mjs'
import { serveDirectory } from './lib/static-server.mjs'

const binary = process.env.SING_BOX_BIN || 'sing-box'
const version = execFileSync(binary, ['version'], { encoding: 'utf8' }).split('\n')[0]
const host = '127.0.0.1'
const dir = await mkdtemp(join(tmpdir(), 'zashboard-singbox-'))
let hits = 0
let responseTime = 35
const target = createServer((req, res) => {
  hits++
  setTimeout(() => res.writeHead(204).end(), responseTime)
})
await new Promise((done) => target.listen(0, host, done))
const destination = host + ':' + target.address().port
// findFreePort releases its socket, so the OS can immediately reuse that port.
const api = await findFreePort()
let inbound = await findFreePort()
while (inbound === api) inbound = await findFreePort()
const origin = 'http://' + host + ':' + api

// No Clash listener. Both the URL test and the long-lived connection stay local.
const config = {
  services: [
    {
      type: 'api',
      listen: host,
      listen_port: api,
      secret: 'local-test',
      dashboard: { enabled: true, path: DIST_DIR },
    },
  ],
  route: { rules: [{ clash_mode: 'Direct', outbound: 'Node-B' }] },
  inbounds: [{ type: 'mixed', tag: 'local-in', listen: host, listen_port: inbound }],
  outbounds: [
    { type: 'selector', tag: 'Native-Group', outbounds: ['Node-A', 'Node-B'] },
    { type: 'direct', tag: 'Node-A' },
    { type: 'direct', tag: 'Node-B' },
    { type: 'direct', tag: 'Standalone' },
    {
      type: 'urltest',
      tag: 'Local-Test',
      outbounds: ['Node-A', 'Node-B'],
      url: 'http://' + destination + '/test',
    },
  ],
}
const file = join(dir, 'config.json')
await writeFile(file, JSON.stringify(config))
const core = spawn(binary, ['run', '-c', file], { stdio: ['ignore', 'ignore', 'inherit'] })
let chrome, browser, socket
try {
  assert.notEqual(
    await waitFor(
      async () => {
        try {
          return (await fetch(origin + '/dashboard/')).ok
        } catch {
          return false
        }
      },
      { timeout: 5000 },
    ),
    null,
    'sing-box did not start',
  )
  const port = await findFreePort()
  chrome = await launchChrome({ port })
  browser = await connectBrowser(port)
  const page = await browser.newPage()
  const evaluate = page.evaluate
  const expect = async (message, condition) => {
    const elapsed = await waitFor(() => evaluate(condition), { timeout: 9000 })
    if (elapsed === null)
      console.error(
        await evaluate('document.body.innerText.slice(0,600)'),
        await evaluate('window.calls'),
      )
    assert.notEqual(elapsed, null, message)
    console.log('✓', message)
  }
  await page.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `
    window.calls = []
    window.streams = []
    const original = window.fetch
    window.fetch = (...args) => {
      const url = new URL(args[0].url || args[0], location.href)
      calls.push(url.pathname)
      const response = original(...args)
      if (url.pathname.endsWith('/GetClashModeStatus')) {
        response.then(r=>window.modeStatus = r.headers.get('grpc-status') ?? '0')
      }
      return response
    }
    window.WebSocket = class extends WebSocket {
      constructor(...args) {super(...args); streams.push(this); calls.push(new URL(args[0]).pathname)}
    }
  `,
  })
  await page.goto(origin + '/dashboard/')
  await expect(
    'API requires a secret',
    "location.hash.includes('setup') && !!document.querySelector('input[type=password]') && calls.includes('/daemon.StartedService/GetVersion')",
  )
  assert.equal(await evaluate("localStorage.getItem('setup/active-uuid')"), null)
  await evaluate(`(() => {
    const input = document.querySelector('input[type=password]')
    input.value='local-test'
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })()`)
  await expect(
    'credentials accepted',
    "!!document.querySelector('button.btn-primary:not(:disabled)')",
  )
  await evaluate("document.querySelector('button.btn-primary:not(:disabled)').click()")
  const header = "document.querySelector('[data-group-name=Native-Group] .collapse-motion-header')"
  await expect(
    'native selector and memory visible',
    header + "?.innerText.includes('Node-A') && document.body.innerText.includes('MiB')",
  )
  assert.equal(
    await evaluate("JSON.parse(localStorage.getItem('setup/api-list'))[0].type"),
    'singbox',
  )
  await evaluate(header + '.click()')
  const second =
    "[...document.querySelectorAll('[data-group-name=Native-Group] .proxies-scrollable-parent .cursor-pointer')].find(i=>i.innerText.includes('Node-B'))"
  await expect('selector expanded', '!!' + second)
  await evaluate(second + '.click()')
  await expect(
    'selected Node-B',
    header +
      "?.innerText.includes('Node-B') && calls.includes('/daemon.StartedService/SelectOutbound')",
  )
  const standalone = "document.querySelector('[data-group-name=Outbounds] .collapse-motion-header')"
  await expect('ungrouped outbounds accessible', '!!' + standalone)
  await evaluate(standalone + '.click()')
  await expect('ungrouped node visible', "document.body.innerText.includes('Standalone')")
  await evaluate(standalone + '.click()')
  responseTime = 200
  const initial = hits
  await evaluate("document.querySelector('[data-group-name=Local-Test] .latency-tag').click()")
  await expect(
    'native URL test result',
    "calls.includes('/daemon.StartedService/URLTest') && Number(document.querySelector('[data-group-name=Local-Test] .latency-tag')?.innerText)>=180",
  )
  assert.ok(hits > initial)
  socket = connect(inbound, host, () =>
    socket.write('CONNECT ' + destination + ' HTTP/1.1\r\nHost: ' + destination + '\r\n\r\n'),
  )
  socket.resume()
  await evaluate("location.hash='#/connections'")
  await expect(
    'live connection through Node-B',
    "document.body.innerText.includes('" +
      destination +
      "') && document.body.innerText.includes('Node-B')",
  )
  await evaluate("document.querySelector('button.btn-xs.btn-circle:not(.btn-ghost)').click()")
  await expect(
    'connection removed',
    "calls.includes('/daemon.StartedService/CloseConnection') && !document.body.innerText.includes('" +
      destination +
      "')",
  )
  assert.ok(socket.destroyed)
  await evaluate("location.hash='#/logs'")
  await expect('native log stream', "document.body.innerText.includes('inbound/mixed[local-in]')")
  await evaluate("streams.find(s=>s.url.endsWith('/SubscribeLog')).close()")
  await expect(
    'log subscription reconnects',
    "streams.some(s=>s.url.endsWith('/SubscribeLog') && s.readyState === 1)",
  )
  const paths = await evaluate('calls')
  for (const method of [
    'SubscribeGroups',
    'SubscribeOutbounds',
    'SubscribeConnections',
    'SubscribeStatus',
    'SubscribeLog',
  ]) {
    assert.ok(paths.includes('/daemon.StartedService/' + method), method)
  }
  assert.deepEqual(
    paths.filter((path) =>
      /^\/(version|configs|proxies|providers|connections|logs|traffic|memory|rules)(\/|$)/.test(
        path,
      ),
    ),
    [],
  )
  await evaluate("location.hash='#/rules'")
  await expect('rules gated', "location.hash.includes('proxies')")
  await evaluate('window.beforeReload = true')
  await page.reload()
  await expect(
    'fresh page',
    "!window.beforeReload && location.hash.includes('proxies') && window.modeStatus !== undefined",
  )
  await expect('saved native backend restored', header + "?.innerText.includes('Node-B')")
  // Some early 1.14 builds return gRPC NotFound with only the native service enabled.
  const hasModes = await evaluate("modeStatus !== '5'")
  const mode =
    "[...document.querySelectorAll('[role=combobox]')].find(i=>i.innerText.trim()==='Rule')"
  if (hasModes) {
    await expect('route mode ready', '!!' + mode)
    await evaluate(mode + '.click()')
    const direct =
      "[...document.querySelectorAll('[role=option]')].find(i=>i.innerText.trim()==='Direct')"
    await expect('route modes available', '!!' + direct)
    await evaluate(direct + '.click()')
    await expect(
      'native mode changed',
      "calls.includes('/daemon.StartedService/SetClashMode') && document.body.innerText.includes('Direct')",
    )
  } else {
    assert.equal(await evaluate('!!' + mode), false)
    console.log('✓ unavailable mode control hidden')
  }
  const assets = await serveDirectory(DIST_DIR)
  try {
    await page.goto(
      assets.url + '/?type=singbox&hostname=' + host + '&port=' + api + '&secret=local-test',
    )
    await expect(
      'cross-origin native backend',
      'location.origin === ' +
        JSON.stringify(assets.url) +
        ' && ' +
        header +
        "?.innerText.includes('Node-B')",
    )
    if (hasModes)
      await expect('mode persisted on the server', "document.body.innerText.includes('Direct')")
    assert.equal(await evaluate("calls.includes('/version')"), false)
  } finally {
    await assets.close()
  }
  console.log(version, 'passed')
} finally {
  socket?.destroy()
  browser?.close()
  await chrome?.close()
  core.kill()
  target.closeAllConnections()
  target.close()
  await rm(dir, { recursive: true, force: true })
}
