package main

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func readString(t *testing.T, name string, lines ...string) *trace {
	t.Helper()
	i := slices.IndexFunc(sources, func(s source) bool { return s.name == name })
	tr, err := readTrace(sources[i], strings.NewReader(strings.Join(lines, "\n")))
	if err != nil {
		t.Fatal(err)
	}
	return tr
}

func outline(tr *trace) []string {
	var out []string
	for _, it := range tr.Items {
		s := it.Kind + " " + it.Who + " " + it.Name + it.Text
		if it.Prompt {
			s += " prompt"
		}
		if it.Result != nil && it.Result.Error {
			s += " failed"
		}
		out = append(out, s)
	}
	return out
}

func check(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s:\n got %+v\nwant %+v", what, got, want)
	}
}

func TestReadClaude(t *testing.T) {
	tr := readString(t, "claude",
		`{"type":"mode"}`,
		`{"type":"user","isMeta":true,"message":{"content":"meta"}}`,
		`{"type":"user","timestamp":"2026-01-01T00:00:00Z","message":{"content":"fix it"}}`,
		`{"type":"assistant","timestamp":"2026-01-01T00:00:01Z","message":{"id":"m1","model":"x","usage":{"input_tokens":1,"cache_creation_input_tokens":2,"cache_read_input_tokens":3,"output_tokens":4},"content":[{"type":"thinking","thinking":"hmm"},{"type":"tool_use","id":"t1","name":"Edit","input":{"z":1,"file_path":"a.go","old_string":"x","new_string":"y","a":2}}]}}`,
		`{"type":"user","timestamp":"2026-01-01T00:00:03Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},"toolUseResult":{"agentId":"7","filePath":"a.go","structuredPatch":[{"lines":["-x","+y","+z"," c"]}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"ls","description":"List"}}]}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","is_error":true}]},"toolUseResult":"Error"}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t9"}]}}`,
		`{"type":"system","subtype":"turn_duration","durationMs":5}`,
		`{"type":"cost-state","totalCostUSD":2}`,
		`{"type":"assistant","message":{"content":"done"}}`,
		`{"type":"new-thing","x":1}`,
		`not json`)
	check(t, "items", outline(tr), []string{"text User (meta) meta", "text User fix it prompt", "thinking Assistant hmm",
		"tool Assistant Edit", "tool Assistant Bash failed", "result User ", "text Assistant done", "event  new-thing", "event  unparsed linenot json"})
	edited := tr.Items[3]
	check(t, "tool", edited.Tool, &tool{Title: "a.go", Edits: []edit{{"a.go", 2, 1}}, Input: []block{
		{Kind: kindText, Style: "del", Text: "x"}, {Kind: kindText, Style: "add", Text: "y"},
		{Kind: kindOther, Data: json.RawMessage(`{"z":1,"a":2}`)}}})
	check(t, "result", edited.Result, &result{Agent: "7", Blocks: []block{{Kind: kindText, Text: "ok"}}})
	check(t, "lines", edited.Lines, []int{4, 5})
	check(t, "end", edited.End, "2026-01-01T00:00:03Z")
	check(t, "usage", edited.Usages, []usage{{"m1", 1, 2, 3, 4}})
	check(t, "took", tr.Items[5].Took, 5.0)
	check(t, "cost", tr.Cost, &cost{USD: 2, Stale: true})
	check(t, "hidden", tr.Hidden, 3)
	check(t, "models", tr.Models, []string{"x"})
	check(t, "range", []string{tr.Start, tr.End}, []string{"2026-01-01T00:00:00Z", "2026-01-01T00:00:03Z"})
}

func TestReadCodex(t *testing.T) {
	item := func(payload string) string {
		return `{"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":` + payload + `}`
	}
	tokens := `{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":2},"total_token_usage":{"total_tokens":12}}}}`
	tr := readString(t, "codex",
		`{"timestamp":"2026-01-01T00:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		item(`{"type":"message","role":"developer","content":[{"type":"input_text","text":"rules"}]}`),
		item(`{"type":"message","role":"user","content":[{"type":"input_text","text":"context"}]}`),
		item(`{"type":"message","role":"user","content":[{"type":"input_text","text":"fix it"},{"type":"input_image","image_url":"data:image/png;base64,AAAA"}]}`),
		`{"type":"event_msg","payload":{"type":"user_message","message":"fix it\n"}}`,
		item(`{"type":"function_call","call_id":"1","name":"exec_command","arguments":"{\"cmd\":\"ls\"}"}`), tokens, tokens,
		item(`{"type":"function_call_output","call_id":"1","output":"Process exited with code 1\nOutput:\nProcess exited with code 0"}`),
		item(`{"type":"custom_tool_call","call_id":"2","name":"apply_patch","input":"*** Update File: a.go\n-x\n+y\n*** Add File: b.go\n+1"}`),
		item(`{"type":"custom_tool_call_output","call_id":"2","output":"{\"output\":\"ok\",\"metadata\":{\"exit_code\":0}}"}`),
		item(`{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}`),
		`{"timestamp":"2026-01-01T00:00:09Z","type":"event_msg","payload":{"type":"task_complete"}}`)
	check(t, "items", outline(tr), []string{"text Developer rules", "text User (context) context", "text User fix it prompt", "image User  prompt",
		"tool Assistant exec_command failed", "tool Assistant apply_patch", "text Assistant done"})
	check(t, "image", tr.Items[3].Image, &image{"image/png", "AAAA"})
	check(t, "command", tr.Items[4].Tool.Input, []block{{Kind: kindText, Style: "command", Text: "ls"}})
	check(t, "usage", tr.Items[4].Usages, []usage{{ID: "line 7", Input: 6, Read: 4, Output: 2}})
	check(t, "edits", tr.Items[5].Tool.Edits, []edit{{"a.go", 1, 1}, {"b.go", 1, 0}})
	check(t, "output", tr.Items[5].Result.Blocks, []block{{Kind: kindText, Text: "ok"}})
	check(t, "took", tr.Items[6].Took, 9000.0)
}

func TestServeTrace(t *testing.T) {
	h, _ := setup(t)
	for p, want := range map[string]int{
		"claude/p/s1.jsonl": 200, "codex/2026/02/01/rollout-c1.jsonl": 200,
		"claude/p/s1/tool-results/a.txt": 400,
		"claude/p/link.jsonl":            404, "claude/../secret.jsonl": 404, "other/x.jsonl": 404, "": 404,
	} {
		w := get(h, "/api/trace?path="+p, "localhost")
		if w.Code != want {
			t.Errorf("%q: got %d, want %d", p, w.Code, want)
		}
		if want == 200 && !json.Valid(w.Body.Bytes()) {
			t.Errorf("%q: invalid JSON", p)
		}
	}
}
