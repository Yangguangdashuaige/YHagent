package ai

import "context"

// Evidence identifies the source and freshness of data produced by a tool.
type Evidence struct {
	Title     string `json:"title"`
	URL       string `json:"url,omitempty"`
	Source    string `json:"source,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
	Season    string `json:"season,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Stale     bool   `json:"stale,omitempty"`
}

type evidenceKey struct{}

func WithEvidenceFunc(ctx context.Context, f func(Evidence)) context.Context {
	return context.WithValue(ctx, evidenceKey{}, f)
}

func EmitEvidence(ctx context.Context, item Evidence) {
	if emit, ok := ctx.Value(evidenceKey{}).(func(Evidence)); ok && emit != nil {
		emit(item)
	}
}
