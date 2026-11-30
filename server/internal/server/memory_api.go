package server

import (
	"encoding/json"
	"errors"
	"net/http"

	"yhagent-server/internal/ai"
)

func (s *Server) handleMemories(w http.ResponseWriter, r *http.Request) {
	memories, ok := s.cfg.Chat.(interface {
		Memories(uid int64) ([]ai.MemoryEntry, error)
		ChangeMemory(uid int64, op ai.MemOp) error
	})
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "账号记忆未启用"})
		return
	}
	uid := uidFromRequest(r)
	var err error
	if r.Method == http.MethodGet {
		var entries []ai.MemoryEntry
		if entries, err = memories.Memories(uid); err == nil {
			if entries == nil {
				entries = []ai.MemoryEntry{}
			}
			writeJSON(w, http.StatusOK, map[string]any{"memories": entries})
			return
		}
	} else {
		op := ai.MemOp{Key: r.PathValue("key"), Op: "delete"}
		if r.Method == http.MethodPut {
			var body struct {
				Value string `json:"value"`
			}
			if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求参数格式无效"})
				return
			}
			op.Op, op.Value = "upsert", body.Value
		}
		if err = memories.ChangeMemory(uid, op); err == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	switch {
	case errors.Is(err, ai.ErrInvalidMemory):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, ai.ErrMemoryUnavailable):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "记忆服务暂时不可用"})
	}
}
