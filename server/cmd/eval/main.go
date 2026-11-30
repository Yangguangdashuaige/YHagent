// cmd/eval/main.go
//
// 检索质量离线评测工具（只在开发机运行，不部署）：
//
//	go run ./cmd/eval                                          # 纯向量检索（基线，默认）
//	go run ./cmd/eval -mode=bm25                               # 纯 BM25 关键词检索
//	go run ./cmd/eval -mode=hybrid -tag=hybrid                 # 向量+BM25 RRF 混合检索
//	go run ./cmd/eval -mode=hybrid -rerank=llm -tag=hybrid-llm-rerank    # 混合检索 + LLM 重排
//	go run ./cmd/eval -mode=hybrid -rerank=viking -tag=hybrid-viking-rerank # 混合检索 + VikingDB 重排
//	go run ./cmd/eval "-dataset=eval/dataset.coarse.jsonl"     # 文件级对照口径
//	go run ./cmd/eval -tag=hybrid                              # 给本次报告打标签
//
// 两份独立标注集（同一批 query，粒度不同，用 -dataset 切换）：
//   - eval/dataset.fine.jsonl  切片级（默认，主口径）：expected_chunks 填
//     {source, title_contains} 或 {source, title_exact}，必须命中"该文件里
//     含答案的那一段"才算对，反映答案切片召回。
//   - eval/dataset.coarse.jsonl 文件级（对照口径）：expected 填来源文件名，
//     TopK 任意切片来自该文件即算对，反映来源文档召回。
//   - title_exact 用于顶层摘要片（其 Title 只有文档名，与所有小节面包屑同前缀）。
//   - require_all=true 时按最后一个必需目标首次出现的排名计分；默认任一目标命中即可。
//   - Hit@K：命中排名是否在 TopK；MRR@8：命中排名在前 8 时取倒数，否则为 0。
//   - 结果按总体 / category(物品·公告·机制) / difficulty / qtype 分组；
//   - 报告 JSON 落 eval/reports/，带每条 query 的 TopK 与排名，供 badcase 分析；
//   - query 向量按模型名缓存到 .cache/，迭代检索策略时不重复花 embedding 费用。
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/gob"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"yhagent-server/internal/ai"
	"yhagent-server/internal/config"
	"yhagent-server/internal/knowledge"
)

// Case 标注集一行
type Case struct {
	ID       string `json:"id"`
	Query    string `json:"query"`
	Category string `json:"category"` // item / announce / mechanism
	QType    string `json:"qtype"`    // 按问法分组，例如 lookup / compare / multi_hop
	// Difficulty easy / medium / hard
	Difficulty string `json:"difficulty"`
	// Expected 文件级标注：期望来源文件名。
	Expected []string `json:"expected,omitempty"`
	// ExpectedChunks 切片级标注（新口径）：非空时优先于 Expected
	ExpectedChunks []ExpectedChunk `json:"expected_chunks,omitempty"`
	RequireAll     bool            `json:"require_all,omitempty"`
	// Gold 标准答案要点，预留给端到端答案评测层，本层检索评测不使用
	Gold string `json:"gold,omitempty"`
	Note string `json:"note,omitempty"`
}

// ExpectedChunk 切片级标注目标。两种标题匹配二选一：
//   - title_contains：面包屑包含该小标题（常规用法）；
//   - title_exact：面包屑与该串全等，用于命中文档顶层摘要片
//     （摘要片 Title 只有文档名，而所有小节面包屑都以文档名为前缀，contains 无法区分）。
type ExpectedChunk struct {
	Source        string `json:"source"`
	TitleContains string `json:"title_contains,omitempty"`
	TitleExact    string `json:"title_exact,omitempty"`
	BodyContains  string `json:"body_contains,omitempty"` // 同标题切成多片时，用正文片段进一步定位
}

// granularity 返回该 case 的判定口径
func (c Case) granularity() string {
	if len(c.ExpectedChunks) > 0 {
		return "chunk"
	}
	return "file"
}

// queryCache query 向量缓存（模型变更后自动作废）
type queryCache struct {
	Model string
	Vecs  map[string][]float32
}

// caseResult 单条评测明细
type caseResult struct {
	ID             string          `json:"id"`
	Query          string          `json:"query"`
	Category       string          `json:"category"`
	QType          string          `json:"qtype"`
	Difficulty     string          `json:"difficulty"`
	Granularity    string          `json:"granularity"`         // file / chunk
	Rank           int             `json:"rank"`                // 首次满足命中条件的排名，0 表示未命中
	HitTitle       string          `json:"hit_title,omitempty"` // 命中切片的面包屑标题（切片级口径）
	TopK           []topEntry      `json:"top_k"`
	Expected       []string        `json:"expected,omitempty"`
	ExpectedChunks []ExpectedChunk `json:"expected_chunks,omitempty"`
	RequireAll     bool            `json:"require_all,omitempty"`
	TargetRecall8  float64         `json:"target_recall@8"`
}

type topEntry struct {
	Source string  `json:"source"`
	Title  string  `json:"title"`
	Score  float32 `json:"score"`
}

// metrics 一组样本的聚合指标
type metrics struct {
	N             int     `json:"n"`
	HitAt1        float64 `json:"hit@1"`
	HitAt3        float64 `json:"hit@3"`
	HitAt5        float64 `json:"hit@5"`
	HitAt8        float64 `json:"hit@8"`
	MRR8          float64 `json:"mrr@8"`
	TargetRecall8 float64 `json:"target_recall@8"`
}

// report 落盘报告
type report struct {
	Tag           string             `json:"tag"`
	Mode          string             `json:"mode"`         // vector / bm25 / hybrid
	Rerank        string             `json:"rerank"`       // none / llm:xxx / viking:xxx
	RerankDepth   int                `json:"rerank_depth"` // 进入重排的候选深度（0=未重排）
	RerankFails   int                `json:"rerank_fails"` // 重排调用失败（保留原序）的条数
	EvaluatedFrom int                `json:"evaluated_from"`
	P50MS         float64            `json:"p50_ms"`
	P95MS         float64            `json:"p95_ms"`
	Time          string             `json:"time"`
	Model         string             `json:"model"`
	Dimension     int                `json:"dimension"`
	ChunkCount    int                `json:"chunk_count"`
	K             int                `json:"k"`
	Overall       map[string]metrics `json:"overall"` // key: all / file / chunk，一眼对比两种口径
	ByCategory    map[string]metrics `json:"by_category"`
	ByDifficulty  map[string]metrics `json:"by_difficulty"`
	ByQType       map[string]metrics `json:"by_qtype"`
	Cases         []caseResult       `json:"cases"`
}

func main() {
	dataset := flag.String("dataset", "eval/dataset.fine.jsonl", "标注测试集 JSONL（fine=切片级，coarse=文件级）")
	indexPath := flag.String("index", "data/index.gob", "向量索引 gob")
	k := flag.Int("k", 8, "评测 TopK（Hit@1/3/5/8 固定计算，此值影响报告中 TopK 明细条数）")
	tag := flag.String("tag", "baseline", "报告标签：baseline / hybrid / rerank …")
	cachePath := flag.String("qcache", ".cache/eval_queries.gob", "query 向量缓存文件")
	mode := flag.String("mode", "vector", "检索模式：vector=纯向量(基线) / bm25=纯关键词 / hybrid=向量+BM25 RRF融合")
	rerankMode := flag.String("rerank", "none", "重排模式：none=不重排 / llm=豆包LLM重排(关思考) / viking=VikingDB专用重排模型(需VOLC_AK/SK)")
	rdepth := flag.Int("rdepth", 30, "进入重排的候选深度（检索阶段先取该数量候选，重排后再截断到 -k）")
	cachedOnly := flag.Bool("cached-only", false, "只评测已有合法向量缓存的题目，BM25 同样使用该子集")
	reportDir := flag.String("report-dir", "eval/reports", "报告目录，可指向本地临时目录")
	limit := flag.Int("limit", 0, "只评测前 N 条（0 表示全部）；用于小样本重排实测")
	flag.Parse()
	if *k < 1 || *rdepth < 1 {
		log.Fatal("-k 和 -rdepth 必须大于 0")
	}
	// 报告可只展示前 k 项，但固定指标至少需要检索前 8 项。
	rankDepth := max(*k, 8)
	reorderDepth := max(*rdepth, rankDepth)

	switch *mode {
	case "vector", "bm25", "hybrid":
	default:
		log.Fatalf("未知检索模式 %q（可选 vector / bm25 / hybrid）", *mode)
	}
	switch *rerankMode {
	case "none", "llm", "viking":
	default:
		log.Fatalf("未知重排模式 %q（可选 none / llm / viking）", *rerankMode)
	}

	if err := config.Load(); err != nil {
		log.Fatalf("配置加载失败: %v", err)
	}

	// 0. 构造重排器（rerank=none 时为 nil，检索流程与原版完全一致）
	var reranker ai.Reranker
	switch *rerankMode {
	case "llm":
		reranker = ai.NewLLMReranker(ai.NewSeedClient())
		if reranker == nil {
			log.Fatal("LLM 重排需要 ARK_RERANK_LLM_MODEL（方舟模型名或 ep- 接入点，需已开通），请配置 server/.env")
		}
		log.Printf("[eval] LLM 重排已启用：%s", reranker.Name())
	case "viking":
		v := ai.NewVikingReranker()
		if v == nil {
			log.Fatal("VikingDB 重排需要 VOLC_ACCESSKEY / VOLC_SECRETKEY（火山控制台 IAM 访问密钥），请配置 server/.env")
		}
		reranker = v
		log.Printf("[eval] VikingDB 重排已启用：%s @ %s", reranker.Name(), config.AppConfig.VikingHost)
	}
	rerankFails := 0

	// 1. 加载标注集
	cases, err := loadCases(*dataset)
	if err != nil {
		log.Fatalf("读取标注集失败: %v", err)
	}
	log.Printf("[eval] 标注集 %d 条（%s）", len(cases), *dataset)

	// 2. 加载向量索引
	raw, err := os.ReadFile(*indexPath)
	if err != nil {
		log.Fatalf("读取索引失败: %v（先跑 go run ./cmd/indexer）", err)
	}
	store, err := knowledge.DecodeGOB(raw)
	if err != nil {
		log.Fatalf("解析索引失败: %v", err)
	}
	log.Printf("[eval] 索引加载：%d 切片、%d 维、模型 %s", store.ChunkCount, store.Dimension, store.Model)

	// 3. query 向量化（走缓存，缺失的批量请求）；bm25 纯关键词模式跳过
	cache := loadQueryCache(*cachePath, store.Model)
	fullSize := len(cases)
	if *cachedOnly {
		kept := cases[:0]
		for _, c := range cases {
			if len(cache.Vecs[c.Query]) == store.Dimension && store.Dimension > 0 {
				kept = append(kept, c)
			}
		}
		cases = kept
		if len(cases) == 0 {
			log.Fatal("没有与索引模型及维度匹配的缓存查询")
		}
		log.Printf("[eval] 离线同题子集 %d/%d", len(cases), fullSize)
	}
	if *limit > 0 && *limit < len(cases) {
		cases = cases[:*limit]
	}
	if *mode != "bm25" && !*cachedOnly {
		var missing []Case
		for _, c := range cases {
			if len(cache.Vecs[c.Query]) != store.Dimension {
				missing = append(missing, c)
			}
		}
		if len(missing) > 0 {
			if config.AppConfig.DoubaoAPIKey == "" || config.AppConfig.DoubaoEmbeddingModel != store.Model {
				log.Fatal("缺少与索引一致的 ARK 向量化配置；可使用 -cached-only")
			}
			client := ai.NewSeedClient()
			log.Printf("[eval] %d 条 query 未命中缓存，批量向量化中…", len(missing))
			texts := make([]string, len(missing))
			for i, c := range missing {
				texts[i] = c.Query
			}
			for start := 0; start < len(texts); start += 16 {
				end := min(start+16, len(texts))
				ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
				vecs, err := client.CreateEmbedding(ctx, texts[start:end])
				cancel()
				if err != nil {
					log.Fatalf("query 向量化失败: %v", err)
				}
				for j, v := range vecs {
					cache.Vecs[texts[start+j]] = v
				}
				log.Printf("[eval] 已向量化 %d/%d query", end, len(texts))
			}
			saveQueryCache(*cachePath, cache)
		}
	}

	// 4. 逐条检索 + 判定（三种模式共用同一套判定口径）
	var bmIdx *knowledge.BM25Index
	if *mode == "bm25" {
		bmIdx = knowledge.BuildBM25Index(store.Chunks)
		log.Printf("[eval] BM25 倒排索引构建完成（%d 切片）", store.ChunkCount)
	}
	results := make([]caseResult, 0, len(cases))
	timings := make([]time.Duration, 0, len(cases))
	for qi, c := range cases {
		started := time.Now()
		// 重排模式下先取 rdepth 个候选，重排后再截断到 k
		depth := rankDepth
		if reranker != nil {
			depth = reorderDepth
		}
		var hits []knowledge.Hit
		switch *mode {
		case "bm25":
			hits = bmIdx.Search(c.Query, depth)
		case "hybrid":
			hits = store.SearchHybrid(knowledge.Vec32(cache.Vecs[c.Query]), c.Query, depth)
		default:
			hits = store.Search(knowledge.Vec32(cache.Vecs[c.Query]), depth)
		}
		if reranker != nil && len(hits) > 0 {
			docs := make([]ai.RerankDoc, len(hits))
			for i, h := range hits {
				docs[i] = ai.RerankDoc{Title: h.Chunk.Title, Content: h.Chunk.Content}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			scores, err := reranker.Rerank(ctx, c.Query, docs)
			cancel()
			if err != nil || len(scores) != len(hits) {
				rerankFails++
				log.Printf("[eval] %s 重排失败（保留原序）: %v", c.ID, err)
			} else {
				reordered := make([]knowledge.Hit, len(hits))
				for pos, i := range ai.SortDocsByScore(scores) {
					h := hits[i]
					h.Score = float32(scores[i]) // 分数语义切换为重排分（报告 TopK 中可识别）
					reordered[pos] = h
				}
				hits = reordered
			}
			hits = hits[:min(rankDepth, len(hits))]
		}
		if reranker != nil && (qi+1)%25 == 0 {
			log.Printf("[eval] 重排进度 %d/%d（失败 %d）", qi+1, len(cases), rerankFails)
		}
		timings = append(timings, time.Since(started))
		rank, hitTitle := expectedRank(c, hits)
		recall := targetRecall(c, hits[:min(8, len(hits))])
		shown := hits[:min(*k, len(hits))]
		entries := make([]topEntry, 0, len(shown))
		for _, h := range shown {
			entries = append(entries, topEntry{
				Source: h.Chunk.Source,
				Title:  h.Chunk.Title,
				Score:  float32(int(h.Score*1000+0.5)) / 1000,
			})
		}
		results = append(results, caseResult{
			ID: c.ID, Query: c.Query, Category: c.Category, QType: c.QType,
			Difficulty: c.Difficulty, Granularity: c.granularity(),
			Rank: rank, HitTitle: hitTitle, TopK: entries, TargetRecall8: recall,
			Expected: c.Expected, ExpectedChunks: c.ExpectedChunks, RequireAll: c.RequireAll,
		})
	}

	// 5. 汇总 + 落盘 + 打印
	rep := buildReport(*tag, *mode, store, *k, results)
	sort.Slice(timings, func(i, j int) bool { return timings[i] < timings[j] })
	rep.EvaluatedFrom = fullSize
	if len(timings) != 0 {
		rep.P50MS = float64(timings[(len(timings)*50-1)/100]) / float64(time.Millisecond)
		rep.P95MS = float64(timings[(len(timings)*95-1)/100]) / float64(time.Millisecond)
	}
	if reranker != nil {
		rep.Rerank = reranker.Name()
		rep.RerankDepth = reorderDepth
		rep.RerankFails = rerankFails
	}
	writeReport(rep, *reportDir)
	printReport(rep)
}

func targetRecall(c Case, hits []knowledge.Hit) float64 {
	var covered, total int
	if len(c.ExpectedChunks) > 0 {
		total = len(c.ExpectedChunks)
		for _, target := range c.ExpectedChunks {
			for _, hit := range hits {
				if target.matches(hit.Chunk) {
					covered++
					break
				}
			}
		}
	} else {
		total = len(c.Expected)
		for _, target := range c.Expected {
			for _, hit := range hits {
				if target == hit.Chunk.Source {
					covered++
					break
				}
			}
		}
	}
	if total == 0 {
		return 0
	}
	return float64(covered) / float64(total)
}

func (e ExpectedChunk) matches(ch knowledge.Chunk) bool {
	if ch.Source != e.Source {
		return false
	}
	if e.TitleExact != "" && ch.Title != e.TitleExact {
		return false
	}
	if e.TitleContains != "" && !strings.Contains(ch.Title, e.TitleContains) {
		return false
	}
	body := strings.TrimPrefix(ch.Content, "【"+ch.Title+"】\n")
	return strings.Contains(body, e.BodyContains)
}

func expectedRank(c Case, hits []knowledge.Hit) (int, string) {
	targets := c.ExpectedChunks
	if len(targets) == 0 {
		for _, source := range c.Expected {
			targets = append(targets, ExpectedChunk{Source: source})
		}
	}
	matched := make([]bool, len(targets))
	remaining := len(targets)
	for i, h := range hits {
		for j, target := range targets {
			if matched[j] || !target.matches(h.Chunk) {
				continue
			}
			matched[j] = true
			remaining--
			if !c.RequireAll || remaining == 0 {
				return i + 1, h.Chunk.Title
			}
		}
	}
	return 0, ""
}

func loadCases(path string) ([]Case, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []Case
	ids := map[string]bool{}
	queries := map[string]bool{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 || line[0] == '#' {
			continue
		}
		var c Case
		if err := json.Unmarshal(line, &c); err != nil {
			return nil, fmt.Errorf("第%d行 JSON 错误: %w", lineNo, err)
		}
		query := strings.ToLower(strings.Join(strings.Fields(c.Query), ""))
		if strings.TrimSpace(c.ID) == "" || query == "" || ids[c.ID] || queries[query] {
			return nil, fmt.Errorf("第%d行 %s 的 ID 或问题为空或重复", lineNo, c.ID)
		}
		ids[c.ID], queries[query] = true, true
		if len(c.Expected) == 0 && len(c.ExpectedChunks) == 0 {
			return nil, fmt.Errorf("第%d行 %s 缺少 expected 或 expected_chunks", lineNo, c.ID)
		}
		for i, ec := range c.ExpectedChunks {
			if ec.Source == "" || (ec.TitleContains == "") == (ec.TitleExact == "") {
				return nil, fmt.Errorf("第%d行 %s expected_chunks[%d] 需要 source 和一种标题匹配", lineNo, c.ID, i)
			}
		}
		out = append(out, c)
	}
	return out, sc.Err()
}

func loadQueryCache(path, model string) *queryCache {
	c := &queryCache{Model: model, Vecs: map[string][]float32{}}
	data, err := os.ReadFile(path)
	if err != nil {
		return c
	}
	var saved queryCache
	if err := gob.NewDecoder(bytes.NewReader(data)).Decode(&saved); err != nil || saved.Model != model {
		log.Printf("[eval] query 缓存模型不符或损坏，重新建立")
		return c
	}
	log.Printf("[eval] 载入 %d 条已缓存 query 向量", len(saved.Vecs))
	return &saved
}

func saveQueryCache(path string, c *queryCache) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		log.Printf("[eval] 缓存目录创建失败: %v", err)
		return
	}
	var buf bytes.Buffer
	if err := gob.NewEncoder(&buf).Encode(c); err != nil {
		log.Printf("[eval] 缓存编码失败: %v", err)
		return
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		log.Printf("[eval] 缓存写入失败: %v", err)
	}
}

func buildReport(tag, mode string, store *knowledge.Store, k int, results []caseResult) *report {
	rep := &report{
		Tag: tag, Mode: mode, Time: time.Now().Format("2006-01-02 15:04:05"),
		Model: store.Model, Dimension: store.Dimension, ChunkCount: store.ChunkCount,
		K: k, Cases: results,
		Overall:    map[string]metrics{},
		ByCategory: map[string]metrics{}, ByDifficulty: map[string]metrics{}, ByQType: map[string]metrics{},
	}
	rep.Overall["all"] = aggregate(results, func(c caseResult) bool { return true })
	rep.Overall["file"] = aggregate(results, func(c caseResult) bool { return c.Granularity == "file" })
	rep.Overall["chunk"] = aggregate(results, func(c caseResult) bool { return c.Granularity == "chunk" })
	rep.Overall["all_targets"] = aggregate(results, func(c caseResult) bool { return c.RequireAll })
	for _, key := range []string{"item", "announce", "mechanism"} {
		rep.ByCategory[key] = aggregate(results, func(c caseResult) bool { return c.Category == key })
	}
	for _, key := range []string{"easy", "medium", "hard"} {
		rep.ByDifficulty[key] = aggregate(results, func(c caseResult) bool { return c.Difficulty == key })
	}
	qtypes := map[string]bool{}
	for _, r := range results {
		qtypes[r.QType] = true
	}
	for qt := range qtypes {
		rep.ByQType[qt] = aggregate(results, func(c caseResult) bool { return c.QType == qt })
	}
	return rep
}

// aggregate 计算一组样本的 Hit@1/3/5/8 与 MRR@8
func aggregate(results []caseResult, pick func(caseResult) bool) metrics {
	var m metrics
	for _, r := range results {
		if !pick(r) {
			continue
		}
		m.N++
		m.TargetRecall8 += r.TargetRecall8
		if r.Rank > 0 && r.Rank <= 1 {
			m.HitAt1++
		}
		if r.Rank > 0 && r.Rank <= 3 {
			m.HitAt3++
		}
		if r.Rank > 0 && r.Rank <= 5 {
			m.HitAt5++
		}
		if r.Rank > 0 && r.Rank <= 8 {
			m.HitAt8++
		}
		if r.Rank > 0 && r.Rank <= 8 {
			m.MRR8 += 1.0 / float64(r.Rank)
		}
	}
	if m.N == 0 {
		return m
	}
	m.HitAt1 /= float64(m.N)
	m.HitAt3 /= float64(m.N)
	m.HitAt5 /= float64(m.N)
	m.HitAt8 /= float64(m.N)
	m.MRR8 /= float64(m.N)
	m.TargetRecall8 /= float64(m.N)
	return m
}

func writeReport(rep *report, dir string) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Printf("[eval] 报告目录创建失败: %v", err)
		return
	}
	name := fmt.Sprintf("%s-%s.json", rep.Tag, time.Now().Format("20060102-150405"))
	data, _ := json.MarshalIndent(rep, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
		log.Printf("[eval] 报告写入失败: %v", err)
		return
	}
	log.Printf("[eval] 完整报告（含 badcase TopK）：%s", filepath.Join(dir, name))
}

func printReport(rep *report) {
	fmt.Println()
	fmt.Printf("================ 检索评测报告 [%s] ================\n", rep.Tag)
	fmt.Printf("时间 %s | 模式 %s", rep.Time, rep.Mode)
	if rep.Rerank != "" && rep.Rerank != "none" {
		fmt.Printf(" + 重排 %s(深度%d, 失败%d)", rep.Rerank, rep.RerankDepth, rep.RerankFails)
	}
	fmt.Printf(" | 模型 %s | 索引 %d 片 / %d 维 | 样本 %d\n",
		rep.Model, rep.ChunkCount, rep.Dimension, rep.Overall["all"].N)
	printMetrics("总体(all)   ", rep.Overall["all"])
	if rep.Overall["chunk"].N > 0 {
		printMetrics("  切片级标注 ", rep.Overall["chunk"])
	}
	if rep.Overall["file"].N > 0 {
		printMetrics("  文件级标注 ", rep.Overall["file"])
	}
	if rep.Overall["all_targets"].N > 0 {
		printMetrics("  全目标题     ", rep.Overall["all_targets"])
	}
	fmt.Println("--- 按类目 ---")
	keys := make([]string, 0, len(rep.ByCategory))
	for k := range rep.ByCategory {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		printMetrics("  "+pad(k, 10), rep.ByCategory[k])
	}
	fmt.Println("--- 按难度 ---")
	for _, k := range []string{"easy", "medium", "hard"} {
		if m, ok := rep.ByDifficulty[k]; ok {
			printMetrics("  "+pad(k, 10), m)
		}
	}
	fmt.Println("--- 按问法 ---")
	keys = keys[:0]
	for k := range rep.ByQType {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		printMetrics("  "+pad(k, 10), rep.ByQType[k])
	}

	// badcase：Top5 未命中的逐条列出，直接指导下一轮优化
	fmt.Println("--- Badcase（Hit@5 未命中 / 排名靠后）---")
	bad := 0
	for _, c := range rep.Cases {
		if c.Rank == 0 || c.Rank > 5 {
			bad++
			top := ""
			for i, t := range c.TopK {
				if i >= 3 {
					break
				}
				top += fmt.Sprintf("  #%d %s | %s(%.3f)\n", i+1, truncate(t.Title, 60), t.Source, t.Score)
			}
			mark := "未命中"
			if c.Rank > 5 {
				mark = fmt.Sprintf("rank=%d", c.Rank)
			}
			fmt.Printf("[%s] %s（%s/%s/%s/%s）[%s]\n期望: %s\nTop3:\n%s",
				c.ID, c.Query, c.Category, c.QType, c.Difficulty, c.Granularity, mark,
				describeExpected(c), top)
		}
	}
	if bad == 0 {
		fmt.Println("无 ✅")
	}
}

func printMetrics(name string, m metrics) {
	fmt.Printf("%s n=%-3d Hit@1=%5.1f%% Hit@3=%5.1f%% Hit@5=%5.1f%% Hit@8=%5.1f%% MRR@8=%.3f\n",
		name, m.N, m.HitAt1*100, m.HitAt3*100, m.HitAt5*100, m.HitAt8*100, m.MRR8)
}

func pad(s string, n int) string {
	for len([]rune(s)) < n {
		s += " "
	}
	return s
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// describeExpected 把一条 case 的期望目标格式化成可读串，用于 badcase 输出
func describeExpected(c caseResult) string {
	separator := " 或 "
	if c.RequireAll {
		separator = " 且 "
	}
	if len(c.ExpectedChunks) > 0 {
		parts := make([]string, len(c.ExpectedChunks))
		for i, ec := range c.ExpectedChunks {
			title := ec.TitleContains
			if ec.TitleExact != "" {
				title = "=" + ec.TitleExact
			}
			parts[i] = fmt.Sprintf("%s > 「%s」", ec.Source, title)
			if ec.BodyContains != "" {
				parts[i] += " 正文含「" + ec.BodyContains + "」"
			}
		}
		return "切片 " + strings.Join(parts, separator)
	}
	return "文件 " + strings.Join(c.Expected, separator)
}
