package main

import (
	"encoding/json"
	"strings"
)

var claudeLabels = labels{Edits: "Edit/Write", Shell: "Bash", NoCost: "not recorded yet", CacheWrites: true}

var claudeHidden = set("attachment", "data-flow-records", "api-request", "api-request-blob", "api-request-shape",
	"api-request-route", "mode", "permission-mode", "session-owner", "last-prompt", "atis-latch", "ai-title", "custom-title",
	"file-history-snapshot", "file-history-delta", "tools-used", "call-started", "cost-state", "queue-operation", "derived-from",
	"system/turn_duration", "system/away_summary")

type claudeRecord struct {
	Type                string
	Subtype             string
	Timestamp           string
	UUID                string
	IsMeta              bool
	IsSidechain         bool
	IsCompactSummary    bool
	IsAPIErrorMessage   bool
	DurationMs          float64
	TotalCostUSD        *float64
	HasUnknownModelCost bool
	Content             json.RawMessage
	Message             struct {
		ID      string
		Model   string
		Content json.RawMessage
		Usage   *struct {
			Input  int64 `json:"input_tokens"`
			Write  int64 `json:"cache_creation_input_tokens"`
			Read   int64 `json:"cache_read_input_tokens"`
			Output int64 `json:"output_tokens"`
		}
	}
	Attachment struct {
		Type   string
		Prompt json.RawMessage
	}
	ToolUseResult claudeToolResult
}

type claudeToolResult struct {
	AgentID         string
	FilePath        string
	Type            string
	Content         json.RawMessage
	StructuredPatch []struct{ Lines []string }
}

type claudeBlock struct {
	Type      string
	Text      string
	Thinking  string
	ID        string
	Name      string
	Input     json.RawMessage
	ToolUseID string `json:"tool_use_id"`
	IsError   bool   `json:"is_error"`
	Content   json.RawMessage
	Source    struct {
		Type      string
		MediaType string `json:"media_type"`
		Data      string
	}
}

func (o *claudeRecord) kind() string {
	switch {
	case o.Subtype != "":
		return o.Type + "/" + o.Subtype
	case o.Type == "attachment" && o.Attachment.Type != "":
		return "attachment/" + o.Attachment.Type
	case o.Type == "":
		return "unknown"
	}
	return o.Type
}

func claudePreview(o *claudeRecord, raw json.RawMessage) string {
	if present(o.Message.Content) {
		return preview(o.Message.Content)
	}
	rest := omit(raw, "type", "subtype", "uuid", "parentUuid", "sessionId", "timestamp", "isSidechain")
	for _, f := range fieldsOf(rest) {
		if f.name == "attachment" && present(f.value) {
			return preview(f.value)
		}
	}
	return preview(rest)
}

func readClaude(c *conversation, recs []*record) {
	calls := map[string]*item{}
	for _, rec := range recs {
		var o claudeRecord
		if !rec.decode(&o) {
			c.unparsed(rec)
			continue
		}
		rec.Time, rec.Kind, rec.Preview = o.Timestamp, o.kind(), claudePreview(&o, rec.raw)
		switch {
		case o.Type == "assistant" || o.Type == "user":
			if o.Type == "assistant" {
				if c.Cost != nil {
					c.Cost.Stale = true
				}
				if o.Message.Model != "<synthetic>" {
					c.model(o.Message.Model)
				}
			}
			readClaudeMessage(c, rec, &o, calls)
		case o.Type == "attachment" && o.Attachment.Type == "queued_command":
			for _, b := range contentBlocks(o.Attachment.Prompt, claudeContent) {
				it := c.add(rec, "User", b)
				it.Prompt, it.Queued, it.Note = true, true, "queued"
			}
		case claudeHidden[o.Type] || claudeHidden[rec.Kind]:
			if o.Subtype == "turn_duration" {
				c.took(o.DurationMs)
			}
			if o.Type == "cost-state" && o.TotalCostUSD != nil {
				c.Cost = &cost{USD: *o.TotalCostUSD, AtLeast: o.HasUnknownModelCost}
			}
			c.Hidden++
		default:
			it := c.event(rec)
			if s, ok := asString(o.Content); ok {
				it.Text, it.Data = s, nil
			}
		}
	}
}

func readClaudeMessage(c *conversation, rec *record, o *claudeRecord, calls map[string]*item) {
	role, who := "User", "User"
	switch {
	case o.Type == "assistant":
		role, who = "Assistant", "Assistant"
	case o.IsCompactSummary:
		who = "Compaction summary"
	case o.IsMeta:
		who = "User (meta)"
	}
	describe := func(it *item) {
		it.Role, it.Who, it.APIError = role, who, o.IsAPIErrorMessage
		if o.IsSidechain {
			it.Note = "sidechain"
		}
		if u := o.Message.Usage; u != nil && role == "Assistant" {
			id := o.Message.ID
			if id == "" {
				id = o.UUID
			}
			it.Usages = []usage{{id, u.Input, u.Write, u.Read, u.Output}}
		}
	}

	blocks := rawBlocks(o.Message.Content)
	if len(blocks) == 0 {
		describe(c.event(rec))
	}
	for _, raw := range blocks {
		var b claudeBlock
		_ = json.Unmarshal(raw, &b)
		switch b.Type {
		case "tool_use":
			it := c.add(rec, role, block{Kind: kindTool, Name: b.Name})
			describe(it)
			it.Tool = toolInput(b.Input, claudeArguments(b.Name))
			it.Prompt = who == "User"
			calls[b.ID] = it
		case "tool_result":
			res := &result{Error: b.IsError, Blocks: contentBlocks(b.Content, claudeContent), Agent: o.ToolUseResult.AgentID}
			if call := calls[b.ToolUseID]; call != nil && call.Result == nil {
				call.finish(rec, res)
				if !b.IsError {
					call.Tool.Edits = claudeEdits(&o.ToolUseResult)
				}
				continue
			}
			it := c.add(rec, role, block{Kind: kindResult})
			describe(it)
			it.Result = res
		default:
			it := c.add(rec, role, claudeContent(raw))
			describe(it)
			it.Prompt = who == "User"
		}
	}
}

// rawBlocks splits message content into blocks, making a string into one.
func rawBlocks(raw json.RawMessage) []json.RawMessage {
	switch {
	case !present(raw):
		return nil
	case raw[0] == '"':
		return []json.RawMessage{object([]field{{"type", json.RawMessage(`"text"`)}, {"text", raw}})}
	case raw[0] == '[':
		var list []json.RawMessage
		_ = json.Unmarshal(raw, &list)
		return list
	}
	return []json.RawMessage{raw}
}

func claudeContent(raw json.RawMessage) block {
	var b claudeBlock
	_ = json.Unmarshal(raw, &b)
	switch b.Type {
	case "text":
		return block{Kind: kindText, Text: b.Text}
	case "thinking":
		return block{Kind: kindThinking, Text: b.Thinking}
	case "image":
		if b.Source.Type == "base64" {
			return block{Kind: kindImage, Image: &image{b.Source.MediaType, b.Source.Data}}
		}
	}
	return otherBlock(b.Type, raw)
}

func claudeArguments(name string) func(*arguments) {
	return func(in *arguments) {
		switch name {
		case "Bash":
			if v, ok := in.take("command"); ok {
				in.show("command", v[0])
				if v, ok := in.take("description"); ok {
					in.Title = v[0]
				}
			}
		case "Edit":
			if v, ok := in.take("file_path", "old_string", "new_string"); ok {
				in.Title = v[0]
				in.show("del", v[1])
				in.show("add", v[2])
			}
		case "Write":
			if v, ok := in.take("file_path", "content"); ok {
				in.Title = v[0]
				in.show("add", v[1])
			}
		}
	}
}

func claudeEdits(res *claudeToolResult) []edit {
	if res.FilePath == "" || res.StructuredPatch == nil {
		return nil
	}
	e := edit{Path: res.FilePath}
	if res.Type == "create" {
		content, _ := asString(res.Content)
		e.Added = countLines(content)
	}
	for _, p := range res.StructuredPatch {
		for _, line := range p.Lines {
			switch {
			case strings.HasPrefix(line, "+"):
				e.Added++
			case strings.HasPrefix(line, "-"):
				e.Removed++
			}
		}
	}
	return []edit{e}
}

func set(names ...string) map[string]bool {
	m := map[string]bool{}
	for _, n := range names {
		m[n] = true
	}
	return m
}
