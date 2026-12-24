# 合肥工业大学AI4S平台API转发桥

> 运行在本机的轻量级API中转服务与Web管理控制台：将仅限校园网/WebVPN访问的合工大AI4S平台大模型接口，包装为OpenAI/Anthropic/Responses兼容端点，并通过Tailscale加密隧道提供给云端客户端与第三方AI客户端调用。

支持**WebVPN长挂会话**与**校内直连**双模式，内置**SSE流式透传**、**`/v1/responses`断帧修复**、**Cookie免重启热更新**、**多Key中转池与多设备独立Token**、**额度保护与自动熔断插件**、**本地Web控制台**与**Termux移动端保活桥**。

---

## 1.项目简介

校内AI4S平台通常只接受校园网内网地址或WebVPN会话访问，云端助手或外部客户端无法直接接入。本项目的做法是：

1. 在本机启动一个只监听`127.0.0.1`的转发桥，由它携带`AI4S_API_KEY`请求上游平台；
2. 通过Tailscale Serve把该转发桥映射为私有HTTPS地址，仅对你的tailnet可见；
3. 客户端只用随机`BRIDGE_TOKEN`访问转发桥，全程接触不到学校的API Key。

### 1.1设计原则

- **零公网暴露**：转发桥与管理控制台均只绑定回环地址，不开放任何公网端口。
- **密钥隔离**：`AI4S_API_KEY`只落盘在本机`.env`；客户端侧只持有`BRIDGE_TOKEN`。
- **会话可热更新**：WebVPN会话Cookie写入`.webvpn_cookie`，重新登录后保存即刻生效，无需重启进程。
- **失败可感知**：WebVPN会话过期时主动拦截并返回`502`，绝不把登录页HTML当作模型响应吐给客户端。

### 1.2架构图

```mermaid
flowchart LR
    subgraph CLOUD["云端侧(仅tailnet内可达)"]
        A["云端客户端 / 第三方AI客户端<br/>OpenAI / Anthropic兼容"]
    end

    subgraph HOST["本机(Windows / Linux / Termux)"]
        S["tailscale serve<br/>HTTPS 8443"]
        F["转发桥 bridge.mjs<br/>127.0.0.1:18433"]
        G["本地Web控制台<br/>127.0.0.1:18434"]
        CFG[".env<br/>.webvpn_cookie"]
        B["Codex CLI"]
        C["PAL MCP Server"]
    end

    subgraph CAMPUS["校园网络"]
        W["WebVPN长挂会话"]
        N["AI4S网关"]
    end

    A -->|HTTPS| S
    S --> F
    B -->|localhost| F
    C -->|localhost| F
    G -->|读写配置| CFG
    CFG -->|热加载| F
    F -->|Cookie+保活心跳| W
    F -->|直连模式| N
    G -.->|一键测速与状态| F
```

---

## 2.核心特性

- **WebVPN长挂与Cookie热更新**：支持`/http/<映射串>`形式的WebVPN地址；控制台支持粘贴浏览器`Copy as cURL`一键解析并热更新Cookie，免重启秒生效；内置定时保活心跳（默认每10分钟检测一次），过期即拦截并返回`502`。
- **SSE流式透传与`/v1/responses`断帧修复**：SSE响应逐块透传、客户端断连即中止上游请求；针对WebVPN截断`/v1/responses`末尾`response.completed`帧的问题实时补齐，保障Codex CLI等客户端零重连稳定运行。
- **零依赖开箱即用**：基于Node.js 18+原生API实现，无需`npm install`。
- **多Key中转池与多设备独立Token**：支持将多个AI4S API Key加入中转池，按轮询均摊（`round_robin`）或顺序消耗（`failover`）调度；遇到`429`/`402`/`401`/`403`/`5xx`自动冷却/标记失效并无缝切换下一个可用Key（池为空时自动回退`.env`单Key）；支持为自己的不同设备分配独立`Bearer Token`并统计各自请求量。
- **额度保护与自动熔断插件（Quota Guard）**：内置可插拔模块`plugins/quota-guard.mjs`，支持轮询/手动查询上游剩余额度接口（自动识别常见余额字段或自定义JSON路径）+本地每日/累计Token上限兜底；支持多Key轮询池按Key独立熔断并自动跳过，全部可用Key触达阈值后直接返回`429`阻断上游请求（可选仅熔断API转发或自动退出进程），防止产生意外费用。
- **双端支持**：除桌面端`bridge.mjs`外，还提供`mobile/hfut-mobile-bridge.mjs`适配Android Termux移动端保活场景。

---

## 3.快速开始

### 3.1环境要求

- **Node.js 18或更高版本**（零第三方依赖）
- Windows / macOS / Linux / Android Termux
- 可选：Tailscale（远程加密接入）、Clash Verge（校园网直连规则）

### 3.2克隆与启动

```powershell
git clone https://github.com/0rangetic/HFUT_ai4s_bridge.git
cd HFUT_ai4s_bridge
copy .env.example .env
node bridge.mjs
```

macOS / Linux解压后直接运行`./start.sh`（或`cp .env.example .env && npm start`）；Windows直接双击`start.bat`。零依赖无需`npm install`，首次启动若不存在`.env`会自动从`.env.example`创建。

启动后会同时开启两个**仅绑定`127.0.0.1`回环地址**的端口：

- **转发桥端口**：`http://127.0.0.1:18433`（可经Tailscale Serve映射到`https://your-node.tailxxxxx.ts.net:8443`）
- **本地管理控制台**：`http://127.0.0.1:18434`（仅本机浏览器可访问；未配置`ADMIN_TOKEN`时自动生成随机Token并写入`0600`权限的`.admin_token`，直接打开终端输出的`Admin Login URL`即可免手动输入登录）

### 3.3最小配置

编辑`.env`，至少填写以下三项（可用`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`生成随机`BRIDGE_TOKEN`）：

```dotenv
AI4S_API_KEY=<平台下发的API Key>
BRIDGE_TOKEN=<随机生成的Bearer Token>
UPSTREAM_BASE_URL=http://172.31.243.207
```

在运行`node bridge.mjs`的终端按`Ctrl+C`即可优雅退出。

---

## 4.WebVPN长挂与热更新

宿舍网无法直连校内网关`172.31.243.207`时，打开本地控制台`http://127.0.0.1:18434`：

1. 点击右上角**打开合工大WebVPN**完成统一身份认证登录，并打开校内AI4S页面。
2. 按`F12`打开浏览器`Network`面板，右键任意发往`webvpn.hfut.edu.cn`的请求，选择`Copy -> Copy as cURL`。
3. 粘贴到控制台顶部**快速导入**框，点击**一键解析并填入**，会自动提取WebVPN映射前缀（`UPSTREAM_BASE_URL`）和会话`Cookie`。
4. 确认`AI4S_API_KEY`与`BRIDGE_TOKEN`已设置后，点击**保存配置（立即热生效）**。
   - `Cookie`写入本地忽略文件`.webvpn_cookie`，后续浏览器重登更新Cookie后保存即可**免重启秒生效**。

### 4.1多Key中转池与额度保护插件

打开本地控制台`http://127.0.0.1:18434`，可免重启热配置以下两项能力：

- **中转池管理（持久化至`.pool.json`）**：支持添加多个上游API Key（`round_robin`轮询或`failover`顺序消耗），并可为不同调用方生成独立`BRIDGE_TOKEN`，各自统计成功/失败次数。
- **额度保护与自动熔断（持久化至`.quota.json`，支持`QUOTA_FILE`覆盖）**：开启后可填写上游剩余额度查询接口（完整URL或相对路径如`/api/user/balance`）、最低剩余额度阈值、轮询间隔以及每日/累计Token上限；支持单Key与多Key轮询池独立熔断，控制台可随时一键查询余额、手动熔断、解除熔断或重置本地统计。

---

## 5.客户端接入

### 5.1云端客户端/第三方AI客户端

使用Tailscale Serve为转发桥配置独立HTTPS端口（示例`8443`）：

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:18433
```

客户端接入参数：

- **OpenAI兼容Base URL**：`https://your-node.tailxxxxx.ts.net:8443/v1`
- **Anthropic兼容Base URL**：`https://your-node.tailxxxxx.ts.net:8443`
- **Responses接口**：`https://your-node.tailxxxxx.ts.net:8443/v1/responses`
- **鉴权方式**：`Authorization: Bearer <BRIDGE_TOKEN>`（`/v1/messages`同时兼容`x-api-key`）
- **可用模型**：`DeepSeek-V4.1-Flash`、`GLM-5.3`、`GLM-5.3-Flash`、`Qwen3.8-Flash`

### 5.2Codex CLI与CC-Switch

在CC-Switch中新增Codex提供商并指向本机转发桥：

- `base_url = "http://127.0.0.1:18433/v1"`、`wire_api = "responses"`，鉴权使用`.env`中的`BRIDGE_TOKEN`。
- 推荐模型：`DeepSeek-V4.1-Flash`、`GLM-5.3`、`GLM-5.3-Flash`（`Qwen3.8-Flash`上游暂不支持`/v1/responses`）。

### 5.3PAL MCP多子代理

仓库提供`pal-custom-models.json`，已注册`DeepSeek-V4.1-Flash`（别名`ds`）、`GLM-5.3`（`glm`）、`GLM-5.3-Flash`（`glmf`）、`Qwen3.8-Flash`（`qwen`）。将`pal-mcp-server`的自定义端点指向`http://127.0.0.1:18433/v1`、密钥填入`BRIDGE_TOKEN`，即可在支持MCP的IDE/客户端中并发调度多路`ds`子代理。

---

## 6.Termux移动端保活桥

仓库`mobile/`目录提供专为Android Termux优化的独立保活桥`hfut-mobile-bridge.mjs`及启停脚本：

```bash
pkg update && pkg install nodejs-lts git
git clone https://github.com/0rangetic/HFUT_ai4s_bridge.git
cd HFUT_ai4s_bridge
cp .env.example .env
termux-wake-lock
sh mobile/start-mobile-bridge.sh
```

停止服务可执行`sh mobile/stop-mobile-bridge.sh`。建议在系统设置中关闭Termux的电池优化。

---

## 7.Clash Verge直连规则

为避免代理软件劫持校园网流量导致WebVPN会话异常，仓库提供参考规则文件[clash-verge-hfut-direct.yaml](clash-verge-hfut-direct.yaml)，可将其合并到Clash Verge的全局合并模板`Merge.yaml`中并刷新配置：

```yaml
rules:
  - DOMAIN-SUFFIX,hfut.edu.cn,DIRECT
  - IP-CIDR,172.31.243.207/32,DIRECT,no-resolve
  - IP-CIDR,172.31.0.0/16,DIRECT,no-resolve
  - IP-CIDR,210.45.240.0/20,DIRECT,no-resolve
  - IP-CIDR,222.195.0.0/16,DIRECT,no-resolve
```

---

## 8.可选开机自启（Windows）

默认未开启。如需登录后在后台自动启动转发桥：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
```

取消开机自启：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1
```

---

## 9.测速与自动化测试

- **一键运行全部桌面端测试**：`npm test`（依次执行以下 4 套测试）
- **额度预留单元测试（5项）**：`node test/unit-quota.mjs`
- **桌面端回归测试（14项，含11b临时Token校验）**：`node test/verify.mjs`
- **多Key中转池测试（7项）**：`node test/verify-pool.mjs`
- **额度保护与并发/断连熔断测试（12项）**：`node test/verify-quota.mjs`
- **移动端回归测试（6项）**：`npm run test:mobile`（即`node mobile/verify-mobile.mjs`）
- **全模型TPS测速**：`npm run bench`（即`node scripts/bench-tps.mjs`），或在控制台点击**一键测速全部4个模型**

### 4模型实测TPS（经WebVPN通道参考数据）

| 模型 | 状态 | 首字延迟(TTFT) | 总耗时 | 输出Token | 生成TPS(tok/s) | 综合TPS(tok/s) |
| --- | --- | --- | --- | --- | --- | --- |
| `DeepSeek-V4.1-Flash` | 200 | 226ms | 2211ms | 427(估算) | **207.05** | **193.13** |
| `GLM-5.3` | 200 | 5132ms | 5135ms | 865(估算) | 整包到达 | **168.45** |
| `GLM-5.3-Flash` | 200 | 4373ms | 9880ms | 360 | **64.52** | **36.44** |
| `Qwen3.8-Flash` | 200 | 12129ms | 17953ms | 640(估算) | **102.51** | **35.65** |

---

## 10.安全说明与免责声明

- **严禁**将`BRIDGE_HOST`或`ADMIN_HOST`设为`0.0.0.0`或`::`。管理控制台内置独立鉴权（支持`.env`中`ADMIN_TOKEN`或启动自动生成的`0600`权限`.admin_token`、`HttpOnly; SameSite=Strict`会话Cookie），并启用严格端口的`Host`/`Origin`、`Sec-Fetch-Site`与`Content-Type: application/json`跨端口CSRF防护。
- `.env`、`.webvpn_cookie`、`.pool.json`、`.quota.json`与`.admin_token`已在`.gitignore`中忽略，切勿提交到版本库或在录屏/截图中泄露。
- 本项目仅用于**个人自有校内账号**的接口访问便利化，不提供、不共享、不转售任何API Key或算力配额。请严格遵守所在学校的信息化管理规定，作者不对因不当使用导致的账号或数据风险承担责任。

## 11.目录结构

```text
.
├── bridge.mjs                     # 桌面端转发桥主程序
├── plugins/
│   └── quota-guard.mjs            # 零依赖额度保护与并发预留熔断插件
├── public/                        # 本地Web管理控制台静态资源
├── mobile/                        # Termux移动端保活桥、启停脚本与测试
├── scripts/                       # TPS测速与Windows开机自启脚本
├── test/
│   ├── unit-quota.mjs             # 额度预留与Token估算单元测试（5项）
│   ├── verify.mjs                 # 桌面端自动化回归测试（14项）
│   ├── verify-pool.mjs            # 多Key中转池测试（7项）
│   └── verify-quota.mjs           # 额度保护与并发/断连熔断测试（12项）
├── pal-custom-models.json         # PAL MCP自定义模型清单
├── clash-verge-hfut-direct.yaml   # Clash Verge直连规则参考
├── .env.example                   # 环境变量配置模板
├── start.bat                      # Windows一键启动脚本（开箱即用）
├── start.sh                       # macOS/Linux一键启动脚本（开箱即用）
├── package.json                   # 元数据与常用npm脚本
└── LICENSE                        # MIT开源协议
```
