package ai

import (
	"context"

	"github.com/volcengine/ark-runtime-go/arkruntime/model/chat"
)

type DesktopControls struct {
	Prompt      string
	Observation string
	Live        bool
	Tools       map[string]chat.ChatCompletionTool
	Call        func(context.Context, string, chat.ChatCompletionMessageToolCall) (string, *UserImage)
}

type desktopKey struct{}

func WithDesktopControls(ctx context.Context, controls DesktopControls) context.Context {
	return context.WithValue(ctx, desktopKey{}, controls)
}
