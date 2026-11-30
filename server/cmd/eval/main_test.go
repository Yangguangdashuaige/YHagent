package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"yhagent-server/internal/knowledge"
)

func TestExpectedRank(t *testing.T) {
	first := ExpectedChunk{Source: "公告.md", TitleExact: "公告 > 烽火地带", BodyContains: "冷却时间：40 秒"}
	second := ExpectedChunk{Source: "公告.md", TitleExact: "公告 > 全面战场"}
	hits := []knowledge.Hit{
		{Chunk: knowledge.Chunk{Source: "另一份公告.md", Title: second.TitleExact}},
		{Chunk: knowledge.Chunk{Source: first.Source, Title: first.TitleExact, Content: "【公告 > 烽火地带】\n活动时间"}},
		{Chunk: knowledge.Chunk{Source: first.Source, Title: first.TitleExact, Content: "【公告 > 烽火地带】\n冷却时间：40 秒"}},
		{Chunk: knowledge.Chunk{Source: second.Source, Title: second.TitleExact}},
	}
	for _, tc := range []struct {
		name  string
		query Case
		hits  []knowledge.Hit
		want  int
	}{
		{"any evidence", Case{ExpectedChunks: []ExpectedChunk{first, second}}, hits, 3},
		{"all evidence", Case{ExpectedChunks: []ExpectedChunk{first, second}, RequireAll: true}, hits, 4},
		{"partial evidence", Case{ExpectedChunks: []ExpectedChunk{first, second}, RequireAll: true}, hits[:3], 0},
		{"file-level evidence", Case{Expected: []string{first.Source}}, hits, 2},
		{"all source files", Case{Expected: []string{"另一份公告.md", first.Source}, RequireAll: true}, hits, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := expectedRank(tc.query, tc.hits)
			if got != tc.want {
				t.Fatalf("rank = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestMRR8ExcludesRanksAfterEight(t *testing.T) {
	m := aggregate([]caseResult{{Rank: 2}, {Rank: 9}}, func(caseResult) bool { return true })
	if m.MRR8 != 0.25 || m.HitAt8 != 0.5 {
		t.Fatalf("got MRR@8=%v, Hit@8=%v", m.MRR8, m.HitAt8)
	}
}

func TestDatasetsAgreeAndEvidenceExists(t *testing.T) {
	fine, err := loadCases(filepath.Join("..", "..", "eval", "dataset.fine.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	coarse, err := loadCases(filepath.Join("..", "..", "eval", "dataset.coarse.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if len(fine) == 0 || len(fine) != len(coarse) {
		t.Fatalf("fine contains %d cases, coarse contains %d", len(fine), len(coarse))
	}
	corpus := map[string][]knowledge.Chunk{}
	for i, c := range fine {
		other := coarse[i]
		if c.ID != other.ID || c.Query != other.Query || c.Category != other.Category ||
			c.QType != other.QType || c.Difficulty != other.Difficulty || c.RequireAll != other.RequireAll ||
			c.Gold != other.Gold || c.Note != other.Note {
			t.Errorf("case %s at row %d differs between datasets", c.ID, i+1)
		}
		if len(c.ExpectedChunks) == 0 || len(other.ExpectedChunks) != 0 {
			t.Errorf("%s: missing fine labels or chunk labels also appear in coarse data", c.ID)
		}
		var sources []string
		seen := map[ExpectedChunk]bool{}
		for _, label := range c.ExpectedChunks {
			if seen[label] {
				t.Errorf("%s: duplicate evidence label %+v", c.ID, label)
			}
			seen[label] = true
			if !slices.Contains(sources, label.Source) {
				sources = append(sources, label.Source)
			}
			chunks, loaded := corpus[label.Source]
			if !loaded {
				file := filepath.Join("..", "..", "data", "knowledge", label.Source)
				body, err := os.ReadFile(file)
				if err != nil {
					t.Fatalf("%s: %v", c.ID, err)
				}
				chunks = knowledge.ChunkMarkdown(label.Source, string(body), 0)
				corpus[label.Source] = chunks
			}
			if !slices.ContainsFunc(chunks, label.matches) {
				t.Errorf("%s: evidence label does not match any chunk: %+v", c.ID, label)
			}
		}
		if !slices.Equal(sources, other.Expected) {
			t.Errorf("%s: coarse sources %v differ from fine sources %v", c.ID, other.Expected, sources)
		}
	}
}
