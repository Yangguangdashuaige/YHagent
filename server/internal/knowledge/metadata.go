package knowledge

import (
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"

	"yhagent-server/internal/ai"
)

var sourceDate = regexp.MustCompile(`(?:^|[^0-9])(20[0-9]{2})[-_]?(0[1-9]|1[0-2])[-_]?(0[1-9]|[12][0-9]|3[01])(?:[^0-9]|$)`)
var sourceSeason = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(S[0-9]{1,2})(?:[^a-z0-9]|$)`)
var entityPattern = regexp.MustCompile(`[A-Za-z]{1,5}-?[0-9]{1,5}[A-Za-z]?|「[^」\n]{2,32}」|『[^』\n]{2,32}』|“[^”\n]{2,32}”`)

type evidenceFilter struct {
	Season        string   `json:"season"`
	Mode          string   `json:"mode"`
	UpdatedSince  string   `json:"updated_since"`
	RequiredTerms []string `json:"required_terms"`
}

func chunkEvidence(chunk Chunk) ai.Evidence {
	item := chunk.Evidence
	if item.Title == "" {
		item.Title = chunk.Title
	}
	if item.Title == "" {
		item.Title = chunk.Source
	}
	if item.Source == "" {
		item.Source = chunk.Source
	}
	if item.UpdatedAt == "" {
		if parts := sourceDate.FindStringSubmatch(chunk.Source); len(parts) > 0 {
			value := strings.Join(parts[1:], "-")
			if _, err := time.Parse(time.DateOnly, value); err == nil {
				item.UpdatedAt = value
			}
		}
	}
	topic := chunk.Source + " " + chunk.Title
	if item.Season == "" {
		if match := sourceSeason.FindStringSubmatch(topic); len(match) > 0 {
			item.Season = strings.ToUpper(match[1])
		}
	}
	if item.Mode == "" {
		for _, mode := range []string{"烽火地带", "全面战场", "黑鹰坠落"} {
			if strings.Contains(topic, mode) {
				item.Mode = mode
				break
			}
		}
	}
	if item.URL == "" && path.Base(chunk.Source) == chunk.Source && strings.HasSuffix(chunk.Source, ".md") && !strings.HasPrefix(chunk.Source, "网络-") {
		item.URL = "https://github.com/Yangguangdashuaige/YHagent/blob/main/server/data/knowledge/" + url.PathEscape(chunk.Source)
	}
	return item
}

func (f evidenceFilter) matches(item ai.Evidence) bool {
	return (f.Season == "" || strings.EqualFold(item.Season, f.Season)) &&
		(f.Mode == "" || item.Mode == f.Mode) &&
		(f.UpdatedSince == "" || item.UpdatedAt >= f.UpdatedSince)
}

func requiredTerms(query string, requested []string) []string {
	terms := append([]string{}, requested...)
	for _, match := range entityPattern.FindAllString(query, 8) {
		term := strings.Trim(match, "「」『』“”")
		if !sourceSeason.MatchString(term) {
			terms = append(terms, term)
		}
	}
	seen := make(map[string]bool)
	out := make([]string, 0, min(len(terms), 8))
	for _, term := range terms {
		term = strings.TrimSpace(term)
		key := normalizedEntity(term)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, term)
		if len(out) == 8 {
			break
		}
	}
	return out
}

func normalizedEntity(term string) string {
	return strings.NewReplacer("-", "", " ", "").Replace(strings.ToLower(term))
}

func coversTerm(document, term string) bool {
	term = normalizedEntity(term)
	document = normalizedEntity(document)
	index := strings.Index(document, term)
	for index >= 0 {
		end := index + len(term)
		if end == len(document) || len(term) == 0 || term[len(term)-1] < '0' || term[len(term)-1] > '9' || document[end] < '0' || document[end] > '9' {
			return true
		}
		remaining := strings.Index(document[end:], term)
		if remaining < 0 {
			break
		}
		index = end + remaining
	}
	return false
}
