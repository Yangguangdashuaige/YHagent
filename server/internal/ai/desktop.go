package ai

import (
	"context"

	"github.com/volcengine/ark-runtime-go/arkruntime/model/chat"
)

type DesktopControls struct {
	Prompt      string
	Observation string
	Live        bool
	LiveLookup  bool
	Tools       map[string]chat.ChatCompletionTool
	Call        func(context.Context, string, chat.ChatCompletionMessageToolCall) (string, *UserImage)
}

func liveGameTool(name string) bool {
	switch name {
	case "search_knowledge", "delta_price", "delta_all_item_info", "delta_all_item_price",
		"delta_ammo_day_price", "delta_gun_build", "delta_gun_build_advisor", "delta_gun_build_code",
		"delta_diy_ready_build", "delta_ready_build_v", "delta_ready_compare", "delta_season_task",
		"delta_season_task_s", "delta_map_password", "delta_market_items", "delta_item_list",
		"delta_item_list_pro", "delta_item_filter_keys", "delta_keys_day_price", "delta_exchange_cost",
		"delta_exchange_ammo_profit", "delta_ammo_pack_profit", "delta_manufacture_profit":
		return true
	default:
		return false
	}
}

type desktopKey struct{}

func WithDesktopControls(ctx context.Context, controls DesktopControls) context.Context {
	return context.WithValue(ctx, desktopKey{}, controls)
}
