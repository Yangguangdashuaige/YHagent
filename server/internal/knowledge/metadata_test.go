package knowledge

import (
	"context"
	"encoding/json"
	"math"
	"testing"

	"yhagent-server/internal/ai"
)

func TestSearchEvidenceSupportsVersionFiltersAndAbstention(t *testing.T) {
	store := &Store{Chunks: []Chunk{
		{ID: 1, Source: "官方公告-20260101-S11-烽火地带.md", Title: "S11 烽火地带 M14", Content: "M14 的历史说明"},
		{ID: 2, Source: "官方公告-20261101-S12-烽火地带.md", Title: "S12 烽火地带 M14", Content: "M14 新版说明"},
		{ID: 3, Source: "官方公告-20261101-S12-全面战场.md", Title: "S12 全面战场 M140", Content: "M140 不是目标型号"},
	}}
	tool := NewSearchTool(store, nil, nil)
	for _, check := range []struct {
		name, args, status string
		expected           int
	}{
		{"season and mode", `{"query":"M14","season":"S12","mode":"烽火地带","updated_since":"2026-10-01"}`, "candidate", 1},
		{"mode without evidence", `{"query":"M14","season":"S12","mode":"全面战场"}`, "insufficient", 0},
		{"missing named entity", `{"query":"M14 和『不存在的道具』","season":"S12"}`, "insufficient", 1},
		{"freshness excludes old results", `{"query":"M14","updated_since":"2026-12-01"}`, "insufficient", 0},
		{"unfiltered history", `{"query":"M14"}`, "candidate", 2},
	} {
		t.Run(check.name, func(t *testing.T) {
			var evidence []ai.Evidence
			ctx := ai.WithEvidenceFunc(context.Background(), func(item ai.Evidence) { evidence = append(evidence, item) })
			out, err := tool.Execute(ctx, json.RawMessage(check.args))
			if err != nil {
				t.Fatal(err)
			}
			payload := out.(map[string]any)
			if status := payload["evidence_status"]; status != check.status || len(evidence) != check.expected {
				t.Fatalf("payload=%+v evidence=%+v", payload, evidence)
			}
			if check.name == "season and mode" && (evidence[0].Season != "S12" || evidence[0].URL == "" || evidence[0].UpdatedAt != "2026-11-01") {
				t.Fatal(evidence)
			}
		})
	}
}

func TestIndexWithBadVectorsPreservesLexicalSearch(t *testing.T) {
	for _, vectors := range [][]Vec32{nil, {{1}}, {{float32(math.NaN()), 1}}, {{0, 0}}} {
		index := &Store{Model: "fixture", Dimension: 2, ChunkCount: 1, Chunks: []Chunk{{ID: 1, Title: "测试道具", Content: "测试道具说明"}}, Vectors: vectors}
		raw, err := index.EncodeGOB()
		if err != nil {
			t.Fatal(err)
		}
		loaded, err := DecodeGOB(raw)
		if err != nil {
			t.Fatal(err)
		}
		if loaded.VectorDimension() != 0 || len(loaded.SearchHybrid(Vec32{1, 0}, "测试道具", 1)) != 1 {
			t.Fatal("keyword fallback unavailable")
		}
	}
}
