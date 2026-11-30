package openaicompat

import (
	"errors"
	"testing"
	"time"
)

func TestRelayUsesDefaultTTLAndBindsOneReceiptToOwner(t *testing.T) {
	f := NewFacade(nil, nil, Config{})
	defer close(f.relays.closed)
	if f.relays.ttl != defaultPendingTTL {
		t.Fatalf("TTL=%s", f.relays.ttl)
	}
	owner := relayOwner{uid: 7, sessionID: "desktop-a"}
	f.relays.save("one", owner, nil, nil, nil, false)
	for _, foreign := range []relayOwner{{uid: 8, sessionID: owner.sessionID}, {uid: 7, sessionID: "desktop-b"}} {
		if out, err := f.relays.take("one", foreign); out != nil || !errors.Is(err, ErrRelayOwner) {
			t.Fatalf("foreign request: %v, %v", out, err)
		}
	}
	if out, err := f.relays.take("one", owner); out == nil || err != nil {
		t.Fatalf("owner request: %v, %v", out, err)
	}
	if out, err := f.relays.take("one", owner); out != nil || !errors.Is(err, ErrRelayBusy) {
		t.Fatalf("duplicate request: %v, %v", out, err)
	}
	f.relays.mu.Lock()
	f.relays.turns["expired"] = &relayTurn{owner: owner, expires: time.Now().Add(-time.Second)}
	f.relays.mu.Unlock()
	if out, err := f.relays.take("expired", owner); out != nil || err != nil {
		t.Fatalf("expired request: %v, %v", out, err)
	}
}
