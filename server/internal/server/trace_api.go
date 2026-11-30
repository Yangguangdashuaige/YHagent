package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"yhagent-server/internal/trace"
)

func (s *Server) traceTicket(r *http.Request, id, input string, expires int64) string {
	mac := hmac.New(sha256.New, s.traceKey[:])
	fmt.Fprintf(mac, "yhagent-trace-v1\n%d\n%s\n%s\n%d", uidFromRequest(r), id, input, expires)
	return strconv.FormatInt(expires, 10) + "." + hex.EncodeToString(mac.Sum(nil))
}

func (s *Server) handleClientTrace(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Tracer == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	var report struct {
		TraceID string `json:"trace_id"`
		trace.ClientTimings
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	d.DisallowUnknownFields()
	if d.Decode(&report) != nil || d.Decode(new(any)) != io.EOF || !trace.ValidID(report.TraceID) || !report.Valid() {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	ticket := r.Header.Get("X-YH-Trace-Ticket")
	seconds, _, ok := strings.Cut(ticket, ".")
	expires, err := strconv.ParseInt(seconds, 10, 64)
	now := time.Now()
	if !ok || err != nil || expires < now.Unix() || expires > now.Add(20*time.Minute).Unix() ||
		!hmac.Equal([]byte(ticket), []byte(s.traceTicket(r, report.TraceID, report.InputID, expires))) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if err := s.cfg.Tracer.SaveClient(report.TraceID, report.ClientTimings); err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleTraceDetail(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	if s.cfg.Tracer == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	detail, found, err := s.cfg.Tracer.Detail(ctx, r.PathValue("id"))
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case err != nil:
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "暂时无法读取链路详情"})
	case !found:
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "找不到该 trace，或已超出保留期"})
	default:
		writeJSON(w, http.StatusOK, detail)
	}
}

func (s *Server) handleTraceStats(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	if s.cfg.Tracer == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	hours := 24
	if v := r.URL.Query().Get("hours"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 168 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "hours 必须介于 1 到 168"})
			return
		}
		hours = n
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	end := time.Now()
	start := end.Add(-time.Duration(hours) * time.Hour)
	groups, err := s.cfg.Tracer.Window(ctx, start, end)
	w.Header().Set("Cache-Control", "no-store")
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "暂时无法统计该时间窗口"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"since": start, "until": end, "bucket_ms": 100, "groups": groups})
}
