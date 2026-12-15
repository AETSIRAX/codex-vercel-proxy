# Codex Vercel Proxy

Codex Vercel Proxy 是一个部署在 Vercel Functions 上的 Codex 代理服务。它提供 OpenAI 兼容的 `/v1/models`、`/v1/responses`、`/v1/chat/completions` 接口，并使用 Postgres 管理多账号凭证、凭证轮换、失败冷却和定时刷新。

项目同时提供一个单文件 Web 控制面板，用于导入、查看、启用、禁用、刷新和删除凭证，并展示请求用量、模型排行、凭据维度、访问方维度和请求明细。

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FAETSIRAX%2Fcodex-vercel-proxy&project-name=codex-vercel-proxy&repository-name=codex-vercel-proxy&env=DATABASE_URL,PROXY_API_KEY,ADMIN_TOKEN,CRON_SECRET,CRED_ENCRYPTION_KEY&envDescription=请填写%20Postgres%20连接串、初始%20PROXY_API_KEY、初始%20ADMIN_TOKEN、CRON_SECRET%20和%20CRED_ENCRYPTION_KEY。MODELS、CODEX_CLI_VERSION%20等变量可在部署后按需配置。)

## 控制面板预览

![Codex Proxy 控制面板](docs/assets/dashboard.png)

凭据池页右上角「导入凭据」抽屉内置 Codex OAuth 登录：

![Codex Proxy OAuth 登录](docs/assets/dashboard-oauth.png)

## 功能特性

- OpenAI 兼容接口：`/v1/models`、`/v1/responses`、`/v1/chat/completions`
- Codex 后端接口：`/v1/alpha/search`、`/v1/responses/compact`、`/v1/images/generations`、`/v1/images/edits`、`/v1/memories/trace_summarize`
- Responses Lite 模型按 Codex 目录适配工具、指令、稳定 id 和思考等级。内置默认模型为 `gpt-6.3-astra`。
- 请求体压缩：兼容 Codex CLI 默认开启的 zstd 请求体压缩（同时支持 gzip、deflate、br），运行时不支持时返回 `415` 并提示关闭 `enable_request_compression`
- OAuth 登录：控制面板内置 Codex OAuth 登录（PKCE），浏览器登录 OpenAI 账号后粘贴回调地址即可自动获取并导入凭证，无需手动准备 token JSON
- 凭证池管理：支持多条 Codex 凭证导入、状态查看、启用、禁用、刷新和删除
- 仅凭据认证失败和明确的账号用量限制（`429` 且错误码或类型为 `usage_limit_reached`、`usage_not_included`）可触发轮换。认证失败先在同一账号恢复一次。请求参数错误、权限拒绝、预算限制、路由限速及上游过载直接返回，不计入凭据失败。携带 `x-codex-turn-state` 的请求不会在本次请求内换账号重放。
- Token 刷新：支持到期前懒刷新和 Vercel Cron 定时刷新
- 请求规范化：对齐 Codex 上游预期参数，并兼容常见 OpenAI 客户端调用方式
- 普通请求按缓存键或会话头复用缓存身份，原生 Codex 请求保留客户端缓存设置。
- 用量统计：记录请求耗时、模型、凭证、缓存读写 token、思考 token、Codex 预算单位和汇总数据
- 用量分析：控制面板支持按 24 小时、7 天、30 天查看 Token 分类堆叠与请求数走势、模型/凭据/访问 KEY 聚合排行，请求明细可按「仅错误」「慢请求」筛选
- 请求配置：控制面板可切换 Fast mode（普通客户端未指定 `service_tier` 时的兜底 `priority`；关闭时按模型默认，`gpt-6-sol`、`gpt-6-luna` 默认仍为 Fast），并按行新增、替换、删除代理 API KEY 和 ADMIN KEY
- 加密存储：凭证私密字段使用 `CRED_ENCRYPTION_KEY` 加密后写入 Postgres
- 控制面板：访问 `/` 或 `/dashboard`，首屏输入服务地址和当前 ADMIN KEY 后管理凭证；连接后可在右上角连接胶囊中重新连接或清除，支持浅色/深色主题与键盘快捷键（`1`–`4` 切换页面，`/` 聚焦凭据搜索）
- 健康检查：公开 `/healthz` 端点，检查关键环境变量、数据库连通性和已配置密钥
- 单文件前端：控制面板位于 `public/index.html`，无需额外前端构建链路

## 架构

```text
Client / SDK
  |
  |  /v1/models
  |  /v1/responses
  |  /v1/chat/completions
  |  /v1/alpha/search
  |  /v1/responses/compact
  |  /v1/images/*
  |  /v1/memories/trace_summarize
  v
Vercel Rewrite
  |
  v
api/index.ts
  |
  v
src/index.ts
  |
  +-- src/auth.ts                 鉴权
  +-- src/chat.ts                 Chat Completions 转 Responses
  +-- src/codex-affinity.ts       Codex 会话粘连凭据选择
  +-- src/codex-endpoint.ts       Codex 扩展端点路由与公共请求头
  +-- src/codex-oauth.ts          Codex OAuth 登录（PKCE、授权码交换）
  +-- src/codex-payload.ts        请求规范化与 Responses Lite 适配
  +-- src/codex-models.ts         Codex 模型目录快照（lite、思考等级、service tier）
  +-- src/codex-errors.ts         上游错误码到 HTTP 状态和元数据响应头的映射
  +-- src/chat-payload.ts         Chat 请求字段兼容转换
  +-- src/codex.ts                Responses 与 Chat 共用的 SSE 消费和统计
  +-- src/codex-transport.ts      上游 HTTP、超时和凭证选择
  +-- src/credential-manager.ts   Postgres 凭证状态管理
  +-- src/rate-limits.ts          Codex 配额快照解析
  +-- src/usage.ts                请求用量明细和小时聚合
  +-- src/settings.ts             控制面板配置
  +-- src/db.ts                   Postgres 共享连接
  +-- src/env.ts                  环境变量读取和默认值
  +-- src/crypto.ts               凭证加密和解密
  +-- src/jwt.ts                  id_token 身份解析
  |
  v
Codex upstream / Postgres
```

## 部署

在 Vercel 部署流程中，`DATABASE_URL` 可以手动填写，也可以通过 Vercel Marketplace Database Providers 创建。选择 Neon Serverless Postgres，创建数据库后，将连接串作为 `DATABASE_URL` 绑定到项目即可。

如果使用 Neon，建议填写 pooled connection string，通常 host 会包含 `-pooler`。服务在单个 Vercel Function 实例内最多保留 16 条数据库连接，用于减少凭据选择、用量统计和配额快照写入之间的排队。

部署时需要填写以下环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | 是 | Postgres 连接串，托管 Postgres 推荐启用 SSL |
| `PROXY_API_KEY` | 首次初始化 | `/v1/*` 代理接口访问密钥；多个 key 用英文逗号或换行分隔，后续可在控制面板更新 |
| `ADMIN_TOKEN` | 首次初始化 | `/admin/*` 和控制面板访问密钥，后续可在控制面板更新 |
| `CRON_SECRET` | 是 | `/cron/refresh` 和 `/cron/cleanup` 定时任务接口密钥 |
| `CRED_ENCRYPTION_KEY` | 是 | 凭证加密密钥，建议使用长随机字符串 |
| `MODELS` | 否 | `/v1/models` 返回的模型列表，逗号分隔，默认 `gpt-6.3-astra,gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra,gpt-6.1-sol,gpt-6-astra,gpt-6-sol,gpt-6-luna,gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna,gpt-5.5` |
| `CODEX_CLI_VERSION` | 否 | 客户端未发送 `User-Agent` 时用于生成 `codex_cli_rs/<版本>` 的 Codex CLI 版本，默认 `0.177.3` |
| `RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS` | 否 | 成功请求后同一凭证配额快照最小刷新间隔，默认 `60`；usage limit 失败会强制刷新 |
| `REFRESH_LEAD_SECONDS` | 否 | Cron 提前刷新秒数，请求路径最多提前 300 秒，默认 `2 * 24 * 60 * 60` |
| `REFRESH_MIN_INTERVAL_SECONDS` | 否 | 未过期凭据的请求路径刷新最小间隔，默认 `300` |
| `FAILURE_COOLDOWN_SECONDS` | 否 | 凭证失败后的通用冷却时间，默认 `300`；usage limit 命中或配额剩余低于 10% 时优先使用上游配额重置时间 |
| `REFRESH_LOCK_SECONDS` | 否 | 单条凭证刷新锁时间，默认 `120` |

`PROXY_API_KEY` 和 `ADMIN_TOKEN` 是首次创建 `proxy_settings` 时使用的初始值。部署后可以在控制面板的“配置”页修改 API KEY、ADMIN KEY 和 Fast mode，后续鉴权会以数据库中的当前配置为准。

### 手动部署

```bash
npm install
npm run check
npx vercel login
npx vercel link
```

添加生产环境变量：

```bash
npx vercel env add DATABASE_URL production
npx vercel env add PROXY_API_KEY production
npx vercel env add ADMIN_TOKEN production
npx vercel env add CRON_SECRET production
npx vercel env add CRED_ENCRYPTION_KEY production
npx vercel env add MODELS production
npx vercel env add CODEX_CLI_VERSION production
npx vercel env add RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS production
npx vercel env add REFRESH_LEAD_SECONDS production
npx vercel env add REFRESH_MIN_INTERVAL_SECONDS production
npx vercel env add FAILURE_COOLDOWN_SECONDS production
npx vercel env add REFRESH_LOCK_SECONDS production
```

其中 `PROXY_API_KEY` 和 `ADMIN_TOKEN` 用作首次初始化密钥；`MODELS`、`CODEX_CLI_VERSION` 和刷新/冷却相关变量是可选配置。

构建并发布：

```bash
npx vercel build --prod --yes
npx vercel deploy --prod --prebuilt
```

## 本地开发

```bash
npm install
cp .env.example .env.local
```

编辑 `.env.local`：

```ini
DATABASE_URL=postgres://user:password@host/dbname?sslmode=require
PROXY_API_KEY=replace-with-local-proxy-key
ADMIN_TOKEN=replace-with-local-admin-token
CRON_SECRET=replace-with-local-cron-secret
CRED_ENCRYPTION_KEY=replace-with-a-long-random-secret
MODELS=gpt-6.3-astra,gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra,gpt-6.1-sol,gpt-6-astra,gpt-6-sol,gpt-6-luna,gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna,gpt-5.5
CODEX_CLI_VERSION=0.177.3
RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS=60
REFRESH_LEAD_SECONDS=172800
REFRESH_MIN_INTERVAL_SECONDS=300
FAILURE_COOLDOWN_SECONDS=300
REFRESH_LOCK_SECONDS=120
```

启动本地服务：

```bash
npm run local
```

控制面板：

```text
http://localhost:3000/
```

本地校验：

```bash
npm run check
```

## 使用方式

部署完成后，服务地址通常为：

```text
https://your-project.vercel.app
```

打开控制面板：

```text
https://your-project.vercel.app/
```

在控制面板中输入服务地址和当前 ADMIN KEY。首次部署后，当前 ADMIN KEY 为环境变量 `ADMIN_TOKEN`；连接成功后，可以导入 Codex 凭证 JSON 并查看凭证状态。

健康检查：

```bash
curl -i "https://<vercel-domain>/healthz"
```

查询模型：

```bash
curl "https://<vercel-domain>/v1/models" \
  -H "Authorization: Bearer <PROXY_API_KEY>"
```

代理、管理和定时任务接口都支持用 `x-api-key: <token>` 替代 `Authorization: Bearer <token>`。

Chat Completions：

```bash
curl "https://<vercel-domain>/v1/chat/completions" \
  -H "Authorization: Bearer <PROXY_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6.1-sol",
    "messages": [
      {"role": "user", "content": "请只回复一句简短中文。"}
    ]
  }'
```

Responses：

```bash
curl "https://<vercel-domain>/v1/responses" \
  -H "Authorization: Bearer <PROXY_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6.1-sol",
    "input": "请只回复一句简短中文。"
  }'
```

### Codex CLI 配置

在 `~/.codex/config.toml` 中使用独立 provider，并显式关闭 Responses WebSocket：

```toml
model_provider = "codex_vercel_proxy"

[model_providers.codex_vercel_proxy]
name = "OpenAI"
base_url = "https://<vercel-domain>/v1"
model_catalog_url = "https://<vercel-domain>/v1/models"
env_key = "CODEX_PROXY_API_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
```

在启动 Codex CLI 前设置代理 API KEY：

```bash
export CODEX_PROXY_API_KEY="<PROXY_API_KEY>"
```

配置 `model_catalog_url` 后，Codex 会请求 `GET /v1/models?client_version=...`，使用上游账号返回的能力与默认值。代理转发 `ETag` 和 `304`，不在不同账号之间共享目录。普通 `GET /v1/models` 使用内置快照或 `MODELS`。已有部署若设置过 `MODELS`，需要同步更新或移除该覆盖才能看到新的默认列表。

`name = "OpenAI"` 使 Codex 启用 OpenAI 的搜索、图片和远程压缩扩展；`supports_websockets = false` 让请求固定使用当前代理支持的 HTTP/SSE 传输。代理场景建议使用以上独立 provider 配置；`openai_base_url` 会保留内置 OpenAI provider 的 WebSocket 能力。

代理支持 HTTP/SSE。请提交完整对话历史，非 null 的 `previous_response_id` 返回 `400`。当前 `vercel.json` 的函数时长上限为 300 秒，持续发送 SSE 也受此限制。

导入单条凭证：

```bash
curl -X POST "https://<vercel-domain>/admin/credentials/import" \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  --data-binary @/path/to/codex-token.json
```

## OAuth 登录

除手动导入 token JSON 外，凭据池页右上角的「导入凭据」抽屉内置 Codex OAuth 登录（PKCE），无需自备 token：

1. 点击「开始登录」，在新标签页登录 OpenAI 账号；
2. 登录成功后浏览器会跳转到 `http://127.0.0.1:1455/auth/callback?code=...`，由于本服务不在本地监听该端口，页面打不开属于正常现象；
3. 复制浏览器地址栏中完整的回调地址，粘贴回抽屉并点击「完成登录并导入」，服务会自动换取 token 并入库。

OAuth 请求的 scope（含 `api.connectors.read`、`api.connectors.invoke`）和 `originator=codex_cli_rs` 参数与 Codex CLI 一致。OAuth 客户端复用 Codex CLI 的固定回环回调地址，因此这里采用「手动粘贴回调」的无状态实现，PKCE `code_verifier` 仅在当前浏览器内存中短暂保存。对应管理接口为 `POST /admin/oauth/codex/start` 和 `POST /admin/oauth/codex/complete`，详见[接口文档](docs/API_CN.md)。

## 凭证格式

只支持根对象扁平字段的 token JSON 文件。`access_token` 和 `refresh_token` 必须提供，其余字段可缺失或为空：

```json
{
  "access_token": "...",
  "refresh_token": "...",
  "id_token": "...",
  "account_id": "...",
  "disabled": false,
  "email": "user@example.com",
  "expired": "2026-05-06T12:00:00Z",
  "last_refresh": "2026-05-06T11:00:00Z",
  "type": "..."
}
```

额外根字段会被忽略；不支持 `token_data` 嵌套格式、API key 凭证或单条凭证自定义上游配置。

同邮箱不同 `account_id` 会分开保存。重新导入匹配的旧工作区会沿用原 ID 和计数。完整 OAuth 回调必须包含与登录时一致的 `state`。管理接口只返回凭证状态，不返回 token 明文。

## Token 刷新

导入时优先使用 `expired`，刷新时优先使用 `expires_in`，其次读取访问令牌的 `exp`。身份令牌的过期时间不参与计算。无有效期但有 `last_refresh` 时，距上次刷新满 8 天后尝试刷新。响应省略 `refresh_token` 时保留原值，返回新值时与访问令牌一起更新。首次交换和手动导入仍需提供刷新令牌。

刷新成功、失败和解锁均核对当前锁持有者及凭据版本，旧请求无法覆盖刚导入的凭据。

如果凭证已经出现 `refresh_token_reused`、`refresh_token_expired`、`refresh_token_invalidated`，或刷新接口返回 `401`、`400 invalid_grant`，服务会自动停用这条凭证。代码无法原地修复，需要重新获取凭证：使用控制面板的 OAuth 登录，或重新登录导出新的凭证 JSON 再导入。

如果上游明确返回账号用量限制，或成功请求后的配额快照显示任意窗口剩余额度低于 10%，服务会读取这些窗口的未来 `reset_at`，把这条凭证冷却到对应窗口重置时间；多个窗口同时低于 10% 时取更晚的重置时间。没有可用重置时间时，失败路径才退回 `Retry-After` 或 `FAILURE_COOLDOWN_SECONDS`。

控制面板的单条刷新会强制刷新该凭证 token，并立即同步该凭证额度快照。控制面板的全局“刷新凭据”会强制刷新所有启用凭证 token，再同步所有启用凭证额度快照，不受 `REFRESH_LEAD_SECONDS` 限制。

## Responses Lite 模型与思考等级

代理依据 [Codex CLI 0.177.3 模型目录](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/models-manager/models.json)维护 `src/codex-models.ts`。快照含 15 个模型，其中 12 个默认展示。`gpt-6.2-sol` 与 `gpt-6.2-astra` 额外保留 `ultrafast` 兼容选项，实际可用性取决于上游账号。

满足以下任一条件的 Responses 请求按原生 Codex 处理。请求头 `x-openai-internal-codex-responses-lite` 为 `true`，输入含 `additional_tools`，或请求同时带 `client_metadata` 和 `session-id` / `thread-id`。代理保留客户端选择的服务层级、缓存键的缺省状态、增量工具历史、延迟工具、加密内容和扩展字段。Fast mode 只为普通客户端兜底。原生请求仍使用上游要求的 `stream=true` 和 `store=false`，Lite 固定 `reasoning.context="all_turns"` 和 `parallel_tool_calls=false`。

普通客户端按已知模型补齐 `reasoning.effort`、`text.verbosity` 及 `tool_choice="auto"`，保留显式设置和 `text.format`。`gpt-6.3-astra` 的思考和详略默认值均为 `low`。普通和 Lite 模型的非空 `instructions` 都会转成 developer 消息，普通模型的工具仍留在顶层。Lite 额外按以下规则适配。

- 上游请求附带 `x-openai-internal-codex-responses-lite: true` 请求头，`parallel_tool_calls` 固定为 `false`，`reasoning.context` 固定为 `all_turns`；
- Lite 请求会清除 message、`function_call_output` 和 `custom_tool_call_output` 图片内容中的 `detail` 字段；
- Lite 工具和指令按 Codex 请求格式组装。`function`、`custom` 工具会被包进 `{"type":"namespace","name":"functions","tools":[...]}`（放在第一个函数工具原来的位置），`web_search`、`tool_search` 等其他工具保持原顺序，有工具时将整个列表作为 `additional_tools` 项前置到 `input`。非空 `instructions` 转为 developer 消息，排在工具项之后或作为首项。顶层 `tools` 和 `instructions` 随后移除。这两个前缀项带有稳定 id（`at_<uuidv5>`、`msg_<uuidv5>`，代理按 `thread-id` 派生，客户端已有的 ID 保持原样），同一线程内内容不变时 id 不变，便于上游缓存前缀；
- 如果客户端（如 Codex CLI 0.144+）已经发送 `additional_tools` 项，输入保持原样；
- 托管工具（如 `web_search`）会随其他工具一起进入 `additional_tools`。Codex CLI 自身不会给 lite 模型发送托管搜索（其搜索由 CLI 本地 `web.run` 工具执行），lite 上游是否接受由上游决定；需要服务端 `web_search` 请使用 `gpt-5.5` 及更早模型；
- 思考等级按模型目录映射：`ultra` 是 Codex 客户端本地概念，发送上游时取该模型的 `multi_agent_reasoning_effort`（如 GPT-6.2 Sol、GPT-6.2 Astra 和 GPT-6.1 Terra 为 `xhigh`），没有则取 `max`（如 `gpt-6-sol`、`gpt-6-luna`），仍不支持时取该模型最高的非 ultra 等级（如 `gpt-5.5` 为 `xhigh`）；`persistent` 映射为 `disabled`；
- 普通客户端无论是否带 `reasoning`，都会追加 `include: ["reasoning.encrypted_content"]`，与 Codex CLI 一致；可解析为非负整数的自定义思考等级（如 `"64"`）按 JSON 数字发送，与 Codex 0.159 一致；
- Codex App/CLI 传入的 `User-Agent` 和 `version` 会原样转发。普通客户端缺少 `User-Agent` 时，代理用 `CODEX_CLI_VERSION`（默认 `0.177.3`）生成 `codex_cli_rs/<版本>`。代理仅在客户端提供时转发 `version`。旧的 `USER_AGENT` 环境变量不再参与请求构造。

### service_tier

普通请求的 `service_tier` 采用客户端优先、面板兜底、模型默认的策略：客户端显式传入时使用客户端值（`default` 视为不发送，也会关闭所有兜底）；客户端未传时，控制面板开启 Fast mode 则写入 `priority`，关闭时使用模型目录中的默认 tier（`gpt-6-sol`、`gpt-6-luna` 默认 `priority`，与 Codex 一致；其他模型不发送）。最终值会按模型目录过滤，模型不支持的 tier（例如 `gpt-daybreak-*` 不支持 `priority`，`gpt-5.6-sol` 已不再提供 `ultrafast`）会被丢弃，目录之外的模型不做过滤；`flex` 是 API 请求选项，与 Codex 一样始终原样发送。Guardian 审查请求（`x-codex-guardian: reviewer`）与 Codex 一致，不发送 `service_tier`，也不生成 `x-codex-routing-hint`。上游请求头 `x-codex-routing-hint` 按最终请求体重建为 `model=<slug>[;tier=<tier>]`，覆盖客户端旧值。

### 请求体压缩

Codex CLI 默认开启 `enable_request_compression`，用 zstd 压缩 `/v1/responses` 请求体。代理使用 Node.js 内置 `zlib` 解压 `Content-Encoding: zstd`（需要 Node.js 22.15+，Vercel 的 Node 22 运行时满足），同时支持 `gzip`、`deflate`、`br`。运行时缺少 zstd 支持时返回 `415 unsupported_content_encoding`，请在 Codex 配置中设置 `enable_request_compression = false` 或升级运行时。

## Prompt Caching

普通请求保留显式 `prompt_cache_key`，包括 JSON `null`。缺省时依次使用 `session-id`、`thread-id`、按代理密钥生成的稳定 UUID。两个会话头可以互相补齐，都缺失时使用非空缓存键或代理生成的 UUID。

服务还会透传 `version`、`x-codex-turn-state`、`x-codex-turn-metadata`、`x-codex-window-id`、`x-codex-parent-thread-id`、`x-codex-installation-id`、`x-codex-beta-features`、`x-codex-exclude`、`x-codex-exclude-stream-fields` 和 `x-codex-guardian`，`x-client-request-id` 缺省时使用当前 `thread-id`；FedRAMP 账号（id_token 中 `chatgpt_account_is_fedramp` 为真）会附加 `X-OpenAI-Fedramp: true`。上游响应中的 `x-codex-turn-state`、`openai-model`、`x-reasoning-included`、`x-models-etag`、`x-request-id`、`x-codex-promo-message`、`x-codex-active-limit`、`x-codex-rate-limit-reached-type` 会原样返回给客户端。

凭据选择按 `session-id`、`thread-id`、显式非空 `prompt_cache_key` 的顺序取首个可用值。三者都缺失时按最近使用时间等因素选择，自动生成的缓存键不参与凭据粘连。粘连只在候选池不变时稳定，不保证跨请求绑定同一账号。

配置多个 API KEY 时，每个 key 会得到独立的缓存身份和用量统计。数据库只保存 key 的 SHA-256，控制面板按当前配置中的 key 顺序展示脱敏后的访问 KEY 用量。

实际是否命中缓存取决于上游服务和请求前缀是否完全一致。命中情况可通过上游 usage 中的 `input_tokens_details.cached_tokens` 等字段观察。

## 数据库

首次访问时会自动为旧表补充 `credentials.refresh_lock_owner`、`usage_events` 和 `usage_hourly` 的 `cache_write_tokens`、`codex_rollout_budget_units`，需要数据库角色具有改表权限。历史用量新增字段默认为 0，不回填历史估计值。

服务首次访问相关逻辑时会自动创建数据库表和索引：

- `credentials`：保存加密后的凭证正文、启用状态、错误信息、刷新锁、配额快照、成功和失败计数
- `usage_events`：保存最近请求明细，用于请求表格、错误率、平均耗时和 p95 分析
- `usage_hourly`：保存小时聚合，用于请求走势、token 汇总、模型排行、凭据维度和访问 KEY 用量
- `proxy_settings`：保存控制面板配置，包含 Fast mode、代理 API KEY 哈希和 ADMIN KEY 哈希

`credentials.encrypted_json` 字段保存加密后的凭证正文，加密密钥来自 `CRED_ENCRYPTION_KEY`。成功请求完成后，服务会按 `RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS` 节流，用实际使用的账号查询 Codex `/wham/usage`，把当前配额窗口、剩余百分比所需的 `used_percent`、重置时间和 credits 信息写入 `credentials.rate_limits_json`；usage limit 失败路径会跳过节流并立即刷新。任意窗口剩余额度低于 10% 且存在未来重置时间时，服务会主动设置 `next_retry_at`。

`CRED_ENCRYPTION_KEY` 用于解密已有凭证，生产环境变更该值后，旧凭证将无法解密。

## 定时任务

`vercel.json` 已配置两个 Vercel Cron：

```json
[
  {
    "path": "/cron/refresh",
    "schedule": "0 0 * * *"
  },
  {
    "path": "/cron/cleanup",
    "schedule": "0 3 * * *"
  }
]
```

`/cron/refresh` 按 `REFRESH_LEAD_SECONDS` 刷新已到期或接近到期的启用凭证。`/cron/cleanup` 清理 90 天以前的 `usage_events` 明细，控制存储成本和查询规模。小时聚合表会长期保留。

## 项目文档

- [开发文档](docs/DEVELOPMENT_CN.md)
- [接口文档](docs/API_CN.md)

## 目录结构

```text
api/index.ts                 Vercel Function 入口
public/index.html            前端控制面板
src/index.ts                 路由、CORS、接口分发
src/auth.ts                  鉴权
src/codex.ts                 Responses 与 Chat 共用的 SSE 消费和统计
src/codex-transport.ts       上游 HTTP、超时和凭证选择
src/codex-endpoint.ts        Codex 扩展端点路径与公共请求头构造
src/codex-payload.ts         请求规范化与 GPT-5.6 Responses Lite 适配
src/codex-affinity.ts        Codex 会话粘连凭据选择
src/chat.ts                  Chat Completions 转 Responses
src/chat-payload.ts          Chat 请求字段兼容转换
src/credential-manager.ts    Postgres 凭证存储、刷新、状态维护
src/rate-limits.ts           Codex 配额快照解析和重置时间计算
src/db.ts                    Postgres 共享连接
src/env.ts                   环境变量读取和默认值
src/settings.ts              控制面板配置
src/usage.ts                 请求用量明细和小时聚合
src/crypto.ts                凭证加密和解密
src/jwt.ts                   id_token 身份解析
src/sse.ts                   SSE 编码、解析、读取
src/types.ts                 共享类型
src/utils.ts                 JSON、错误、时间、字符串工具
tests/*.test.ts              Node test 单元测试
vercel.json                  Vercel Functions、Cron、rewrite 配置
```

## 安全

- 不要将 `.env.local`、`.dev.vars`、数据库连接串、服务密钥或凭证 JSON 提交到公开仓库。
- `PROXY_API_KEY` 和 `ADMIN_TOKEN` 应使用不同的随机值；首次启动时会写入控制面板配置，之后可在控制面板更换。
- 控制面板不会返回 API KEY 或 ADMIN KEY 明文，只展示脱敏后的配置项；API KEY 支持单条新增、替换和删除后再保存。
- `CRED_ENCRYPTION_KEY` 应长期稳定保存；更换后需要重新导入凭证。
- 控制面板只在当前页面内存中保存 `ADMIN_TOKEN`，不会写入浏览器本地存储。

## 友情链接

- [LINUX DO](https://linux.do/) - 新的理想型社区

## 许可证

本项目使用 GNU General Public License v3.0 许可证。完整许可证文本见 [LICENSE](LICENSE)。
