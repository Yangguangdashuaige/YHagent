package ai

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type memoryExtractor func(context.Context, string, string) (string, error)

func (e memoryExtractor) SimpleChat(ctx context.Context, prompt, text string) (string, error) {
	return e(ctx, prompt, text)
}

func TestExplicitMemoryEditWinsOverPendingExtraction(t *testing.T) {
	store, err := NewSQLiteMemoryStore(filepath.Join(t.TempDir(), "profiles.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	agent := NewAgent(nil, WithMemoryStore(store))
	started := make(chan struct{})
	release := make(chan struct{})
	defer close(release)
	agent.memories.client = memoryExtractor(func(_ context.Context, _, text string) (string, error) {
		if !strings.Contains(text, "M14") {
			t.Errorf("unexpected memorized input %q", text)
		}
		close(started)
		<-release
		return `[{"op":"upsert","key":"main_weapon","value":"M14"}]`, nil
	})
	agent.memories.ExtractAsync(7, "我常用 M14")
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("extraction did not start")
	}
	if err := agent.ChangeMemory(7, MemOp{Op: "upsert", Key: "main_weapon", Value: "M7"}); err != nil {
		t.Fatal(err)
	}
	if err := agent.ChangeMemory(7, MemOp{Op: "delete", Key: "main_weapon"}); err != nil {
		t.Fatal(err)
	}
	if block := agent.memories.ProfileBlock(7); block != "" {
		t.Fatal(block)
	}
	if err := agent.ChangeMemory(7, MemOp{Op: "upsert", Key: "main_weapon", Value: "M7"}); err != nil {
		t.Fatal(err)
	}
	release <- struct{}{}
	deadline := time.Now().Add(time.Second)
	for {
		agent.memories.mu.Lock()
		worker := agent.memories.workers[7]
		agent.memories.mu.Unlock()
		if worker == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("extraction did not finish")
		}
		time.Sleep(time.Millisecond)
	}
	if block := agent.memories.ProfileBlock(7); !strings.Contains(block, "M7") || strings.Contains(block, "M14") {
		t.Fatal(block)
	}
	if block := agent.memories.ProfileBlock(8); block != "" {
		t.Fatal("another user can see the preference")
	}
}
