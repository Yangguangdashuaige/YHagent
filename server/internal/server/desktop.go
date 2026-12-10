package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/volcengine/ark-runtime-go/arkruntime/model/chat"

	"yhagent-server/internal/ai"
	"yhagent-server/internal/trace"
)

type desktopInput struct {
	Source      string `json:"source"`
	Spoken      bool   `json:"spoken"`
	Interaction bool   `json:"interaction"`
	AllowScreen bool   `json:"allow_screen"`
	AllowMotion bool   `json:"allow_motion"`
	Observation string `json:"observation"`
}

func (d desktopInput) valid() bool {
	return (d.Source == "user" || d.Source == "live") && utf8.RuneCountInString(d.Observation) <= 800
}

type desktopCall struct {
	uid                 int64
	session, turn, name string
	receipt             chan desktopReceipt
	accepted            atomic.Bool
}

type desktopReceipt struct {
	SessionID string `json:"session_id"`
	TurnID    string `json:"turn_id"`
	CallID    string `json:"call_id"`
	Text      string `json:"receipt"`
	Image     string `json:"image,omitempty"`
}

type desktopCallResult struct {
	done chan struct{}
	args string
	text string
}

func (s *Server) checkDesktopSession(w http.ResponseWriter, r *http.Request, sid string) bool {
	if !reIssuedSession.MatchString(sid) {
		writeJSON(w, http.StatusBadRequest, errInvalidSession())
		return false
	}
	if s.cfg.Auth == nil {
		return true
	}
	owner, err := s.cfg.Auth.LookupSessionOwner(sid)
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "无法验证会话归属"})
		return false
	}
	if owner != uidFromRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "当前凭据无权访问该会话"})
		return false
	}
	return true
}

func desktopTools(d desktopInput, hasImage bool) map[string]chat.ChatCompletionTool {
	tools := make(map[string]chat.ChatCompletionTool)
	if d.Source != "user" {
		return tools
	}
	add := func(name, desc string, props map[string]any, required ...string) {
		tools[name] = ai.NewFunctionTool(name, desc, props, required, nil).Definition()
	}
	if d.AllowScreen && !hasImage {
		add("pet_read_screen", "当前问题需要看屏幕时请求当前显示器的一帧；拿到画面前不得声称看见。", map[string]any{})
	}
	if d.AllowMotion {
		add("pet_act", "仅在玩家明确要求表演时调用。", map[string]any{
			"actions": map[string]any{"type": "array", "minItems": 1, "maxItems": 3, "items": map[string]any{"type": "string", "enum": []string{"wave", "salute", "dance", "jump", "bow", "spin", "sit", "sleep", "cheer", "wink", "nod", "shake", "look", "stand"}}},
		}, "actions")
		add("pet_move_to", "仅在玩家明确要求换位置时调用。要求待着、别乱动或记住位置时将 stay 设为 true。", map[string]any{
			"to":   map[string]any{"type": "string", "enum": []string{"left", "center", "right"}},
			"mode": map[string]any{"type": "string", "enum": []string{"walk", "run", "boost"}},
			"stay": map[string]any{"type": "boolean"},
		}, "to")
	}
	return tools
}

func (s *Server) desktopControls(uid int64, req chatRequest, hasImage, liveLookup bool, send func(string, any) bool) ai.DesktopControls {
	d := req.Desktop
	prompt := "\n\n桌宠小小轩语气：像三角洲行动的连麦队友，先给能马上用的结论，问什么答什么。闲聊可以轻松自然，查价、任务和配装以工具结果为准，保留准确的数值、时间和适用条件。现金支出、战备门槛、市场当前价和预测低点分别说清。先用最多三句话交代全部关键信息。需要补充时，另起一行写 <<<详情>>>，随后给出明细、步骤和来源。不要添加模板式问候。"
	if d.Source == "live" {
		prompt = desktopLivePersona
		if liveLookup {
			prompt += "\n有人明确问了游戏信息。只查这个问题需要的内容，查完用短句把答案说清，不顺带推销其他能力或列无关选项。没有核实实时数据就直说。"
		}
	} else if d.Spoken {
		prompt += " 本轮来自语音，正文用短句，链接和表格放详情。"
	}
	var screenUsed atomic.Bool
	var results sync.Map
	return ai.DesktopControls{
		Prompt: prompt, Observation: d.Observation, Live: d.Source == "live", LiveLookup: liveLookup, Tools: desktopTools(d, hasImage),
		Call: func(ctx context.Context, turn string, call chat.ChatCompletionMessageToolCall) (string, *ai.UserImage) {
			name := call.Function.Name
			if name == "pet_read_screen" && !screenUsed.CompareAndSwap(false, true) {
				return "本轮已请求过一次截图。", nil
			}
			args := strings.TrimSpace(call.Function.Arguments)
			if args == "" {
				args = "{}"
			}
			pending := &desktopCallResult{done: make(chan struct{}), args: args}
			existing, duplicate := results.LoadOrStore(name+"\x00"+call.ID, pending)
			if duplicate {
				first := existing.(*desktopCallResult)
				if first.args != args {
					return "已忽略参数不一致的重复回执请求。", nil
				}
				select {
				case <-first.done:
					return first.text, nil
				case <-ctx.Done():
					return "回合已取消。", nil
				}
			}
			defer close(pending.done)
			text, image := s.runDesktopCall(ctx, uid, req.SessionID, turn, name, args, send)
			pending.text = text
			return text, image
		},
	}
}

func (s *Server) runDesktopCall(ctx context.Context, uid int64, session, turn, name, args string, send func(string, any) bool) (string, *ai.UserImage) {
	return s.runDesktopCallWithTimeout(ctx, uid, session, turn, name, args, send, 12*time.Second)
}

func (s *Server) runDesktopCallWithTimeout(ctx context.Context, uid int64, session, turn, name, args string, send func(string, any) bool, wait time.Duration) (string, *ai.UserImage) {
	started := time.Now()
	outcome := "invalid"
	defer func() { trace.FromContext(ctx).Stage(name+"_receipt", started, outcome) }()
	if ctx.Err() != nil || len(args) > 4096 || !json.Valid([]byte(args)) {
		return "本次桌宠操作未执行。", nil
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "桌宠操作初始化失败。", nil
	}
	id := hex.EncodeToString(random[:])
	call := &desktopCall{uid: uid, session: session, turn: turn, name: name, receipt: make(chan desktopReceipt, 1)}
	s.desktopMu.Lock()
	if s.desktopCalls == nil {
		s.desktopCalls = make(map[string]*desktopCall)
	}
	s.desktopCalls[id] = call
	s.desktopMu.Unlock()
	defer func() {
		s.desktopMu.Lock()
		delete(s.desktopCalls, id)
		s.desktopMu.Unlock()
	}()
	if !send("client_tool", map[string]string{"id": id, "turn_id": turn, "name": name, "arguments": args}) {
		outcome = "disconnected"
		return "桌宠连接已关闭。", nil
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case result := <-call.receipt:
		if result.Image != "" {
			outcome = "ok"
			return result.Text, &ai.UserImage{DataURL: result.Image}
		}
		outcome = "ok"
		if name == "pet_read_screen" {
			outcome = "no_image"
		}
		return result.Text, nil
	case <-ctx.Done():
		outcome = "cancelled"
		return "回合已取消。", nil
	case <-timer.C:
		outcome = "timeout"
		return "桌宠响应超时，未能核实操作结果。", nil
	}
}

func (s *Server) handleDesktopReceipt(w http.ResponseWriter, r *http.Request) {
	var req desktopReceipt
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxChatBodyBytes)).Decode(&req); err != nil ||
		len(req.CallID) != 32 || strings.TrimSpace(req.Text) == "" || utf8.RuneCountInString(req.Text) > 1000 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "桌宠回执格式无效"})
		return
	}
	if !s.checkDesktopSession(w, r, req.SessionID) {
		return
	}
	s.desktopMu.Lock()
	call := s.desktopCalls[req.CallID]
	s.desktopMu.Unlock()
	if call == nil || call.uid != uidFromRequest(r) || call.session != req.SessionID || call.turn != req.TurnID {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "未找到该桌宠操作"})
		return
	}
	if req.Image != "" {
		validated, err := validateImages([]string{req.Image})
		if call.name != "pet_read_screen" || err != nil || len(validated) != 1 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "桌宠回执图片无效"})
			return
		}
		req.Image = validated[0]
	}
	if call.accepted.CompareAndSwap(false, true) {
		call.receipt <- req
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleDesktopLoadout(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID   string          `json:"session_id"`
		Constraints json.RawMessage `json:"constraints"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 24<<10)).Decode(&body); err != nil || len(body.Constraints) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "配装参数格式无效"})
		return
	}
	if !s.checkDesktopSession(w, r, body.SessionID) {
		return
	}
	provider, ok := s.cfg.Chat.(interface{ Tools() *ai.Registry })
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "配装服务未启用"})
		return
	}
	tool, ok := provider.Tools().Get("delta_ready_compare")
	if !ok || !s.gate.tryAcquire() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "配装服务暂不可用，请稍后再试"})
		return
	}
	defer s.gate.release()
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	result, err := tool.Execute(ctx, body.Constraints)
	if err != nil {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, result)
}
