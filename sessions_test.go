package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const trace = `{"type":"mode","mode":"normal"}
{"type":"user","isMeta":true,"cwd":"/work/x","timestamp":"2026-01-02T00:00:00Z","message":{"content":"meta"}}
{"type":"user","timestamp":"2026-01-01T00:00:00Z","message":{"content":"<command-name>/clear</command-name>"}}
{"type":"user","timestamp":"2026-01-03T00:00:00Z","message":{"content":[{"type":"text","text":"hello\n there"}]}}
{"type":"ai-title","aiTitle":"old"}
not json
{"type":"ai-title","aiTitle":"new"}
{"type":"assistant","timestamp":5,"message":{"content":[]}}`

func setup(t *testing.T) (http.Handler, string) {
	t.Helper()
	base := t.TempDir()
	dir := filepath.Join(base, "projects")
	write := func(p, content string) {
		p = filepath.Join(base, p)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("secret.jsonl", "secret")
	write("projects/p/s1.jsonl", trace)
	write("projects/p/s1/tool-results/a.txt", "output")
	write("projects/p/s2/subagents/agent-1.jsonl", trace)
	write("projects/p/memory/MEMORY.md", "memory")
	write("projects/p/sessions-index.json", "{}")
	if err := os.Symlink(filepath.Join(base, "secret.jsonl"), filepath.Join(dir, "p", "link.jsonl")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	return newHandler(newStore(root), "127.0.0.1"), dir
}

func get(h http.Handler, target, host string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", target, nil)
	r.Host = host
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func list(t *testing.T, h http.Handler) map[string]session {
	t.Helper()
	var ss []session
	if err := json.Unmarshal(get(h, "/api/sessions", "localhost").Body.Bytes(), &ss); err != nil {
		t.Fatal(err)
	}
	out := map[string]session{}
	for _, s := range ss {
		out[s.ID] = s
	}
	return out
}

func TestSessions(t *testing.T) {
	h, dir := setup(t)
	ss := list(t, h)
	if len(ss) != 2 {
		t.Fatalf("got %d sessions: %+v", len(ss), ss)
	}
	want := meta{Cwd: "/work/x", Title: "new", FirstPrompt: "hello there", Start: "2026-01-01T00:00:00Z", End: "2026-01-03T00:00:00Z"}
	if ss["s1"].meta != want {
		t.Errorf("meta = %+v, want %+v", ss["s1"].meta, want)
	}
	if f := ss["s1"].Files; len(f) != 1 || f[0].Path != "p/s1/tool-results/a.txt" {
		t.Errorf("files = %+v", f)
	}
	if p := ss["s2"].Path; p != "p/s2/subagents/agent-1.jsonl" {
		t.Errorf("s2 path = %q", p)
	}

	updated := trace + "\n" + `{"type":"custom-title","customTitle":"mine"}`
	if err := os.WriteFile(filepath.Join(dir, "p", "s1.jsonl"), []byte(updated), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := list(t, h)["s1"].Title; got != "mine" {
		t.Errorf("title after change = %q", got)
	}
}

func TestFile(t *testing.T) {
	h, _ := setup(t)
	for p, want := range map[string]int{
		"p/s1.jsonl":                 200,
		"p/s1/tool-results/a.txt":    200,
		"p/s1":                       404,
		"p/s1/tool-results":          404,
		"p/missing.jsonl":            404,
		"p/memory/MEMORY.md":         404,
		"p/sessions-index.json":      404,
		"p/link.jsonl":               404,
		"../secret.jsonl":            404,
		"p/../../secret.jsonl":       404,
		"p/s1/../../../secret.jsonl": 404,
		"/etc/passwd":                404,
		"":                           404,
	} {
		w := get(h, "/api/file?path="+url.QueryEscape(p), "localhost:7777")
		if w.Code != want {
			t.Errorf("%q: got %d, want %d", p, w.Code, want)
		}
		if strings.Contains(w.Body.String(), "secret") {
			t.Errorf("%q leaked", p)
		}
	}
	if got := get(h, "/api/file?path=p/s1.jsonl", "localhost").Body.String(); got != trace {
		t.Errorf("file not served verbatim: %q", got)
	}
}

func TestHost(t *testing.T) {
	h, _ := setup(t)
	for host, want := range map[string]int{
		"localhost:7777": 200, "127.0.0.1:7777": 200, "[::1]:7777": 200,
		"evil.example:7777": 403, "localhost.evil.example": 403, "": 403,
	} {
		if got := get(h, "/", host).Code; got != want {
			t.Errorf("host %q: got %d, want %d", host, got, want)
		}
	}
}
