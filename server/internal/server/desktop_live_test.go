package server

import (
	"strings"
	"testing"
)

func TestDesktopLiveTurn(t *testing.T) {
	for _, item := range []struct {
		text string
		want bool
	}{
		{"别忘了带装备", false}, {"你在干啥", false}, {"小小轩你好矮", false},
		{"这枪有点离谱", false}, {"我们今天打得怎么样？", false},
		{"夜视仪怎么开", true}, {"M4A1 多少钱", true}, {"预算 5 万有什么建议", true},
		{"帮我查一下大坝的开门密码", true},
	} {
		normalized, lookup := desktopLiveTurn(item.text)
		if lookup != item.want || !strings.Contains(normalized, item.text) {
			t.Errorf("%s: lookup = %v, want %v", item.text, lookup, item.want)
		}
	}
	message := "自然点名并介绍能力。" + desktopLiveDelimiter + `[{"name":"晚上总是吃不饱","text":"别忘了带装备"},{"name":"有没有配装建议","text":"你在干啥","uid":"123"}]`
	normalized, lookup := desktopLiveTurn(message)
	want := desktopLiveDelimiter + `[{"name":"晚上总是吃不饱","text":"别忘了带装备"},{"name":"有没有配装建议","text":"你在干啥"}]`
	if lookup || normalized != want {
		t.Fatalf("expected names as context without tool lookup or other metadata: %q, lookup %v", normalized, lookup)
	}
}
