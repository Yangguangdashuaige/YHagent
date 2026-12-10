# YHagent · 小小轩桌宠

小小轩是一个面向《三角洲行动》玩家的 Windows 桌宠。游戏中按住快捷键问“军用电台现在多少钱？”，它会在本机把语音转成文字，由服务端查询行情，再把回答显示在桌面气泡里。需要看配装明细、核对来源或继续追问时，可以右键桌宠打开会话窗口。

## 玩家能做什么

| 场景 | 用法 |
| --- | --- |
| 查游戏资料 | 用文字或语音问物价、赛季任务、地图密码和改枪方案。行情由游戏数据工具查询，攻略可以检索知识库。 |
| 比较配装 | 在「配装」页分别填写入场战备门槛和现金上限，再指定已有装备和必须保留的部位。结果会分开显示战备值、预计支出和库存抵扣。 |
| 看游戏截图 | 在会话里截屏、预览后发送。也可以在设置中授权按需读屏，让小小轩为当前问题读取鼠标所在显示器的一帧画面，每轮最多一次。 |
| 陪直播间聊天 | 接入 B 站开放平台、通过房间号直连，或在 Windows 上框选直播软件的弹幕区做本地 OCR。客户端会筛选、合并弹幕，直播回复可显示在 OBS 本地浮层；私聊和直播各用自己的会话。 |
| 在桌面互动 | 可以拖动、换装、让桌宠沿任务栏巡逻，或让它在指定位置待着。游戏免打扰会隐藏桌宠并结束当前问答。 |

### 按住说话时，上一条回答会怎样？

按下录音键会立即停止播报，并暂缓发起新的直播回复。正在生成的回答会继续，即使全程静音、麦克风启动失败，或最后放弃了草稿。若旧回答在录音期间完成，文字会保留在会话里，之后不会补播。

**发送新消息时才会取消仍在生成的旧回合。** 两种语音入口的发送时机不同。

- **全局快捷键**默认是 `Ctrl+Alt+V`，需要先在设置中开启。松开后，本地识别出有效文字就自动发送。
- **会话面板的「按住说」**会把识别结果填入输入框。可以继续编辑，点发送才发起新回合。

录音识别使用本机的 SenseVoiceSmall。服务端收到的是转录文字；开启离线播报后，客户端用 MeloTTS 把已完成的回复摘要读出来。[桌宠使用说明](desktop-app/README.md)

## 快速开始

### 在 Windows 上体验桌宠

源码运行需要 Node.js 22.12 或更高版本，项目 CI 使用 Node.js 24。在仓库根目录打开 PowerShell：

```powershell
cd desktop-app
npm ci
npm run models
npm start
```

`npm run models` 会下载并校验离线语音模型。首次启动只显示桌宠，右键可进入「会话」或「设置」。如果只想体验桌宠动作、气泡和对话交互，可以先用本地演示。要查真实游戏数据，在「设置」填写 **YHagent 服务地址**和**访问令牌**，点「测试连接」。连接本机服务时，地址可填 `http://127.0.0.1:8080`。

### 在本机启动 Go 服务

需要 Go 1.26.5 或更高版本。在仓库根目录另开一个 PowerShell 窗口：

```powershell
cd server
if (!(Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

填写下列配置，保存后在同一目录运行 `go run ./cmd/server`。

| 配置项 | 用途 |
| --- | --- |
| `ARK_API_KEY` | 服务端访问火山方舟的凭据。 |
| `ARK_MODEL_ENDPOINT` | 主对话模型。填写账号已开通的模型 ID 或推理接入点 ID。要使用全部桌宠功能，选择支持图像输入和工具调用的模型。已验证的示例是 DeepSeek V4.1 Flash（`deepseek-v4-1-flash-261017`）。 |
| `DELTA_API_KEY` | 三角洲数据帝开放平台凭据，供行情、任务、配装等游戏数据查询使用。 |
| `SERVER_TOKEN` | 自行生成的服务访问令牌。桌宠连接时填写这个值。 |

服务默认监听 `:8080`。用 `curl.exe http://127.0.0.1:8080/healthz` 检查进程能否响应，再用桌宠的「测试连接」验证地址与令牌。仅供本机使用时，可将 `SERVER_ADDR` 设为 `127.0.0.1:8080`。模板中如启用账号功能，也应替换 `AUTH_ADMIN_KEY` 的示例值或将其留空。[服务端配置模板](server/.env.example)

## 一次回答经过哪里

1. **Electron 接收输入。** 客户端处理快捷键、录音、截图授权和窗口展示。发送消息时创建新回合，取消仍在生成的旧请求，并忽略旧回合迟到的回复。
2. **Go 调用模型和工具。** 客户端创建或复用服务端会话，通过 `POST /v1/desktop/chat` 接收 SSE 事件流。Go 组织对话历史，调用方舟模型，按需查询游戏 API 或检索知识库。遇到读屏、桌宠动作等本机工具时，服务端发送请求，客户端执行并回传结果。
3. **桌宠呈现结果。** 气泡显示摘要，会话窗口显示详情以及服务端提供的来源和数据时间。流式连接中断时，原生客户端可按回合 ID 尝试回放已记录的片段。

主对话、知识库向量化和检索重排分别配置。换主模型用 `ARK_MODEL_ENDPOINT`；向量化用 `ARK_EMBEDDING_MODEL`；如选用大模型重排，再设置 `ARK_RERANK_LLM_MODEL`。桌宠只需连接 YHagent，业务 API Key 留在服务端。

### 可选服务能力

- **知识库**：在 `server/` 下运行 `go run ./cmd/indexer`，从 `data/knowledge/` 的文档生成 `data/index.gob`，然后重启服务。建库需要可用的向量模型；缺少可加载的主索引时，游戏数据问答仍可使用。[建库入口](server/cmd/indexer/)
- **跨重启续聊**：设置 `SESSION_DB=data/sessions.db` 可持久化会话。回合片段回放和账号长期偏好分别有自己的存储机制。[配置示例](server/.env.example)
- **调用追踪**：管理员可在 `/trace.html` 查看模型轮次、工具耗时和桌宠上报的阶段耗时，用来区分录音识别慢、模型慢还是工具慢。[评测与排查](server/eval/README.md)
- **其他客户端**：设置 `OPENAICOMPAT_ENABLED=1` 可提供 `/v1/chat/completions` 和 `/v1/models`。设置 `MCP_TOKEN` 可在 `/mcp` 提供带鉴权的工具服务；本地 MCP 客户端也可启动 `cmd/mcpserver` 走 stdio。[MCP 入口](server/cmd/mcpserver/)

## 发布与更新

| 修改内容 | 让修改生效的方式 |
| --- | --- |
| 桌宠窗口、录音、播报、快捷键、弹幕采集 | 源码运行时退出桌宠并重新启动；使用安装版时，在 `desktop-app/` 运行 `npm run dist:win`，安装 `dist/` 下新生成的 Windows x64 安装包。本文所述的录音打断行为属于此类。 |
| Go Agent、游戏工具、服务端直播规则、HTTP 接口 | 重新构建并部署 Go 服务。如果同时调整了客户端协议，也要发布对应客户端。 |
| 线上模型或服务凭据 | 编辑服务器的 `/opt/yhagent/.env`，执行 `sudo systemctl restart yhagent` 让服务重新读取配置。 |

**Linux 服务部署**使用 systemd。在 Windows 仓库根目录执行 `.\deploy\build.ps1`，将生成的 `deploy/yhagent-deploy-linux-amd64.tar.gz` 上传到目标服务器。解压后进入 `yhagent-deploy/`：

- 首次安装运行 `sudo bash install.sh`。脚本生成 `/opt/yhagent/.env` 后退出；填好配置，再运行一次完成安装。
- 后续版本解压新包后运行 `sudo bash update.sh`。脚本保留现有 `.env`，在替换服务程序后重启并做健康检查。可用 `systemctl status yhagent` 查看状态，或用 `journalctl -u yhagent -f` 查看实时日志。

仓库的 VS Code「打包 / 上传 / 解压 / 更新」按钮走的是这套 **Linux 服务端**发布流程。Windows 桌宠安装包由 `desktop-app` 单独构建。[构建脚本](deploy/build.ps1) · [安装脚本](deploy/install.sh) · [更新脚本](deploy/update.sh)

## 开发验证

| 在哪里运行 | 命令 | 验证内容 |
| --- | --- | --- |
| `desktop-app/` | `npm test` | 桌宠回合、语音状态、互动和直播调度 |
| `server/` | `go test ./...` | 服务端测试；安装 Node.js 后也可运行跨端回合回归 |
| `desktop-app/` | `npm run dist:win` 后运行 `npm run smoke:win` | Windows 安装包、原生依赖及离线语音模型 |

更多命令和真实模型评测方法见[评测说明](server/eval/README.md)。
