// internal/knowledge/tool.go
//
// 把静态知识库包装成 Agent 的第 24 个工具 search_knowledge。
// 模型自行判断"攻略/技巧/机制/配装/任务流程"类问题时调用本工具；
// 实时价格、库存、密码等动态数据仍走 delta_* 工具。
package knowledge

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"regexp"
	"strings"
	"sync"
	"time"

	"yhagent-server/internal/ai"
	"yhagent-server/internal/trace"
)

// Embedder 文本向量化能力（由 ai.SeedClient 实现，避免本包直接依赖豆包 SDK）
type Embedder interface {
	CreateEmbedding(ctx context.Context, texts []string) ([][]float32, error)
}

const (
	defaultTopK = 5
	maxTopK     = 8
	// 单条检索结果回传给模型的正文长度上限（切片本身约600字，这里再兜一道）
	maxResultRunes = 900
	// 重排参数：检索阶段先取 rerankDepth 个候选交给重排器，再截断到 top_k；
	// 超时/失败回退 RRF 原序（eval 实测深度 30 时目标召回 100%）
	rerankDepth   = 30
	rerankTimeout = 8 * time.Second
	// 重排熔断：连续失败 3 次后熔断 10 分钟（跳过重排直接 RRF 序）。
	// 典型场景是免费额度到期/服务故障——不熔断的话每次检索都要白等
	// 8s 超时才回退，P99 延迟翻倍；熔断期内自动走"关闭重排"路径
	rerankBreakerThreshold = 3
	rerankBreakerCooldown  = 10 * time.Minute
)

var seasonNumber = regexp.MustCompile(`(?i)^S[1-9][0-9]?$`)

// rerankBreaker 重排服务熔断器（进程级，包内单实例即可——重排服务全局唯一）
type rerankBreaker struct {
	mu      sync.Mutex
	fails   int       // 连续失败计数（成功即清零）
	openTil time.Time // 熔断截止时间；now 在 openTil 之前 = 熔断中
}

func (b *rerankBreaker) allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return time.Now().After(b.openTil)
}

func (b *rerankBreaker) recordSuccess() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.fails = 0
}

func (b *rerankBreaker) recordFailure() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.fails++
	if b.fails >= rerankBreakerThreshold {
		b.openTil = time.Now().Add(rerankBreakerCooldown)
		log.Printf("[knowledge] 重排连续失败 %d 次，熔断 %s（期间直接走 RRF 原序）", b.fails, rerankBreakerCooldown)
	}
}

var breaker rerankBreaker

// RegisterTool 向工具注册中心注册知识库检索工具。reranker 可为 nil（不重排）
func RegisterTool(reg *ai.Registry, store Searcher, embedder Embedder, reranker ai.Reranker) {
	reg.Register(NewSearchTool(store, embedder, reranker))
}

func RegisterWithEmbeddingStatus(reg *ai.Registry, store Searcher, embedder Embedder, reranker ai.Reranker, status string) {
	reg.Register(newSearchTool(store, embedder, reranker, status))
}

// NewSearchTool 构造 search_knowledge 函数工具。store 可以是只读主索引 *Store，
// 也可以是合并了运行时补充库的 *ExtraStore；reranker 非 nil 时检索结果经重排。
func NewSearchTool(store Searcher, embedder Embedder, reranker ai.Reranker) *ai.FunctionTool {
	return newSearchTool(store, embedder, reranker, "disabled")
}

func newSearchTool(store Searcher, embedder Embedder, reranker ai.Reranker, status string) *ai.FunctionTool {
	return ai.NewFunctionTool(
		"search_knowledge",
		"搜索《三角洲行动》静态攻略知识库，包含人工整理的玩法机制、武器使用技巧、"+
			"地图攻略、配装推荐、任务流程、新手教程以及管理员确认收录的联网资料。"+
			"当用户询问某事物是什么、某道具/收藏品怎么获得、怎么玩、技巧、机制、打法、配装、任务攻略等问题时，"+
			"必须先调用本工具核实，不要直接用现实世界常识回答游戏内名词；"+
			"实时价格、市场行情、地图密码、库存等动态数据请使用 delta_* 工具。",
		map[string]any{
			"query":          ai.StrProp("用户的问题或检索关键词，尽量保留原始语义，例如「M14怎么压枪」、「烽火地带带什么装备」"),
			"top_k":          ai.IntProp("可选，返回资料条数，默认5，最大8"),
			"season":         ai.StrProp("明确问某一赛季时填写（例如 S12）"),
			"mode":           ai.EnumProp("只在明确指定玩法时筛选", "烽火地带", "全面战场", "黑鹰坠落"),
			"updated_since":  ai.StrProp("可选，只匹配此日期之后的资料（YYYY-MM-DD，含当天）"),
			"required_terms": map[string]any{"type": "array", "maxItems": 8, "items": map[string]any{"type": "string"}, "description": "必须核实的道具、型号和专有名词，保留用户原话"},
		},
		[]string{"query"},
		func(ctx context.Context, rawArgs json.RawMessage) (any, error) {
			var args struct {
				Query string `json:"query"`
				TopK  int    `json:"top_k"`
				evidenceFilter
			}
			if err := json.Unmarshal(rawArgs, &args); err != nil {
				return nil, fmt.Errorf("参数格式错误: %w", err)
			}
			args.Query = strings.TrimSpace(args.Query)
			if args.Query == "" {
				return nil, fmt.Errorf("query 不能为空")
			}
			if args.Season != "" && !seasonNumber.MatchString(args.Season) {
				return nil, fmt.Errorf("season 格式无效（例如 S12）")
			}
			if args.UpdatedSince != "" {
				if _, err := time.Parse(time.DateOnly, args.UpdatedSince); err != nil {
					return nil, fmt.Errorf("updated_since 需要 YYYY-MM-DD")
				}
			}
			k := args.TopK
			if k <= 0 {
				k = defaultTopK
			}
			if k > maxTopK {
				k = maxTopK
			}

			start := time.Now()
			span := trace.FromContext(ctx)
			diag := trace.Retrieval{Mode: "bm25", Embedding: status, Rerank: "disabled"}
			defer func() { span.Search(start, diag) }()
			var queryVec Vec32
			if embedder != nil {
				embedStart := time.Now()
				vecs, err := embedder.CreateEmbedding(ctx, []string{args.Query})
				diag.EmbeddingMS = time.Since(embedStart).Milliseconds()
				diag.Embedding = "invalid_vector"
				if err != nil {
					diag.Embedding = "upstream_error"
				}
				if err == nil && len(vecs) == 1 {
					queryVec = Vec32(vecs[0])
				}
				if store, ok := store.(interface{ VectorDimension() int }); ok && !validQueryVector(queryVec, store.VectorDimension()) {
					queryVec = nil
				}
				if queryVec == nil {
					// 向量化失败降级纯 BM25 检索（关键词通道不依赖向量服务）：
					// 混合检索架构天然提供了这条逃生通道，Embedding API 抖动时
					// 检索可用性不受影响，只是丢失语义泛化能力
					log.Printf("[knowledge] 查询向量无效，降级纯 BM25 检索（%v）", err)
				} else {
					diag.Mode, diag.Embedding = "hybrid", "ok"
				}
			}

			// 向量 + BM25 双通道 RRF 混合检索（数字类查询 BM25 等权，
			// 纯语义查询降权纠偏，见 store.go SearchHybrid）。
			// 启用重排且未熔断时先取 rerankDepth 个候选，重排后截断到 k；
			// 熔断期内（连续失败/额度到期）直接跳过重排走 RRF 原序
			depth := k
			rerankOn := reranker != nil && breaker.allow()
			if reranker != nil {
				diag.Rerank = "circuit_open"
			}
			if rerankOn {
				depth = rerankDepth
				diag.Rerank = "no_candidates"
			}
			terms := requiredTerms(args.Query, args.RequiredTerms)
			if len(terms) > 0 || args.Season != "" || args.Mode != "" || args.UpdatedSince != "" {
				depth = hybridDepth
			}
			searchStart := time.Now()
			hits := store.SearchHybrid(queryVec, args.Query, depth)
			filtered := hits[:0]
			for _, hit := range hits {
				if !args.matches(chunkEvidence(hit.Chunk)) {
					continue
				}
				if len(terms) > 0 {
					matched := false
					for _, term := range terms {
						if coversTerm(hit.Chunk.Title+" "+hit.Chunk.Source+" "+hit.Chunk.Content, term) {
							matched = true
							break
						}
					}
					if !matched {
						continue
					}
				}
				filtered = append(filtered, hit)
			}
			hits = filtered
			diag.SearchMS = time.Since(searchStart).Milliseconds()
			if rerankOn && len(hits) > 0 {
				if len(hits) > rerankDepth {
					hits = hits[:rerankDepth]
				}
				docs := make([]ai.RerankDoc, len(hits))
				for i, h := range hits {
					docs[i] = ai.RerankDoc{Title: h.Chunk.Title, Content: h.Chunk.Content}
				}
				rctx, cancel := context.WithTimeout(ctx, rerankTimeout)
				rerankStart := time.Now()
				scores, err := reranker.Rerank(rctx, args.Query, docs)
				diag.RerankMS = time.Since(rerankStart).Milliseconds()
				timedOut := rctx.Err() == context.DeadlineExceeded
				cancel()
				if err != nil {
					diag.Rerank = "upstream_error"
					if timedOut {
						diag.Rerank = "timeout"
					}
					// 回退 RRF 原序，检索可用性不受重排服务影响；累计失败供熔断判定
					log.Printf("[knowledge] 重排失败（%s），回退混合检索原序: %v", reranker.Name(), err)
					breaker.recordFailure()
				} else if len(scores) != len(hits) {
					diag.Rerank = "invalid_scores"
					log.Printf("[knowledge] 重排返回 %d 分数与 %d 候选不一致，回退原序", len(scores), len(hits))
					breaker.recordFailure()
				} else {
					diag.Rerank = "ok"
					breaker.recordSuccess()
					reordered := make([]Hit, len(hits))
					for pos, i := range ai.SortDocsByScore(scores) {
						h := hits[i]
						h.Score = float32(scores[i]) // 相关度展示切到重排分（相对分逻辑不变）
						reordered[pos] = h
					}
					hits = reordered
				}
			}
			if len(hits) > k {
				hits = hits[:k]
			}
			missing := make([]string, 0)
			for _, term := range terms {
				found := false
				for _, hit := range hits {
					if coversTerm(hit.Chunk.Title+" "+hit.Chunk.Source+" "+hit.Chunk.Content, term) {
						found = true
						break
					}
				}
				if !found {
					missing = append(missing, term)
				}
			}
			results := make([]map[string]any, 0, len(hits))
			diag.Missing, diag.Evidence = len(missing), "candidate"
			if len(hits) == 0 || len(missing) > 0 {
				diag.Evidence = "insufficient"
			}
			for i, h := range hits {
				content := truncate(h.Chunk.Content, maxResultRunes)
				citation := chunkEvidence(h.Chunk)
				docID := trace.DocumentID(h.Chunk.Source)
				diag.Matches = append(diag.Matches, docID)
				span.Candidate(docID, h.Chunk.Source, citation.URL)
				if i < 4 {
					diag.Exposed = append(diag.Exposed, docID)
					ai.EmitEvidence(ctx, citation)
				}
				// 分数量纲随检索/重排路径不同（余弦 / RRF 名次 / 重排分），统一换算成
				// 相对第一名的归一化相关度；重排垫底负分或全零分时钳到 [0,1] 防异常显示
				rel := float32(0)
				if hits[0].Score > 0 && h.Score > 0 {
					rel = h.Score / hits[0].Score
					if rel > 1 {
						rel = 1
					}
				}
				results = append(results, map[string]any{
					"序号":    i + 1,
					"标题":    h.Chunk.Title,
					"出处":    h.Chunk.Source,
					"相关度":   roundScore(rel),
					"内容":    content,
					"来源元数据": citation,
				})
			}

			if len(results) == 0 {
				return map[string]any{
					"query":           args.Query,
					"evidence_status": "insufficient",
					"missing_terms":   missing,
					"提示": "本地知识库没有检索到相关资料。若问题涉及近期活动、新版本内容或道具/收藏品获取，" +
						"请调用 web_search 联网核实；否则如实说明资料不足，不要用现实世界常识替游戏内容下结论。",
				}, nil
			}
			if len(missing) != 0 {
				return map[string]any{"query": args.Query, "evidence_status": "insufficient", "missing_terms": missing, "资料": results,
					"提示": "资料只覆盖了部分实体。请联网核实缺失项；仍缺乏证据时明确说哪些内容未知。"}, nil
			}
			return map[string]any{
				"query":           args.Query,
				"evidence_status": "candidate",
				"提示": "以下是知识库中与问题最相关的资料，请优先依据这些资料回答中文提问；" +
					"若资料之间矛盾或与问题无关，请说明知识库资料不足，不要编造；" +
					"资料同时命中同一主题的不同时期版本时，以「出处」文件名中日期最新的为准并在回答中注明；" +
					"资料中的数值调整（武器平衡等）是相对当时版本的增量改动，只能转述改动本身，" +
					"不要自行跨赛季叠加或抵销计算当前值。",
				"资料": results,
			}, nil
		},
	)
}

func truncate(s string, n int) string {
	runes := []rune(s)
	if len(runes) <= n {
		return s
	}
	return string(runes[:n]) + "……(截断)"
}

// roundScore 相关度保留三位小数，模型侧可读性更好
func roundScore(v float32) float32 {
	return float32(int(v*1000+0.5)) / 1000
}
