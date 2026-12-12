# 在 sing-box 1.14+ 中使用 zashboard

本分支通过 [sing-box API 服务](https://sing-box.sagernet.org/zh/configuration/service/api/) 访问 `daemon.StartedService`，只需原生 API 监听端口。Clash 和 dae 仍可作为其他独立后端使用。

## 在同一端口托管面板

1. 使用项目指定的 pnpm 版本运行 `pnpm install --frozen-lockfile` 和 `pnpm build`，或解压本分支的面板构建包。
2. 把包含 `index.html` 和 `assets/` 的目录放到 sing-box 能读取的位置。下面以 sing-box 工作目录中的 `zashboard/` 为例。
3. 把下面的服务对象加入现有配置的 `services` 数组，替换密钥。已有原生 API 服务时，直接修改该服务的 `dashboard` 字段。端口被占用时请选择空闲端口。

```json
{
  "services": [
    {
      "type": "api",
      "listen": "127.0.0.1",
      "listen_port": 9090,
      "secret": "replace-with-your-secret",
      "dashboard": {
        "enabled": true,
        "path": "./zashboard"
      }
    }
  ]
}
```

4. 重启 sing-box，访问 [本地面板](http://127.0.0.1:9090/dashboard/)。首次打开时会优先使用同源原生服务，在密码框输入 API 密钥即可。若已经保存其他后端，请从后端管理中新建或切换到 **sing-box**。

## 单独部署面板

打开面板，选择 **sing-box**，填写 API 所用的协议、主机、端口和密钥。也可用 `?type=singbox&hostname=127.0.0.1&port=9090&protocol=http` 预填本地地址。密钥可在表单输入。主机指浏览器能够访问的地址，远程访问时需相应配置监听地址、TLS 和允许的来源。

若反向代理的 API 前缀为 `/box`，在二级路径中填写 `/box`。不要把静态页面路径 `/dashboard/` 填入 API 地址。代理需要转发 `/daemon.StartedService/*` 下的 gRPC-Web POST 和 WebSocket 升级请求，并保留 `grpc-websockets` 子协议。若能登录却看不到实时数据，请先检查这两类请求是否均已转发。

## 功能边界

- 概览显示实时流量、累计流量、内存和连接数。连接页支持查看和断开连接。日志按级别过滤，清空按钮会调用原生 `ClearLogs`。
- 选择器可以切换节点。`urltest` 组由内核自动选择，未分组的出站单独列出。
- 测速通过 `URLTest` 触发，结果由内核异步推送。原生请求只接受出站标签，测试地址由内核决定。
- 路由模式来自原生 `GetClashModeStatus` 和 `SetClashMode`。仅在内核提供多个模式时显示切换控件。测试中 1.14.0 在仅启用原生 API 时返回模式不可用，1.14.9 与 1.15.0-beta.1 可以切换。
- 完整路由规则、配置编辑、内核升级、DNS 缓存管理等功能没有对应的原生接口。面板不会改用 Clash API 请求这些功能。

## 本地验证

```sh
pnpm type-check
pnpm build
SING_BOX_BIN=/path/to/sing-box CHROME_BIN=/path/to/chrome pnpm test:singbox
pnpm test:setup
pnpm test:verify
```

原生测试会启动临时的 sing-box 和独立的浏览器配置，使用本机回环地址测试登录、节点选择、测速、关闭连接、日志重连、模式可用性和跨域连接。已验证 1.14.0、1.14.9 和 1.15.0-beta.1。其他版本可用同一命令复测。

已提交所需的 [协议子集](../vendor/sing-box/daemon/started_service.proto) 和生成的 TypeScript 文件，普通构建无需安装 protoc。升级协议时，对照 [上游接口](https://github.com/SagerNet/sing-box/blob/v1.14.9/daemon/started_service.proto) 保留字段编号，安装 protoc 后运行 `pnpm generate:singbox`。
