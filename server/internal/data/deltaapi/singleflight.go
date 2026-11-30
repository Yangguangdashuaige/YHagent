// internal/data/deltaapi/singleflight.go
//
// 极简 singleflight（仅用标准库实现，不引入 golang.org/x/sync）：
// 同一时刻相同 key 的并发调用只会真正执行一次，其余调用等待并共享同一份结果。
// 服务端化以后，缓存恰好过期的瞬间即使有几百个玩家同时查询同一物品，
// 上游三角洲接口也只会被打到一次，避免缓存击穿浪费接口资源点。
package deltaapi

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
)

type flightCall struct {
	done    chan struct{}
	val     json.RawMessage
	err     error
	waiters int
	cancel  context.CancelFunc
}

type flightGroup struct {
	mu sync.Mutex
	m  map[string]*flightCall
}

// Do 同 key 并发合并：首个调用执行 fn 并共享结果（含错误），后续调用阻塞等待
func (g *flightGroup) Do(ctx context.Context, key string, fn func(context.Context) (json.RawMessage, error)) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	g.mu.Lock()
	if g.m == nil {
		g.m = make(map[string]*flightCall)
	}
	c := g.m[key]
	if c == nil {
		work, cancel := context.WithCancel(context.WithoutCancel(ctx))
		c = &flightCall{done: make(chan struct{}), cancel: cancel}
		g.m[key] = c
		go func() {
			defer cancel()
			defer func() {
				if recover() != nil {
					c.err = errors.New("上游查询意外终止")
				}
				g.mu.Lock()
				if g.m[key] == c {
					delete(g.m, key)
				}
				close(c.done)
				g.mu.Unlock()
			}()
			c.val, c.err = fn(work)
		}()
	}
	c.waiters++
	g.mu.Unlock()

	select {
	case <-c.done:
		return c.val, c.err
	case <-ctx.Done():
		g.mu.Lock()
		c.waiters--
		if c.waiters == 0 && g.m[key] == c {
			delete(g.m, key)
			c.cancel()
		}
		g.mu.Unlock()
		return nil, ctx.Err()
	}
}
