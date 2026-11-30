package deltaapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"yhagent-server/internal/data/cache"
)

func TestMarketFallbackAndDailyScope(t *testing.T) {
	const token = "private/special&token"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"code":1,"msg":%q}`, "token="+r.URL.Query().Get("token")+" escaped="+url.QueryEscape(token))
	}))
	defer upstream.Close()
	client := NewClient(token, upstream.URL).WithCache(cache.NewCache())
	ctx := context.Background()
	key, _ := cacheScope(pathItemList, nil, time.Now())
	client.memCache.SetWithFallback(key, json.RawMessage(`{"price":42000}`), -time.Second, time.Minute)
	data, err := client.doGet(ctx, pathItemList, nil, time.Minute)
	if err != nil || !strings.Contains(string(data), `"_stale":true`) || !strings.Contains(string(data), `"_cached_at"`) || !strings.Contains(string(data), "42000") {
		t.Fatalf("stale fallback = %s, %v", data, err)
	}
	client.memCache.SetWithFallback(key, json.RawMessage(`{"price":42000}`), -time.Hour, time.Minute)
	if _, err = client.doGet(ctx, pathItemList, nil, time.Minute); err == nil || strings.Contains(err.Error(), token) || strings.Contains(err.Error(), url.QueryEscape(token)) {
		t.Fatalf("expected safe failure when fallback expired: %v", err)
	}
	before := time.Date(2026, 11, 30, 15, 59, 59, 0, time.UTC)
	for _, endpoint := range []string{pathKeysDay, pathAmmoDay, pathMapPassword} {
		a, fallback := cacheScope(endpoint, nil, before)
		b, _ := cacheScope(endpoint, nil, before.Add(time.Second))
		if a == b || fallback != 0 {
			t.Fatalf("wrong daily scope for %s", endpoint)
		}
		a, _ = cacheScope(endpoint, nil, time.Now())
		client.memCache.SetWithFallback(a, json.RawMessage(`[1]`), -time.Second, time.Hour)
		if _, err := client.doGet(ctx, endpoint, nil, time.Minute); err == nil {
			t.Fatal("daily endpoint served stale data")
		}
	}
}

func TestTransportErrorHidesURLToken(t *testing.T) {
	const token = "private/special&token"
	client := NewClient(token, "http://127.0.0.1:0")
	_, err := client.doGet(context.Background(), pathItemList, nil, time.Minute)
	if err == nil || strings.Contains(err.Error(), "token=") || strings.Contains(err.Error(), "127.0.0.1") {
		t.Fatalf("raw transport error escaped: %v", err)
	}
}

func TestFlightKeepsOtherWaitersAndCancelsWhenLastLeaves(t *testing.T) {
	var group flightGroup
	started, finish := make(chan struct{}), make(chan struct{})
	firstCtx, cancelFirst := context.WithCancel(context.Background())
	defer cancelFirst()
	first := make(chan error, 1)
	go func() {
		_, err := group.Do(firstCtx, "price", func(ctx context.Context) (json.RawMessage, error) {
			close(started)
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-finish:
				return json.RawMessage(`42`), nil
			}
		})
		first <- err
	}()
	<-started
	second := make(chan error, 1)
	go func() {
		value, err := group.Do(context.Background(), "price", func(context.Context) (json.RawMessage, error) {
			return nil, errors.New("unnecessary second upstream call")
		})
		if err == nil && string(value) != "42" {
			err = errors.New("wrong shared result")
		}
		second <- err
	}()
	deadline := time.Now().Add(time.Second)
	for {
		group.mu.Lock()
		count := group.m["price"].waiters
		group.mu.Unlock()
		if count == 2 {
			break
		}
		if time.Now().After(deadline) {
			cancelFirst()
			t.Fatal("second waiter did not join")
		}
		time.Sleep(time.Millisecond)
	}
	cancelFirst()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	close(finish)
	if err := <-second; err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancelled, joined := make(chan struct{}), make(chan struct{})
	go func() {
		_, _ = group.Do(ctx, "solo", func(work context.Context) (json.RawMessage, error) {
			close(joined)
			<-work.Done()
			close(cancelled)
			return nil, work.Err()
		})
	}()
	<-joined
	cancel()
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("upstream wasn't cancelled")
	}
}

func TestReadyComparisonSeparatesBudgetAndReadyValue(t *testing.T) {
	budget := 40000
	request := ReadyConstraints{Minimum: 180000, CashBudget: &budget, Owned: []string{"护甲甲"}, Locked: []ReadyItem{{Slot: "武器", Name: "武器乙"}}}
	base := ReadyPlan{Value: 181000, Price: 90000, Items: []ReadyItem{{Name: "护甲甲", Slot: "护甲", Price: 50000}, {Name: "武器乙", Slot: "武器", Price: 40000}}}
	for _, check := range []struct {
		name   string
		change func(*ReadyPlan)
		want   int
	}{
		{"owned-discount", func(*ReadyPlan) {}, 1},
		{"below-minimum", func(plan *ReadyPlan) { plan.Value = 179999 }, 0},
		{"lock-mismatch", func(plan *ReadyPlan) { plan.Items[1].Name = "武器丙" }, 0},
		{"cash-over-budget", func(plan *ReadyPlan) { plan.Price++; plan.Items[1].Price++ }, 0},
		{"unknown-stock-value", func(plan *ReadyPlan) { plan.Items[0].Price = 0 }, 0},
		{"inconsistent-quote", func(plan *ReadyPlan) { plan.Items[0].Price++ }, 0},
		{"exchange-excluded", func(plan *ReadyPlan) { plan.Items[0].Exchange = "兑换条件" }, 0},
	} {
		t.Run(check.name, func(t *testing.T) {
			plan := base
			plan.Items = append([]ReadyItem(nil), base.Items...)
			check.change(&plan)
			out := compareReadyPlans(request, []readyGroup{{Name: "市场", Plans: []ReadyPlan{plan}}})
			if len(out.Quotes) != check.want {
				t.Fatalf("quotes %+v", out)
			}
			if check.want == 1 && (out.Quotes[0].CashToSpend != 40000 || out.Quotes[0].Value != 181000) {
				t.Fatal(out)
			}
		})
	}
}
