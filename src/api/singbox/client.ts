import type { ProbeResult } from '@/helper/connectivity'
import { getUrlFromBackend } from '@/helper/utils'
import type { Backend } from '@/types'
import type {
  DescMessage,
  DescMethodServerStreaming,
  MessageInitShape,
  MessageShape,
} from '@bufbuild/protobuf'
import { Code, ConnectError, createClient } from '@connectrpc/connect'
import { createGrpcWebTransport } from '@connectrpc/connect-web'
import { StartedService } from './daemon/started_service_pb'
import { GrpcWebSocketStream } from './websocket'

export const createSingboxClient = (backend: Backend) => {
  const baseUrl = getUrlFromBackend(backend).replace(/\/+$/, '')
  const secret = backend.password
  const transport = createGrpcWebTransport({
    baseUrl,
    defaultTimeoutMs: 10000,
    interceptors: [
      (next) => (request) => {
        if (secret) request.header.set('Authorization', `Bearer ${secret}`)
        return next(request)
      },
    ],
  })

  // Long-lived HTTP/1.1 requests would exhaust the browser's per-origin
  // connection pool. sing-box accepts gRPC-Web over WebSocket on the same URL.
  const subscribe = <I extends DescMessage, O extends DescMessage>(
    method: DescMethodServerStreaming<I, O>,
    input: MessageInitShape<I>,
    receive: (value: MessageShape<O>) => void,
  ) => {
    let stream: GrpcWebSocketStream<I, O> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = 1000
    const connect = () => {
      stream = new GrpcWebSocketStream<I, O>({
        baseUrl,
        secret,
        service: method.parent.typeName,
        method: method.name,
        requestSchema: method.input,
        responseSchema: method.output,
        onMessage(value) {
          delay = 1000
          receive(value)
        },
        onEnd() {
          retry = setTimeout(connect, delay)
          delay = Math.min(delay * 2, 15000)
        },
      })
      stream.send(input)
      stream.finishSend()
    }
    connect()
    return {
      close() {
        clearTimeout(retry)
        stream?.close()
      },
    }
  }

  return { rpc: createClient(StartedService, transport), subscribe }
}

export type SingboxClient = ReturnType<typeof createSingboxClient>

export const probeSingbox = async (
  backend: Backend,
  timeout: number,
  signal?: AbortSignal,
): Promise<ProbeResult> => {
  const start = Date.now()
  const latency = () => Date.now() - start
  try {
    const { version } = await createSingboxClient(backend).rpc.getVersion(
      {},
      { signal, timeoutMs: timeout },
    )
    if (!version)
      return { ok: false, latency: latency(), kind: 'http', message: 'Missing sing-box version' }
    return { ok: true, latency: latency() }
  } catch (error) {
    const { code, message } = ConnectError.from(error)
    const kind =
      code === Code.Unauthenticated || code === Code.PermissionDenied
        ? 'unauthorized'
        : code === Code.DeadlineExceeded || code === Code.Canceled
          ? 'timeout'
          : code === Code.Unimplemented || code === Code.Internal
            ? 'http'
            : 'network'
    return { ok: false, latency: latency(), kind, message }
  }
}
