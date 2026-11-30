package deltaapi

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"yhagent-server/internal/ai"
)

// ReadyConstraints keeps the entry value and cash limit separate.
type ReadyConstraints struct {
	Minimum    int         `json:"minimum"`
	CashBudget *int        `json:"cash_budget,omitempty"`
	Owned      []string    `json:"owned,omitempty"`
	Locked     []ReadyItem `json:"locked,omitempty"`
}

type readyQuoteItem struct {
	ReadyItem
	Owned bool `json:"owned"`
}

type readyQuote struct {
	Strategy     string           `json:"strategy"`
	Value        int              `json:"ready_value"`
	MarketCash   int              `json:"market_cash"`
	CashToSpend  int              `json:"cash_to_spend"`
	OwnedSavings int              `json:"owned_savings"`
	Items        []readyQuoteItem `json:"items"`
	UpdatedAt    string           `json:"updated_at,omitempty"`
	Stale        bool             `json:"stale"`
}

type readyComparison struct {
	Constraints ReadyConstraints `json:"constraints"`
	Quotes      []readyQuote     `json:"quotes"`
	Considered  int              `json:"considered"`
	Note        string           `json:"note"`
}

func (r ReadyConstraints) validate() error {
	if r.Minimum < 1500 || r.Minimum > 780000 || (r.CashBudget != nil && (*r.CashBudget < 0 || *r.CashBudget > 1000000000)) || len(r.Owned) > 36 || len(r.Locked) > 16 {
		return fmt.Errorf("战备门槛需在 1500 到 780000；现金上限、库存和锁定项也需要有效")
	}
	for _, name := range r.Owned {
		if strings.TrimSpace(name) == "" || len(name) > 240 {
			return fmt.Errorf("库存物品名称无效")
		}
	}
	for _, item := range r.Locked {
		if strings.TrimSpace(item.Name) == "" || strings.TrimSpace(item.Slot) == "" || len(item.Name)+len(item.Slot) > 400 {
			return fmt.Errorf("锁定项需要物品全名和部位")
		}
	}
	return nil
}

func newReadyCompareTool(client *Client) *ai.FunctionTool {
	return ai.NewFunctionTool("delta_ready_compare",
		"按独立的战备门槛和现金预算筛选并对比实时报价，精确扣除已持有物品，保持锁定部位。用户要卡战备、比较方案或在上一方案上修改预算/库存/装备时优先用此工具。历史对比后追问时保留未修改约束。没有合格报价时如实说明，不能拼凑战备值。",
		map[string]any{
			"minimum":     ai.IntProp("入场战备门槛，按玩家给的原值，1500~780000"),
			"cash_budget": ai.IntProp("可选现金上限，0 代表不采购，未说时省略"),
			"owned":       map[string]any{"type": "array", "maxItems": 36, "items": map[string]any{"type": "string"}, "description": "玩家已拥有的物品全名，一件一项"},
			"locked": map[string]any{"type": "array", "maxItems": 16, "items": map[string]any{"type": "object", "required": []string{"type", "name"},
				"properties": map[string]any{"type": ai.StrProp("方案部位，如护甲"), "name": ai.StrProp("必须保留的物品全名")}}},
		}, []string{"minimum"}, func(ctx context.Context, raw json.RawMessage) (any, error) {
			var request ReadyConstraints
			if err := json.Unmarshal(raw, &request); err != nil {
				return nil, fmt.Errorf("配装参数格式无效")
			}
			if err := request.validate(); err != nil {
				return nil, err
			}
			return client.compareReady(ctx, request)
		})
}

func (c *Client) compareReady(ctx context.Context, request ReadyConstraints) (readyComparison, error) {
	var groups []readyGroup
	var raw json.RawMessage
	var err error
	level, standard := map[int]int{110000: 0, 180000: 1, 550000: 2, 600000: 3, 780000: 5}[request.Minimum]
	if standard {
		raw, err = c.ReadyBuildV4(ctx, ReadyBuildParams{Lv: level})
	} else {
		raw, err = c.DIYReadyBuild(ctx, DIYReadyBuildParams{Zb: request.Minimum, IsBb: 1, IsGun: 1, IsGun2Off: 1, IsHj: 1, IsSq: 1, IsTk: 1, IsXg: 1})
	}
	if err != nil {
		return readyComparison{}, err
	}
	var cached struct {
		Stale bool            `json:"_stale"`
		At    string          `json:"_cached_at"`
		Data  json.RawMessage `json:"data"`
	}
	_ = json.Unmarshal(raw, &cached)
	if cached.Stale {
		raw = cached.Data
	}
	if standard {
		if err := json.Unmarshal(raw, &groups); err != nil {
			return readyComparison{}, fmt.Errorf("市场配装响应格式有误")
		}
	} else {
		var plan ReadyPlan
		if err := json.Unmarshal(raw, &plan); err != nil {
			return readyComparison{}, fmt.Errorf("自定义配装响应格式有误")
		}
		groups = []readyGroup{{Name: "自定义门槛", Plans: []ReadyPlan{plan}}}
	}
	comparison := compareReadyPlans(request, groups)
	for index := range comparison.Quotes {
		comparison.Quotes[index].Stale = cached.Stale
		if cached.Stale {
			comparison.Quotes[index].UpdatedAt = cached.At
		}
	}
	return comparison, nil
}

func compareReadyPlans(request ReadyConstraints, groups []readyGroup) readyComparison {
	out := readyComparison{Constraints: request, Quotes: []readyQuote{}}
	seen := make(map[string]bool)
	for _, group := range groups {
		if strings.Contains(group.Name, "兑换") {
			continue
		}
		for _, plan := range group.Plans {
			out.Considered++
			if plan.Value < max(group.Minimum, request.Minimum) || plan.Price <= 0 || !plan.hasEveryItem(false) {
				continue
			}
			quote, ok := priceReadyPlan(request, plan)
			if !ok {
				continue
			}
			identity, _ := json.Marshal(quote.Items)
			key := fmt.Sprintf("%d/%d/%s", quote.Value, quote.CashToSpend, identity)
			if seen[key] {
				continue
			}
			seen[key] = true
			quote.Strategy, quote.UpdatedAt = group.Name, group.Updated
			out.Quotes = append(out.Quotes, quote)
		}
	}
	slices.SortStableFunc(out.Quotes, func(a, b readyQuote) int {
		if a.CashToSpend != b.CashToSpend {
			return a.CashToSpend - b.CashToSpend
		}
		return b.Value - a.Value
	})
	if len(out.Quotes) > 3 {
		out.Quotes = out.Quotes[:3]
	}
	if len(out.Quotes) == 0 {
		out.Note = "当前数据源的候选里没有满足全部条件且可核价的方案。可调整现金上限或锁定项重新查询。"
	} else {
		out.Note = "现金支出按当前报价扣除明确已拥有的物品，入场战备值沿用原方案。实际成交价以游戏内为准。"
	}
	return out
}

func priceReadyPlan(request ReadyConstraints, plan ReadyPlan) (readyQuote, bool) {
	owned := make(map[string]int, len(request.Owned))
	for _, name := range request.Owned {
		owned[strings.ToLower(strings.TrimSpace(name))]++
	}
	for _, locked := range request.Locked {
		if !slices.ContainsFunc(plan.Items, func(item ReadyItem) bool {
			return strings.EqualFold(strings.TrimSpace(item.Slot), strings.TrimSpace(locked.Slot)) &&
				strings.EqualFold(strings.TrimSpace(item.Name), strings.TrimSpace(locked.Name))
		}) {
			return readyQuote{}, false
		}
	}
	quote := readyQuote{Value: plan.Value, MarketCash: plan.Price, Items: make([]readyQuoteItem, 0, len(plan.Items))}
	var itemSum int64
	for _, item := range plan.Items {
		if item.Price < 0 || item.Price > 1000000000 {
			return readyQuote{}, false
		}
		itemSum += int64(item.Price)
		name := strings.ToLower(strings.TrimSpace(item.Name))
		inStock := owned[name] > 0
		if inStock {
			if item.Price <= 0 || quote.OwnedSavings > plan.Price-item.Price {
				return readyQuote{}, false
			}
			owned[name]--
			quote.OwnedSavings += item.Price
		}
		quote.Items = append(quote.Items, readyQuoteItem{ReadyItem: item, Owned: inStock})
	}
	if quote.OwnedSavings > 0 && itemSum != int64(plan.Price) {
		return readyQuote{}, false
	}
	quote.CashToSpend = quote.MarketCash - quote.OwnedSavings
	return quote, request.CashBudget == nil || quote.CashToSpend <= *request.CashBudget
}
