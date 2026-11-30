package trace

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

type Stage struct {
	Name     string `json:"name"`
	OffsetMS int64  `json:"offset_ms"`
	MS       int64  `json:"ms"`
	Outcome  string `json:"outcome,omitempty"`
}

type Retrieval struct {
	Mode        string   `json:"mode"`
	OffsetMS    int64    `json:"offset_ms"`
	MS          int64    `json:"ms"`
	EmbeddingMS int64    `json:"embedding_ms"`
	SearchMS    int64    `json:"search_ms"`
	RerankMS    int64    `json:"rerank_ms"`
	Embedding   string   `json:"embedding,omitempty"`
	Rerank      string   `json:"rerank,omitempty"`
	Evidence    string   `json:"evidence"`
	Matches     []string `json:"matches,omitempty"`
	Exposed     []string `json:"exposed,omitempty"`
	Missing     int      `json:"missing_terms"`
}

type citation struct{ id, source, url string }

func DocumentID(source string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(source)))
	return "doc_" + hex.EncodeToString(sum[:8])
}

func (s *Span) Candidate(id, source, url string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.candidates) >= 64 {
		return
	}
	for _, c := range s.candidates {
		if c.id == id {
			return
		}
	}
	s.candidates = append(s.candidates, citation{id, source, url})
}

func (s *Span) Identify(source, version, inputID string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.source, s.version, s.inputID = source, version, inputID
	s.mu.Unlock()
}

func (s *Span) Outcome(code string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.outcome = code
	s.mu.Unlock()
}

func (s *Span) FallbackOutcome(code string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.outcome == "" {
		s.outcome = code
	}
	s.mu.Unlock()
}

func (s *Span) Stage(name string, start time.Time, outcome string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.ended && len(s.stages) < 64 {
		s.stages = append(s.stages, Stage{name, max(0, start.Sub(s.start).Milliseconds()), max(0, time.Since(start).Milliseconds()), outcome})
	}
}

func (s *Span) Search(start time.Time, r Retrieval) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.ended && len(s.retrieval) < 24 {
		r.OffsetMS, r.MS = max(0, start.Sub(s.start).Milliseconds()), time.Since(start).Milliseconds()
		s.retrieval = append(s.retrieval, r)
	}
}

var (
	idPattern      = regexp.MustCompile(`^t_[0-9a-f]{16}$`)
	clientPattern  = regexp.MustCompile(`^[0-9a-f]{32}$`)
	versionPattern = regexp.MustCompile(`^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-[A-Za-z0-9.-]{1,24})?$`)
	secrets        = regexp.MustCompile(`(?i)(bearer[ \t]+[\w./+=~-]+|(?:token|api[_ -]?key|secret|password|令牌|口令|密码)["']?\s*[:=：]\s*["']?[^\s,;}"'，；]+|data:[^\s,]+,[^\s"'\]]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[\w.%+-]+@[\w.-]+\.[a-z]{2,}|\b(?:\+?86[- ]?)?1[3-9]\d{9}\b|https?://[^\s<>"')]+\?[^\s<>"')]+)`)
)

func ValidID(id string) bool       { return idPattern.MatchString(id) }
func ValidClientID(id string) bool { return clientPattern.MatchString(id) }
func ValidVersion(v string) bool   { return versionPattern.MatchString(v) }

func (r *Record) scrub(text bool) {
	// Tool arguments and transport errors are unstructured and may contain credentials or images.
	for i := range r.Tools {
		r.Tools[i].Args, r.Tools[i].Error = "", ""
	}
	r.Error = ""
	if !text {
		r.Query, r.AnswerText, r.Dialogue = "", "", nil
		return
	}
	r.Query, r.AnswerText = secrets.ReplaceAllString(r.Query, "[已隐藏]"), secrets.ReplaceAllString(r.AnswerText, "[已隐藏]")
	for i := range r.Dialogue {
		r.Dialogue[i].Text = secrets.ReplaceAllString(r.Dialogue[i].Text, "[已隐藏]")
	}
}

type Summary struct {
	Rating        int    `json:"rating,omitempty"`
	InputID       string `json:"input_id,omitempty"`
	TraceID       string `json:"trace_id"`
	Time          string `json:"ts"`
	Source        string `json:"source"`
	ClientVersion string `json:"client_version,omitempty"`
	Mode          string `json:"mode,omitempty"`
	Outcome       string `json:"outcome"`
	OK            bool   `json:"ok"`
	TotalMS       int64  `json:"total_ms"`
	FirstTokMS    *int64 `json:"first_tok_ms,omitempty"`
	Rounds        int    `json:"llm_rounds"`
	ToolCount     int    `json:"tool_count"`
	Tokens        int64  `json:"total_tokens"`
}

func summarize(r Record) Summary {
	s := Summary{TraceID: r.TraceID, Time: r.Time, Source: r.Source, ClientVersion: r.ClientVersion, Mode: r.Mode, Outcome: r.Outcome, OK: r.OK, TotalMS: r.TotalMS, Rounds: r.LLMRounds, ToolCount: len(r.Tools), InputID: r.InputID}
	if s.Source == "" {
		s.Source = "unknown"
	}
	if s.Outcome == "" {
		if r.OK {
			s.Outcome = "ok"
		} else {
			s.Outcome = "error"
		}
	}
	if r.FirstTokenSeen || r.FirstTokMS > 0 {
		s.FirstTokMS = &r.FirstTokMS
	}
	for _, round := range r.LLM {
		s.Tokens += int64(max(round.TotalTokens, round.PromptTokens+round.CompletionTokens))
	}
	return s
}

func (r *Recorder) Summaries(limit int) []Summary {
	out := make([]Summary, 0, limit)
	for _, rec := range r.Recent(limit) {
		row := summarize(rec)
		if ValidID(row.TraceID) {
			if raw, err := os.ReadFile(filepath.Join(r.dir, "rating-"+row.TraceID+".json")); err == nil {
				_ = json.Unmarshal(raw, &row.Rating)
			}
		}
		out = append(out, row)
	}
	return out
}

type ClientTimings struct {
	InputID string           `json:"input_id"`
	Outcome string           `json:"outcome"`
	Millis  map[string]int64 `json:"ms"`
}

func (c ClientTimings) Valid() bool {
	if !ValidClientID(c.InputID) || len(c.Millis) == 0 || len(c.Millis) > 12 {
		return false
	}
	switch c.Outcome {
	case "ok", "cancelled", "error":
	default:
		return false
	}
	for k, v := range c.Millis {
		if v < 0 || v > 900000 {
			return false
		}
		switch k {
		case "mic_ready", "first_audio", "asr_preview", "ptt_release", "asr_ready", "request", "headers", "first_chunk", "first_render", "done":
		default:
			return false
		}
	}
	if release, ok := c.Millis["ptt_release"]; ok {
		if ready, ok := c.Millis["asr_ready"]; ok && ready < release {
			return false
		}
	}
	return true
}

func (r *Recorder) SaveClient(id string, report ClientTimings) error {
	if !ValidID(id) || !report.Valid() {
		return errors.New("invalid client timing")
	}
	data, err := json.Marshal(report)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	path := filepath.Join(r.dir, "client-"+id+".json")
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		_ = os.Remove(path)
	}
	return errors.Join(err, closeErr)
}

func (r *Recorder) SaveRating(id string, rating int) {
	if r == nil || !ValidID(id) || (rating != 1 && rating != -1) {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	_ = os.WriteFile(filepath.Join(r.dir, "rating-"+id+".json"), []byte(map[int]string{1: "1", -1: "-1"}[rating]), 0o600)
}

type Details struct {
	Record
	Client *ClientTimings `json:"client,omitempty"`
	Rating int            `json:"rating,omitempty"`
}

func (r *Recorder) Detail(ctx context.Context, id string) (Details, bool, error) {
	if !ValidID(id) {
		return Details{}, false, nil
	}
	var d Details
	var found bool
	err := r.walk(ctx, time.Now().AddDate(0, 0, -r.keepDays-1), func(row Record) bool {
		if row.TraceID != id {
			return true
		}
		d.Record, found = row, true
		return false
	})
	if err != nil || !found {
		return d, found, err
	}
	d.Record.scrub(r.captureText)
	sort.SliceStable(d.Stages, func(i, j int) bool { return d.Stages[i].OffsetMS < d.Stages[j].OffsetMS })
	r.mu.Lock()
	defer r.mu.Unlock()
	if raw, err := os.ReadFile(filepath.Join(r.dir, "client-"+id+".json")); err == nil {
		var c ClientTimings
		if json.Unmarshal(raw, &c) == nil && c.Valid() {
			d.Client = &c
		}
	}
	if raw, err := os.ReadFile(filepath.Join(r.dir, "rating-"+id+".json")); err == nil {
		_ = json.Unmarshal(raw, &d.Rating)
	}
	return d, true, nil
}

func (r *Recorder) walk(ctx context.Context, since time.Time, visit func(Record) bool) error {
	entries, err := os.ReadDir(r.dir)
	if err != nil {
		return err
	}
	earliest := fileName(since.In(time.Local).Format("20060102"))
	for i := len(entries) - 1; i >= 0; i-- {
		name := entries[i].Name()
		if entries[i].IsDir() || len(name) != len("trace-20060102.jsonl") || !strings.HasPrefix(name, "trace-") || !strings.HasSuffix(name, ".jsonl") || name < earliest {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		path := filepath.Join(r.dir, name)
		file, err := os.Open(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		info, err := file.Stat()
		if err != nil {
			_ = file.Close()
			return err
		}
		sc := bufio.NewScanner(io.LimitReader(file, info.Size()))
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			if err := ctx.Err(); err != nil {
				_ = file.Close()
				return err
			}
			var row Record
			if json.Unmarshal(sc.Bytes(), &row) != nil || row.TraceID == "" {
				continue
			}
			at, err := time.Parse(time.RFC3339Nano, row.Time)
			if err == nil && !at.Before(since) && !visit(row) {
				_ = file.Close()
				return nil
			}
		}
		err = sc.Err()
		_ = file.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

type GroupStats struct {
	Source           string `json:"source"`
	Version          string `json:"version,omitempty"`
	Count            int    `json:"count"`
	Failures         int    `json:"failures"`
	Cancelled        int    `json:"cancelled"`
	Tokens           int64  `json:"tokens"`
	P95MS            int64  `json:"p95_ms"`
	P95FirstMS       *int64 `json:"p95_first_ms,omitempty"`
	FirstCount       int    `json:"first_count"`
	ClientFirstCount int    `json:"client_first_count"`
	P95ClientFirstMS *int64 `json:"p95_client_first_ms,omitempty"`
	ASRCount         int    `json:"asr_count"`
	P95ASRMS         *int64 `json:"p95_asr_ms,omitempty"`
}

// A fixed histogram keeps memory proportional to the number of release groups, not requests.
// Buckets are 100ms and the final bucket means >=300s.
type histogram [3001]int

func (h *histogram) add(ms int64) { h[min(3000, max(0, (ms+99)/100))]++ }
func (h *histogram) p95(n int) int64 {
	target := (95*n + 99) / 100
	seen := 0
	for i, count := range h {
		seen += count
		if seen >= target {
			return int64(i) * 100
		}
	}
	return 0
}

func (r *Recorder) Window(ctx context.Context, since, until time.Time) ([]GroupStats, error) {
	type group struct {
		stats                          GroupStats
		total, first, clientFirst, asr histogram
	}
	groups := make(map[string]*group)
	err := r.walk(ctx, since, func(row Record) bool {
		at, _ := time.Parse(time.RFC3339Nano, row.Time)
		if !at.Before(until) {
			return true
		}
		s := summarize(row)
		key := s.Source + "/" + s.ClientVersion
		if groups[key] == nil && len(groups) >= 48 {
			key, s.Source, s.ClientVersion = "_overflow", "other", ""
		}
		g := groups[key]
		if g == nil {
			g = &group{stats: GroupStats{Source: s.Source, Version: s.ClientVersion}}
			groups[key] = g
		}
		g.stats.Count++
		if s.Outcome == "cancelled" || s.Outcome == "queue_cancelled" {
			g.stats.Cancelled++
		} else if !s.OK {
			g.stats.Failures++
		}
		g.stats.Tokens += s.Tokens
		g.total.add(s.TotalMS)
		if s.FirstTokMS != nil {
			g.first.add(*s.FirstTokMS)
			g.stats.FirstCount++
		}
		if s.InputID != "" && ValidID(s.TraceID) {
			if raw, err := os.ReadFile(filepath.Join(r.dir, "client-"+s.TraceID+".json")); err == nil {
				var c ClientTimings
				if json.Unmarshal(raw, &c) == nil && c.Valid() && c.InputID == s.InputID {
					if start, ok := c.Millis["request"]; ok {
						if render, ok := c.Millis["first_render"]; ok && render >= start {
							g.clientFirst.add(render - start)
							g.stats.ClientFirstCount++
						}
					}
					if start, ok := c.Millis["ptt_release"]; ok {
						if ready, ok := c.Millis["asr_ready"]; ok {
							g.asr.add(ready - start)
							g.stats.ASRCount++
						}
					}
				}
			}
		}
		return true
	})
	out := make([]GroupStats, 0, len(groups))
	for _, g := range groups {
		g.stats.P95MS = g.total.p95(g.stats.Count)
		if g.stats.FirstCount != 0 {
			v := g.first.p95(g.stats.FirstCount)
			g.stats.P95FirstMS = &v
		}
		if g.stats.ClientFirstCount != 0 {
			v := g.clientFirst.p95(g.stats.ClientFirstCount)
			g.stats.P95ClientFirstMS = &v
		}
		if g.stats.ASRCount != 0 {
			v := g.asr.p95(g.stats.ASRCount)
			g.stats.P95ASRMS = &v
		}
		out = append(out, g.stats)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Source+"/"+out[i].Version < out[j].Source+"/"+out[j].Version })
	return out, err
}
