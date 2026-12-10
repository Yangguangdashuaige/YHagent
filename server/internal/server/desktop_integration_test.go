package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/volcengine/ark-runtime-go/arkruntime/model/chat"
	"yhagent-server/internal/ai"
	"yhagent-server/internal/data/deltaapi"
	"yhagent-server/internal/knowledge"
	"yhagent-server/internal/trace"
)

type regressionModel struct{ cancelled chan struct{} }

func (m regressionModel) ChatStream(ctx context.Context, history []chat.ChatCompletionRequestMessage, tools []chat.ChatCompletionTool,
	chunk func(string), calls func([]chat.ChatCompletionMessageToolCall) error, usage func(chat.CompletionUsage), thought func(string)) error {
	input, _ := json.Marshal(history)
	state := string(input)
	current := history[len(history)-1].OneOf
	usage(chat.CompletionUsage{PromptTokens: 11, CompletionTokens: 4, TotalTokens: 15,
		PromptTokensDetails: chat.PromptTokensDetails{CachedTokens: 4}})
	call := func(name, args string) chat.ChatCompletionMessageToolCall {
		return chat.ChatCompletionMessageToolCall{ID: "call_" + name, Type: chat.ToolTypeFunction,
			Function: chat.ChatCompletionMessageToolCallFunction{Name: name, Arguments: args}}
	}
	available := func(name string) bool {
		for _, tool := range tools {
			if tool.Function.Name == name {
				return true
			}
		}
		return false
	}
	if current.IsChatCompletionRequestUserMessage() {
		text := current.ChatCompletionRequestUserMessage.Content.String
		if _, batch, ok := strings.Cut(text, desktopLiveDelimiter); ok {
			if available("pet_read_screen") || available("pet_act") || available("pet_move_to") {
				return errors.New("直播获得了桌宠操作权限")
			}
			var selected []struct{ Name, Text string }
			if err := json.Unmarshal([]byte(batch), &selected); err != nil ||
				!strings.Contains(state, "不主动念出昵称或 ID") ||
				strings.Contains(state, "先给能马上用的结论") {
				return errors.New("直播弹幕未按预期聚合或过滤")
			}
			if strings.Contains(batch, "别忘了带装备") {
				if len(tools) != 0 || len(selected) != 3 || !strings.Contains(batch, "你在干啥") ||
					!strings.Contains(batch, "小小轩你好矮") {
					return errors.New("陪聊应收到原话且不启用工具")
				}
				for _, row := range selected {
					if row.Name != "晚上总是吃不饱" {
						return errors.New("模型没有收到弹幕对应的昵称")
					}
				}
				chunk("装备记得带哈，我就在这儿陪着。至于矮嘛，正好不挡你屏幕。")
				return nil
			}
			names := make([]string, 0, len(tools))
			gameToolsOnly := true
			for _, tool := range tools {
				name := tool.Function.Name
				names = append(names, name)
				gameToolsOnly = gameToolsOnly && (strings.HasPrefix(name, "delta_") || name == "search_knowledge")
			}
			if len(selected) != 2 || !strings.Contains(batch, "夜视仪怎么开") ||
				!strings.Contains(strings.ReplaceAll(batch, " ", ""), "预算5万") ||
				!gameToolsOnly || !available("search_knowledge") || !available("delta_ready_compare") {
				return fmt.Errorf("明确游戏问题应只开放相关的游戏查询工具: %q, tools %v", batch, names)
			}
			return calls([]chat.ChatCompletionMessageToolCall{call("search_knowledge", `{"query":"夜视仪怎么启用"}`)})
		}
		switch text {
		case "查价格和攻略，再敬个礼":
			if !available("pet_act") {
				return errors.New("未注册桌宠动作")
			}
			return calls([]chat.ChatCompletionMessageToolCall{
				call("regression_price", `{}`), call("search_knowledge", `{"query":"夜视仪怎么启用"}`), call("pet_act", `{"actions":["salute"]}`),
			})
		case "看看屏幕":
			if !available("pet_read_screen") {
				return errors.New("未注册截图授权工具")
			}
			return calls([]chat.ChatCompletionMessageToolCall{call("pet_read_screen", `{}`)})
		case "再多少钱":
			if !strings.Contains(state, "42000") || strings.Contains(state, "data:image/png;base64") {
				return errors.New("服务端上下文丢失或重复传入了截图")
			}
			chunk("仍是 42000，市场价格以查询时间为准。")
			return nil
		case "停止这轮":
			chunk("这一段需要保留。")
			<-ctx.Done()
			close(m.cancelled)
			return ctx.Err()
		case "你有什么建议":
			return calls([]chat.ChatCompletionMessageToolCall{call("ask_user", `{"question":"你更重视什么？","options":[{"label":"预算"},{"label":"手感"}]}`)})
		case "预算":
			if !strings.Contains(state, "你更重视什么") {
				return errors.New("澄清上下文丢失")
			}
			chunk("按预算筛选。")
			return nil
		}
		if strings.Contains(state, "data:image/png;base64") {
			chunk("收到了授权截图。")
			return nil
		}
	}
	if current.IsChatCompletionRequestToolMessage() && strings.Contains(state, "有人明确问了游戏信息") &&
		strings.Contains(state, "快捷键 N") {
		chunk("夜视仪装好后按 N。预算五万就先保够入场门槛。")
		return nil
	}
	if strings.Contains(state, "已接受动作") && strings.Contains(state, "42000") && strings.Contains(state, "快捷键 N") {
		thought("核实价格和攻略")
		chunk("价格 42000，")
		chunk("按 N 开启夜视。")
		chunk("\n<<<详情>>>\n确认先装备夜视仪。")
		return nil
	}
	if strings.Contains(state, "你更重视什么") {
		chunk("选一个，我接着查。")
		return nil
	}
	return errors.New("回归夹具发现未知历史")
}

func TestDesktopAgentRoundTrip(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("CI") != "" {
			t.Fatal("Agent 链路回归需要 Node.js")
		}
		t.Skip("Node.js is required for the desktop protocol regression")
	}
	wal := ai.NewTurnStore(t.TempDir(), 24)
	if wal == nil {
		t.Fatal("create WAL")
	}
	prior := ai.DefaultTurnStore
	ai.DefaultTurnStore = wal
	t.Cleanup(func() { ai.DefaultTurnStore = prior; wal.Close() })
	store, err := ai.NewSQLiteSessionStore(filepath.Join(t.TempDir(), "sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	model := regressionModel{cancelled: make(chan struct{})}
	agent := ai.NewAgent(nil, ai.WithChatStreamer(model), ai.WithSessionStore(store))
	market := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/sjz_api/jzv4_zb" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		io.WriteString(w, `{"code":0,"data":[{"name":"市场","zb":180000,"dateT":"2026-11-30","list":[{"jz":181000,"price":90000,"data":[{"type":"护甲","name":"护甲甲","price":50000},{"type":"武器","name":"武器乙","price":40000}]}]}]}`)
	}))
	t.Cleanup(market.Close)
	deltaapi.RegisterTools(agent.Tools(), deltaapi.NewClient("fixture-market", market.URL))
	feedback, err := ai.NewSQLiteFeedbackStore(filepath.Join(t.TempDir(), "feedback.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { feedback.Close() })
	agent.Tools().Register(ai.NewFunctionTool("regression_price", "fixture price", nil, nil,
		func(context.Context, json.RawMessage) (any, error) { return map[string]int{"price": 42000}, nil }))
	knowledge.RegisterTool(agent.Tools(), &knowledge.Store{Chunks: []knowledge.Chunk{
		{ID: 1, Source: "操作指南.md", Title: "夜视仪怎么启用", Content: "装备夜视仪以后使用快捷键 N 开启夜视。"},
	}}, nil, nil)
	t.Setenv("TRACE_CAPTURE_TEXT", "0")
	rec := trace.NewRecorder(t.TempDir(), 7)
	t.Cleanup(rec.Close)
	srv, err := New(Config{Token: "test-token", AdminToken: "test-admin", Tracer: rec, Chat: agent, ChatRPMPerIP: -1, Feedback: ai.NewFeedbackService(feedback)})
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := httptest.NewServer(srv.http.Handler)
	t.Cleanup(httpSrv.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	script, err := filepath.Abs("../../../desktop-app/scripts/agent-e2e.mjs")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, node, script, httpSrv.URL)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("desktop/Go Agent regression: %v\n%s", err, out)
	}
	select {
	case <-model.cancelled:
	default:
		t.Fatal("取消未传至模型")
	}
	cases, err := feedback.LoadCases(1)
	if err != nil || len(cases) != 1 || !strings.Contains(cases[0].Answer, "42000") || strings.Contains(cases[0].Answer, "伪造") {
		t.Fatalf("反馈必须从原回合写入，cases=%+v err=%v", cases, err)
	}
}

func TestDesktopSessionAndReceiptOwnership(t *testing.T) {
	s := newAuthTestServer(t)
	register := func(name string) authResponse {
		w := callAuth(t, s, http.MethodPost, "/v1/auth/register", "", `{"username":"`+name+`","password":"password123"}`)
		var account authResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &account) != nil {
			t.Fatal(w.Body.String())
		}
		return account
	}
	a, b := register("desktop_a"), register("desktop_b")
	w := callAuth(t, s, http.MethodPost, "/v1/desktop/session", a.Token, "")
	var session newSessionResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &session) != nil {
		t.Fatal(w.Body.String())
	}
	const callID = "11111111111111111111111111111111"
	const turnID = "t_2222222222222222"
	pending := &desktopCall{uid: a.UserID, session: session.SessionID, turn: turnID, name: "pet_act", receipt: make(chan desktopReceipt, 1)}
	s.desktopCalls = map[string]*desktopCall{callID: pending}
	receipt := `{"session_id":"` + session.SessionID + `","turn_id":"` + turnID + `","call_id":"` + callID + `","receipt":"已执行"}`
	for _, token := range []string{b.Token, "master-token"} {
		w = callAuth(t, s, http.MethodPost, "/v1/desktop/tool-result", token, receipt)
		if w.Code != http.StatusForbidden {
			t.Fatalf("foreign receipt: %d", w.Code)
		}
		w = callAuth(t, s, http.MethodPost, "/v1/desktop/chat", token, `{"session_id":"`+session.SessionID+`","message":"x","desktop":{"source":"user"}}`)
		if w.Code != http.StatusForbidden {
			t.Fatalf("foreign chat: %d", w.Code)
		}
	}
	for i := 0; i < 2; i++ {
		w = callAuth(t, s, http.MethodPost, "/v1/desktop/tool-result", a.Token, receipt)
		if w.Code != http.StatusOK {
			t.Fatalf("owner receipt: %d", w.Code)
		}
	}
	if len(pending.receipt) != 1 {
		t.Fatal("回执应只接收一次")
	}
	w = callAuth(t, s, http.MethodPost, "/v1/desktop/chat", a.Token, `{"session_id":"`+session.SessionID+`","resume_turn":"../test"}`)
	if w.Code != http.StatusBadRequest {
		data, _ := io.ReadAll(w.Body)
		t.Fatalf("invalid replay: %d %s", w.Code, data)
	}
}
