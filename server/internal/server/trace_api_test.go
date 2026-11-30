package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"yhagent-server/internal/trace"
)

func TestQueuedDesktopTraceCanReceiveTimingsAfterCancel(t *testing.T) {
	rec := trace.NewRecorder(t.TempDir(), 7)
	t.Cleanup(rec.Close)
	s, err := New(Config{Chat: stubChat{}, Token: "master", AdminToken: "admin", Tracer: rec, MaxConcurrentChat: 1, ChatRPMPerIP: -1})
	if err != nil {
		t.Fatal(err)
	}
	if !s.gate.tryAcquire() {
		t.Fatal("could not occupy gate")
	}
	defer s.gate.release()
	const input = "11111111111111111111111111111111"
	r := httptest.NewRequest(http.MethodPost, "/v1/desktop/chat", strings.NewReader(`{"session_id":"sess_0123456789abcdef0123456789abcdef","message":"不应出现在列表的语音","desktop":{"source":"user","spoken":true}}`))
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	r = r.WithContext(ctx)
	r.Header.Set("Authorization", "Bearer master")
	r.Header.Set("X-YH-Client-Version", "0.1.10")
	r.Header.Set("X-YH-Input-ID", input)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { defer close(done); s.http.Handler.ServeHTTP(w, r) }()
	waitQueued(t, s, 1)
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("cancel did not stop queue")
	}
	id, ticket := w.Header().Get("X-YH-Trace-ID"), w.Header().Get("X-YH-Trace-Ticket")
	if !trace.ValidID(id) || ticket == "" {
		t.Fatal(w.Header())
	}
	post := func(input, ticket, extra string) int {
		r := httptest.NewRequest(http.MethodPost, "/v1/desktop/telemetry", strings.NewReader(`{"trace_id":"`+id+`","input_id":"`+input+`","outcome":"cancelled","ms":{"ptt_release":600,"asr_ready":1800,"request":1801}`+extra+`}`))
		r.Header.Set("Authorization", "Bearer master")
		r.Header.Set("X-YH-Trace-Ticket", ticket)
		w := httptest.NewRecorder()
		s.http.Handler.ServeHTTP(w, r)
		return w.Code
	}
	if got := post(input, "bad", ""); got != 403 {
		t.Fatal(got)
	}
	if got := post(strings.Repeat("2", 32), ticket, ""); got != 403 {
		t.Fatal(got)
	}
	if got := post(input, ticket, `,"image":"unexpected"`); got != 400 {
		t.Fatal(got)
	}
	if got := post(input, ticket, ""); got != 204 {
		t.Fatal(got)
	}
	d, found, err := rec.Detail(context.Background(), id)
	if err != nil || !found || d.Outcome != "queue_cancelled" || d.Source != "voice" || d.ClientVersion != "0.1.10" ||
		d.Client == nil || d.Client.Millis["asr_ready"]-d.Client.Millis["ptt_release"] != 1200 {
		t.Fatalf("detail=%+v found=%v err=%v", d, found, err)
	}
	for _, stage := range d.Stages {
		if stage.Name == "queue" && stage.Outcome == "queue_cancelled" {
			return
		}
	}
	t.Fatal(d.Stages)
}

func TestScreenshotReceiptTimeoutIsDistinguished(t *testing.T) {
	rec := trace.NewRecorder(t.TempDir(), 7)
	t.Cleanup(rec.Close)
	s := newTraceTestServer(t, rec)
	span := rec.Start("sess_test", "request for screenshot", 0, time.Now())
	ctx := trace.WithSpan(context.Background(), span)
	text, image := s.runDesktopCallWithTimeout(ctx, 0, "sess_test", span.ID(), "pet_read_screen", "{}", func(string, any) bool { return true }, 10*time.Millisecond)
	span.End("")
	if image != nil || !strings.Contains(text, "超时") {
		t.Fatalf("response=%q", text)
	}
	d, found, err := rec.Detail(ctx, span.ID())
	if err != nil || !found || len(d.Stages) != 1 || d.Stages[0].Name != "pet_read_screen_receipt" || d.Stages[0].Outcome != "timeout" {
		t.Fatalf("%+v: %v", d, err)
	}
	r := httptest.NewRequest(http.MethodGet, "/v1/traces/stats?hours=1", nil)
	r.Header.Set("Authorization", "Bearer access-token")
	r.Header.Set("X-Admin-Token", "admin-token")
	w := httptest.NewRecorder()
	s.http.Handler.ServeHTTP(w, r)
	var envelope struct{ Groups []trace.GroupStats }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &envelope) != nil || len(envelope.Groups) != 1 || envelope.Groups[0].Count != 1 {
		t.Fatal(w.Code, w.Body)
	}
}
