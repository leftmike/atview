package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"path"
	"strings"
	"time"
)

// A trace is the common form of every tool's trace files. The frontend sees
// only this; the raw records stay available from /api/file.
type trace struct {
	Labels labels `json:"labels"`
	Start  string `json:"start"`
	End    string `json:"end"`
	conversation
	Records []*record `json:"records"`
}

type labels struct {
	Edits       string `json:"edits"`  // tools whose file changes are counted
	Shell       string `json:"shell"`  // a tool whose file changes are not
	NoCost      string `json:"noCost"` // shown when there is no cost
	CacheWrites bool   `json:"cacheWrites"`
}

// A record is one line of the trace file.
type record struct {
	Line    int    `json:"line"`
	Time    string `json:"time"`
	Kind    string `json:"kind"`
	Preview string `json:"preview"`
	Size    int    `json:"size"`
	raw     json.RawMessage
}

type conversation struct {
	Items  []*item  `json:"items"`
	Hidden int      `json:"hidden"` // bookkeeping records with no item
	Models []string `json:"models"`
	Cost   *cost    `json:"cost"`
}

type cost struct {
	USD     float64 `json:"usd"`
	AtLeast bool    `json:"atLeast"`
	Stale   bool    `json:"stale"`
}

type item struct {
	block
	Role     string  `json:"role,omitempty"` // User, Assistant or Developer
	Who      string  `json:"who,omitempty"`  // Role, or something more specific
	Lines    []int   `json:"lines"`          // the record, then any tool result's
	Time     string  `json:"time,omitempty"`
	End      string  `json:"end,omitempty"` // when a tool's result was recorded
	Prompt   bool    `json:"prompt,omitempty"`
	Queued   bool    `json:"queued,omitempty"`
	Note     string  `json:"note,omitempty"`
	APIError bool    `json:"apiError,omitempty"`
	Took     float64 `json:"took,omitempty"` // milliseconds, on the last item of a turn
	Usages   []usage `json:"usages,omitempty"`
	Tool     *tool   `json:"tool,omitempty"`
	Result   *result `json:"result,omitempty"`
}

// Item kinds. Blocks inside a tool's input or result use the first four.
const (
	kindText     = "text"
	kindImage    = "image"
	kindThinking = "thinking"
	kindOther    = "other"
	kindTool     = "tool"
	kindResult   = "result" // a tool result with no matching call
	kindEvent    = "event"
)

type block struct {
	Kind  string          `json:"kind"`
	Name  string          `json:"name,omitempty"`  // tool name, event kind, or type of an other block
	Style string          `json:"style,omitempty"` // command, add or del
	Text  string          `json:"text,omitempty"`
	Image *image          `json:"image,omitempty"`
	Data  json.RawMessage `json:"data,omitempty"` // shown as JSON when there is no better form
}

type image struct {
	MediaType string `json:"mediaType"`
	Data      string `json:"data"`
}

// Usages with the same ID describe the same request; the last one wins.
type usage struct {
	ID     string `json:"id"`
	Input  int64  `json:"input"`
	Write  int64  `json:"write"`
	Read   int64  `json:"read"`
	Output int64  `json:"output"`
}

type tool struct {
	Title string  `json:"title"`
	Input []block `json:"input"`
	Edits []edit  `json:"edits,omitempty"`
}

type edit struct {
	Path    string `json:"path"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}

type result struct {
	Error  bool    `json:"error"`
	Blocks []block `json:"blocks"`
	Agent  string  `json:"agent,omitempty"`
}

func readTrace(src source, r io.Reader) (*trace, error) {
	recs, err := readRecords(r)
	if err != nil {
		return nil, err
	}
	t := &trace{Labels: src.labels, Records: recs}
	t.conversation = conversation{Items: []*item{}, Models: []string{}}
	src.read(&t.conversation, recs)
	var m meta
	for _, rec := range recs {
		m.seen(rec.Time)
	}
	t.Start, t.End = m.Start, m.End
	return t, nil
}

func readRecords(r io.Reader) ([]*record, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	recs := []*record{}
	line := 0
	for raw := range bytes.SplitSeq(data, []byte("\n")) {
		line++
		if raw = bytes.TrimSpace(raw); len(raw) > 0 {
			recs = append(recs, &record{Line: line, Size: len(raw), raw: raw})
		}
	}
	return recs, nil
}

// decode fills v from the record. Like the metadata readers it keeps whatever
// fields decoded, but it reports false if the line is not a JSON object.
func (rec *record) decode(v any) bool {
	if rec.raw[0] != '{' || !json.Valid(rec.raw) {
		return false
	}
	_ = json.Unmarshal(rec.raw, v)
	return true
}

func (c *conversation) add(rec *record, role string, b block) *item {
	it := &item{block: b, Role: role, Who: role, Lines: []int{rec.Line}, Time: rec.Time}
	c.Items = append(c.Items, it)
	return it
}

// event adds a record that has no better form.
func (c *conversation) event(rec *record) *item {
	return c.add(rec, "", block{Kind: kindEvent, Name: rec.Kind, Data: rec.raw})
}

func (c *conversation) unparsed(rec *record) {
	rec.Kind = "unparsed line"
	rec.Preview = clip(string(rec.raw))
	c.add(rec, "", block{Kind: kindEvent, Name: rec.Kind, Text: string(rec.raw)})
}

func (c *conversation) model(name string) {
	for _, m := range c.Models {
		if m == name {
			return
		}
	}
	if name != "" {
		c.Models = append(c.Models, name)
	}
}

func (c *conversation) took(ms float64) {
	if len(c.Items) > 0 && ms > 0 {
		c.Items[len(c.Items)-1].Took += ms
	}
}

func (it *item) finish(rec *record, res *result) {
	it.Result = res
	it.Lines = append(it.Lines, rec.Line)
	it.End = rec.Time
}

func otherBlock(name string, raw json.RawMessage) block {
	if name == "" {
		name = "unknown"
	}
	return block{Kind: kindOther, Name: name, Data: raw}
}

// contentBlocks converts message content: a string, a list of blocks, or one
// block.
func contentBlocks(raw json.RawMessage, convert func(json.RawMessage) block) []block {
	if !present(raw) {
		return []block{}
	}
	if s, ok := asString(raw); ok {
		return []block{{Kind: kindText, Text: s}}
	}
	list := []json.RawMessage{raw}
	if raw[0] == '[' {
		list = nil
		_ = json.Unmarshal(raw, &list)
	}
	out := make([]block, 0, len(list))
	for _, b := range list {
		out = append(out, convert(b))
	}
	return out
}

// toolInput describes a tool call. special picks out the arguments of the
// source's own tools that have a better form than JSON.
func toolInput(raw json.RawMessage, special func(in *arguments)) *tool {
	in := &arguments{tool: tool{Title: "Input", Input: []block{}}}
	if !present(raw) {
		return &in.tool
	}
	if s, ok := asString(raw); ok {
		in.show("", s)
		return &in.tool
	}
	if raw[0] != '{' {
		in.Input = append(in.Input, block{Kind: kindOther, Data: raw})
		return &in.tool
	}
	in.fields = fieldsOf(raw)
	special(in)
	if len(in.fields) > 0 {
		in.Input = append(in.Input, block{Kind: kindOther, Data: object(in.fields)})
	}
	return &in.tool
}

type arguments struct {
	tool
	fields []field
}

func (in *arguments) show(style, text string) {
	in.Input = append(in.Input, block{Kind: kindText, Style: style, Text: text})
}

// take removes the named arguments and returns them, or does nothing if any of
// them is not a string.
func (in *arguments) take(names ...string) ([]string, bool) {
	vals := make([]string, len(names))
	found := 0
	var rest []field
	for _, f := range in.fields {
		keep := true
		for i, name := range names {
			if f.name == name {
				if s, ok := asString(f.value); ok {
					vals[i], keep = s, false
					found++
				}
			}
		}
		if keep {
			rest = append(rest, f)
		}
	}
	if found != len(names) {
		return nil, false
	}
	in.fields = rest
	return vals, true
}

// A field keeps a JSON object's members in the order they were written.
type field struct {
	name  string
	value json.RawMessage
}

func fieldsOf(raw json.RawMessage) []field {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	var out []field
	for dec.More() {
		t, err := dec.Token()
		name, ok := t.(string)
		if err != nil || !ok {
			break
		}
		var v json.RawMessage
		if dec.Decode(&v) != nil {
			break
		}
		out = append(out, field{name, v})
	}
	return out
}

func object(fields []field) json.RawMessage {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, f := range fields {
		if i > 0 {
			b.WriteByte(',')
		}
		name, _ := json.Marshal(f.name)
		b.Write(name)
		b.WriteByte(':')
		b.Write(f.value)
	}
	b.WriteByte('}')
	return b.Bytes()
}

func omit(raw json.RawMessage, names ...string) json.RawMessage {
	var rest []field
next:
	for _, f := range fieldsOf(raw) {
		for _, name := range names {
			if f.name == name {
				continue next
			}
		}
		rest = append(rest, f)
	}
	return object(rest)
}

func present(raw json.RawMessage) bool {
	return len(raw) > 0 && string(raw) != "null"
}

func asString(raw json.RawMessage) (string, bool) {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

func preview(raw json.RawMessage) string {
	if s, ok := asString(raw); ok {
		return clip(s)
	}
	return clip(string(raw))
}

func clip(s string) string {
	n := 0
	for i := range s {
		if n == 200 {
			return s[:i]
		}
		n++
	}
	return s
}

func milliseconds(from, to string) float64 {
	a, err1 := time.Parse(time.RFC3339, from)
	b, err2 := time.Parse(time.RFC3339, to)
	if err1 != nil || err2 != nil {
		return 0
	}
	return float64(b.Sub(a).Milliseconds())
}

func (s *store) serveTrace(w http.ResponseWriter, r *http.Request) {
	src, f, _, ok := s.open(r.URL.Query().Get("path"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	if path.Ext(f.Name()) != ".jsonl" {
		http.Error(w, "not a trace", http.StatusBadRequest)
		return
	}
	t, err := readTrace(src, f)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.Encode(t)
}

func countLines(s string) int {
	return strings.Count(strings.TrimSuffix(s, "\n"), "\n") + 1
}
