# 测试与评测

GitHub Actions 在 PR 和分支推送时运行 Go 测试、并发检测、Electron 单元测试、Go 与 Electron 的回合回归和服务就绪检查。手动触发同一工作流可生成 Windows 安装包并校验包内热键及离线语音。完整的真实模型评测需要配置上游服务凭据。

| 验证 | 命令 | 覆盖 |
| --- | --- | --- |
| Go 与跨端回归 | `cd server && go test ./...` | Electron 适配器、SSE、历史、知识检索、动作和截图回执、澄清、取消、断线回放、配装、反馈和账号归属 |
| Windows 客户端 | `cd desktop-app && npm test` | 输入去抖、取消、流式回复、语音预览、热键绑定、拖拽驻停、多屏气泡位置 |
| Windows 安装包 | `cd desktop-app && npm run dist:win && npm run smoke:win` | 安装包、热键接口、原生模块和包内 ASR/TTS |
| 服务就绪 | `bash deploy/smoke.sh` | 启动临时服务并检查就绪、回放配置和无令牌拒绝 |
| Agent 题库校验 | `node desktop-app/scripts/evaluate-agent.mjs --validate` | 30 道问答和多轮用例的结构 |
| Agent 真实评测 | `node desktop-app/scripts/evaluate-agent.mjs` | 配置 `YHAGENT_BASE_URL` 和 `YHAGENT_TOKEN` 后检查工具、回答要点、用量和延迟。添加用例编号可单独运行 |

Windows 冒烟通过合成语音验证包内的识别器，无需访问麦克风。物理按键、录音权限、游戏全屏和多显示器切换仍需在实际桌面验收。

配件回归在本机存在同步产物时使用该数据，干净检出时使用仓库中的固定测试数据。两者执行同一组导轨装配与求解断言。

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
