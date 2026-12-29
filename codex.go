package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

var codexLabels = labels{Edits: "apply_patch", Shell: "exec_command", NoCost: "not recorded"}

// Codex logs messages both as response_item and as event_msg; the event copies
// are hidden.
var codexHidden = set("session_meta", "turn_context", "event_msg/user_message", "event_msg/agent_message",
	"event_msg/agent_reasoning", "event_msg/token_count", "event_msg/task_started", "event_msg/task_complete",
	"response_item/ghost_snapshot")

type codexRecord struct {
	Type      string
	Timestamp string
	Payload   json.RawMessage
	Content   json.RawMessage
	p         codexPayload
}

type codexPayload struct {
	Type      string
	Role      string
	Model     string
	Name      string
	CallID    string `json:"call_id"`
	Message   json.RawMessage
	Content   json.RawMessage
	Summary   []struct{ Text string }
	Arguments json.RawMessage
	Input     json.RawMessage
	Output    json.RawMessage
	Info      struct {
		Last *struct {
			Input  int64 `json:"input_tokens"`
			Cached int64 `json:"cached_input_tokens"`
			Output int64 `json:"output_tokens"`
		} `json:"last_token_usage"`
		Total struct {
			Tokens int64 `json:"total_tokens"`
		} `json:"total_token_usage"`
	}
}

func (o *codexRecord) kind() string {
	switch {
	case o.p.Type != "":
		return o.Type + "/" + o.p.Type
	case o.Type == "":
		return "unknown"
	}
	return o.Type
}

func codexPreview(o *codexRecord, raw json.RawMessage) string {
	if s, ok := asString(o.p.Message); ok {
		return clip(s)
	}
	if present(o.p.Content) {
		return preview(o.p.Content)
	}
	if present(o.Payload) {
		return preview(omit(o.Payload, "type"))
	}
	return preview(raw)
}

func readCodex(c *conversation, recs []*record) {
	decoded := make([]*codexRecord, len(recs))
	prompts := map[string]bool{}
	for i, rec := range recs {
		var o codexRecord
		if !rec.decode(&o) {
			continue
		}
		if len(o.Payload) > 0 {
			_ = json.Unmarshal(o.Payload, &o.p)
		}
		decoded[i] = &o
		rec.Time, rec.Kind, rec.Preview = o.Timestamp, o.kind(), codexPreview(&o, rec.raw)
		if rec.Kind == "event_msg/user_message" {
			s, _ := asString(o.p.Message)
			prompts[strings.TrimSpace(s)] = true
		}
	}

	calls := map[string]*item{}
	started := ""
	var total int64
	for i, rec := range recs {
		o := decoded[i]
		if o == nil {
			c.unparsed(rec)
			continue
		}
		p := &o.p
		switch kind := rec.Kind; {
		case kind == "response_item/message":
			readCodexMessage(c, rec, p, prompts)
		case kind == "response_item/reasoning":
			c.add(rec, "Assistant", block{Kind: kindThinking, Text: codexReasoning(p)})
		case kind == "response_item/function_call" || kind == "response_item/custom_tool_call":
			it := c.add(rec, "Assistant", block{Kind: kindTool, Name: p.Name})
			input := p.Input
			if present(p.Arguments) {
				input = p.Arguments
				if s, ok := asString(input); ok && json.Valid([]byte(s)) {
					input = bytes.TrimSpace([]byte(s))
				}
			}
			it.Tool = toolInput(input, codexArguments(p.Name))
			if s, ok := asString(input); ok && p.Name == "apply_patch" {
				it.Tool.Edits = patchEdits(s)
			}
			calls[p.CallID] = it
		case kind == "response_item/function_call_output" || kind == "response_item/custom_tool_call_output":
			res := codexOutput(p.Output)
			if call := calls[p.CallID]; call != nil && call.Result == nil {
				call.finish(rec, res)
				if res.Error {
					call.Tool.Edits = nil // the patch was not applied
				}
				continue
			}
			c.add(rec, "User", block{Kind: kindResult}).Result = res
		case o.Type == "response_item" && !codexHidden[kind]:
			c.add(rec, "Assistant", otherBlock(p.Type, o.Payload))
		case o.Type == "compacted":
			s, _ := asString(p.Message)
			c.add(rec, "User", block{Kind: kindText, Text: s}).Who = "Compaction summary"
		default:
			if o.Type == "turn_context" {
				c.model(p.Model)
			}
			if kind == "event_msg/task_started" {
				started = o.Timestamp
			}
			if u := p.Info.Last; kind == "event_msg/token_count" && u != nil {
				if it := lastAssistant(c.Items); it != nil && p.Info.Total.Tokens != total {
					it.Usages = append(it.Usages, usage{ID: fmt.Sprintf("line %d", rec.Line),
						Input: u.Input - u.Cached, Read: u.Cached, Output: u.Output})
				}
				total = p.Info.Total.Tokens
			}
			if codexHidden[kind] {
				c.Hidden++
			} else {
				it := c.event(rec)
				if s, ok := asString(o.Content); ok {
					it.Text, it.Data = s, nil
				}
			}
			if kind == "event_msg/task_complete" || kind == "event_msg/turn_aborted" {
				if len(c.Items) > 0 {
					c.took(milliseconds(started, o.Timestamp))
					started = ""
				}
			}
		}
	}
}

func readCodexMessage(c *conversation, rec *record, p *codexPayload, prompts map[string]bool) {
	blocks := contentBlocks(p.Content, codexContent)
	if p.Role == "assistant" {
		for _, b := range blocks {
			c.add(rec, "Assistant", b)
		}
		return
	}
	role, who, typed := "Developer", "Developer", false
	if p.Role == "user" {
		role, who, typed = "User", "User", typedPrompt(blocks, prompts)
		if !typed {
			who = "User (context)"
		}
	}
	for _, b := range blocks {
		it := c.add(rec, role, b)
		it.Who, it.Prompt = who, typed
	}
}

// typedPrompt tells what the user typed from context that Codex adds in the
// user's name.
func typedPrompt(blocks []block, prompts map[string]bool) bool {
	var texts []string
	for _, b := range blocks {
		if b.Kind == kindText {
			texts = append(texts, strings.TrimSpace(b.Text))
		}
	}
	if len(prompts) == 0 {
		return len(texts) == 0 || !strings.HasPrefix(texts[0], "<")
	}
	for _, t := range texts {
		if prompts[t] {
			return true
		}
	}
	return prompts[strings.Join(texts, "\n")]
}

func codexReasoning(p *codexPayload) string {
	var texts []string
	for _, s := range p.Summary {
		if s.Text != "" {
			texts = append(texts, s.Text)
		}
	}
	var content []struct{ Text string }
	_ = json.Unmarshal(p.Content, &content)
	for _, s := range content {
		if s.Text != "" {
			texts = append(texts, s.Text)
		}
	}
	return strings.Join(texts, "\n\n")
}

func lastAssistant(items []*item) *item {
	for i := len(items) - 1; i >= 0; i-- {
		if items[i].Role == "Assistant" {
			return items[i]
		}
	}
	if len(items) == 0 {
		return nil
	}
	return items[len(items)-1]
}

func codexContent(raw json.RawMessage) block {
	var b struct {
		Type     string
		Text     string
		ImageURL string `json:"image_url"`
	}
	_ = json.Unmarshal(raw, &b)
	switch b.Type {
	case "input_text", "output_text", "text":
		return block{Kind: kindText, Text: b.Text}
	case "input_image":
		if rest, ok := strings.CutPrefix(b.ImageURL, "data:"); ok {
			if mediaType, data, ok := strings.Cut(rest, ";base64,"); ok {
				return block{Kind: kindImage, Image: &image{mediaType, data}}
			}
		}
	}
	return otherBlock(b.Type, raw)
}

func codexArguments(name string) func(*arguments) {
	return func(in *arguments) {
		if name == "exec_command" {
			if v, ok := in.take("cmd"); ok {
				in.show("command", v[0])
			}
		}
	}
}

var (
	exitCode    = regexp.MustCompile(`Process exited with code (-?\d+)`)
	toolFailed  = regexp.MustCompile(`^\w+ failed for `)
	patchedFile = regexp.MustCompile(`^\*\*\* (?:Add|Update|Delete) File: (.*)$`)
)

// codexOutput reads a tool's output, which may be text, a list of blocks, or
// JSON inside a string. Errors are not marked, so look for a failing exit code.
func codexOutput(raw json.RawMessage) *result {
	text, isText := asString(raw)
	value := raw
	if isText && json.Valid([]byte(text)) {
		value = bytes.TrimSpace([]byte(text))
	}
	if len(value) > 0 && value[0] == '[' {
		var types []struct{ Type string }
		_ = json.Unmarshal(value, &types)
		typed := len(types) > 0
		for _, t := range types {
			typed = typed && t.Type != ""
		}
		if typed {
			return &result{Blocks: contentBlocks(value, codexContent)}
		}
	}
	if len(value) > 0 && value[0] == '{' {
		var v struct {
			Output   *string
			Metadata struct {
				ExitCode int `json:"exit_code"`
			}
		}
		_ = json.Unmarshal(value, &v)
		if v.Output != nil {
			return &result{Error: v.Metadata.ExitCode != 0, Blocks: []block{{Kind: kindText, Text: *v.Output}}}
		}
	}
	if !isText && present(raw) {
		var b bytes.Buffer
		_ = json.Indent(&b, raw, "", "  ")
		text = b.String()
	}
	head, _, _ := strings.Cut(text, "\nOutput:")
	failed := toolFailed.MatchString(text)
	if m := exitCode.FindStringSubmatch(head); m != nil {
		failed = m[1] != "0"
	}
	return &result{Error: failed, Blocks: []block{{Kind: kindText, Text: text}}}
}

func patchEdits(patch string) []edit {
	var edits []edit
	for line := range strings.SplitSeq(patch, "\n") {
		if m := patchedFile.FindStringSubmatch(line); m != nil {
			edits = append(edits, edit{Path: m[1]})
		} else if n := len(edits) - 1; n >= 0 {
			switch {
			case strings.HasPrefix(line, "+"):
				edits[n].Added++
			case strings.HasPrefix(line, "-"):
				edits[n].Removed++
			}
		}
	}
	return edits
}
