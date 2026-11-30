# 测试与评测

GitHub Actions 在 PR 和分支推送时运行 Go 测试、并发检测、Electron 单元测试、Go 与 Electron 的回合回归和服务就绪检查。手动触发同一工作流可生成 Windows 安装包并校验包内热键及离线语音。完整的真实模型评测需要配置上游服务凭据。

| 验证 | 命令 | 覆盖 |
| --- | --- | --- |
| Go 与跨端回归 | `cd server && go test ./...` | Electron 适配器、SSE、历史、知识检索、动作和截图回执、澄清、取消、断线回放、配装、反馈和账号归属 |
| Windows 客户端 | `cd desktop-app && npm test` | 输入去抖、取消、流式回复、语音预览、热键绑定、拖拽驻停、多屏气泡位置 |
| Windows 安装包 | `cd desktop-app && npm run dist:win && npm run smoke:win` | 安装包、热键接口、原生模块和包内 ASR/TTS |
| 服务就绪 | `bash deploy/smoke.sh` | 启动临时服务并检查就绪、回放配置和无令牌拒绝 |
| Agent 题库校验 | `node desktop-app/scripts/evaluate-agent.mjs --validate` | 问答和多轮用例的结构、唯一编号和判定条件 |
| Agent 真实评测 | `node desktop-app/scripts/evaluate-agent.mjs` | 配置 `YHAGENT_BASE_URL` 和 `YHAGENT_TOKEN` 后检查工具、回答要点、用量和延迟。添加用例编号可单独运行 |

Windows 冒烟通过合成语音验证包内的识别器，无需访问麦克风。物理按键、录音权限、游戏全屏和多显示器切换仍需在实际桌面验收。

配件回归在本机存在同步产物时使用该数据，干净检出时使用仓库中的固定测试数据。两者执行同一组导轨装配与求解断言。

## Trace 排查和错答回归

打开 `/trace.html`，使用管理员账号访问令牌，或者旧访问码加管理员口令。列表只返回摘要。知道 trace ID 时可以直接打开 `/trace.html?trace=t_…`，链接不携带凭据，读取详情仍需要管理员权限。

- 服务端记录请求解析、排队、会话锁、模型、工具和桌宠回执。桌宠 0.1.10 起补报仅包含阶段偏移的客户端时间线，使用客户端和服务端各自的单调时钟，不用跨机器时间戳相减。松键后转录耗时适用于语音自动发送，面板转录后手工编辑再发送的请求计入文字。未收到响应头或直接离线的请求不一定有补报。
- RAG 详情区分 BM25、混合检索、向量或重排降级，记录最终候选、展示给客户端的来源和回答中能识别的显式引用。文档 ID 是对出处去掉首尾空白后计算 SHA-256，取前 8 字节以十六进制表示并加上 `doc_`。没有显式引用不等于没有使用证据。输入 token 的历史与工具分项是估算，SDK 未报告缓存 token 时留空。
- `/v1/traces/stats?hours=24` 在服务端按时间窗和入口、客户端版本汇总，不受最近 200 条列表限制。P95 是 100 ms 分桶的近似值，最高桶包含 300 秒及以上。首字和 ASR 显示各自的有效样本数。
- 默认不保存对话文本到 trace。若部署环境确实需要对话预览，可显式设 `TRACE_CAPTURE_TEXT=1`，详情端会对已知令牌、联系方式和带查询参数的 URL 等脱敏。工具原始参数、录音和截图不进入 trace；独立的会话、反馈和回合回放保留策略不变。
- 客户端点踩后可以打开关联 trace。管理员在详情页可用自己改写的复现问题和正确判定词生成 JSONL 草稿。审核后分配新 ID、补 `tools_any` 和必要的 `answer_all` / `forbid`，加入 `agent.golden.jsonl` 并跑结构校验和单题评测。现有收集者误答已整理为 A31。

## 2026-11-30 RAG 基线

同一份索引包含 4,592 个切片。下表统计检索及重排耗时，向量化、Agent 调用以及 UI 的耗时单独计量。

| 检索方式 | 样本 | Hit@8 | 目标覆盖率@8 | MRR@8 | P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| BM25 | 150 | 86.0% | 87.7% | 0.634 | 1.0 ms |
| 向量 | 150 | 93.3% | 94.9% | 0.702 | 5.0 ms |
| 混合 | 150 | 94.7% | 96.3% | 0.706 | 5.0 ms |
| 混合 + VikingDB 重排 | 150 | 96.7% | 98.4% | 0.784 | 315.8 ms |
| BM25 保留集 | 18 | 94.4% | 94.4% | 0.702 | 1.5 ms |
| 混合 + VikingDB 重排保留集 | 18 | 100.0% | 100.0% | 0.844 | 398.8 ms |

150 道主集题另有文件级标注，BM25 Hit@8 为 90.7%。18 道保留题按文件标注。涉及多个目标的用例需要全部命中才计入 Hit，目标覆盖率计入部分命中。

以下命令从 `server/` 运行。`-cached-only` 让不同检索算法使用已有向量的相同子集。重排选项会请求真实的外部服务。

```powershell
go run ./cmd/eval -mode=bm25
go run ./cmd/eval -mode=vector
go run ./cmd/eval -mode=hybrid
go run ./cmd/eval -mode=hybrid -rerank=viking
go run ./cmd/eval -mode=hybrid -rerank=viking '-dataset=eval/dataset.holdout.jsonl'
```
