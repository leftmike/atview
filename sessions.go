package main

import (
	"bufio"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"time"
)

type file struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

type meta struct {
	Cwd         string `json:"cwd"`
	Title       string `json:"title"`
	FirstPrompt string `json:"firstPrompt"`
	Start       string `json:"start"`
	End         string `json:"end"`
}

type session struct {
	meta
	ID      string `json:"id"`
	Source  string `json:"source"`
	Project string `json:"project"`
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	Files   []file `json:"files"`
}

// A source knows how one tool lays out its trace files. locate returns the
// session a path belongs to and whether it is the session's main file.
type source struct {
	name     string
	locate   func(p string) (id string, main, ok bool)
	readMeta func(io.Reader) meta
	read     func(*conversation, []*record)
	labels   labels
}

var sources = []source{
	{"claude", locateClaude, readClaudeMeta, readClaude, claudeLabels},
	{"codex", locateCodex, readCodexMeta, readCodex, codexLabels},
}

func locateClaude(p string) (id string, main, ok bool) {
	parts := strings.Split(p, "/")
	if len(parts) == 2 {
		id, ok = strings.CutSuffix(p, ".jsonl")
		return id, true, ok
	}
	return strings.Join(parts[:min(2, len(parts))], "/"), false, len(parts) > 2 && parts[1] != "memory"
}

func locateCodex(p string) (id string, main, ok bool) {
	id, ok = strings.CutSuffix(p, ".jsonl")
	return id, true, ok
}

type cached struct {
	mtime time.Time
	size  int64
	meta  meta
}

type store struct {
	roots map[string]*os.Root
	mu    sync.Mutex
	cache map[string]cached
}

func newStore() *store {
	return &store{roots: map[string]*os.Root{}, cache: map[string]cached{}}
}

func (s *store) sessions() ([]*session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	out := []*session{}
	for _, src := range sources {
		if root := s.roots[src.name]; root != nil {
			found, err := s.scan(src, root)
			if err != nil {
				return nil, err
			}
			out = append(out, found...)
		}
	}
	slices.SortFunc(out, func(a, b *session) int {
		if c := strings.Compare(b.End, a.End); c != 0 {
			return c
		}
		return strings.Compare(a.Path, b.Path)
	})
	return out, nil
}

func (s *store) scan(src source, root *os.Root) ([]*session, error) {
	byID := map[string]*session{}
	err := fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == "." {
				return err
			}
			return nil
		}
		id, main, ok := src.locate(p)
		if !d.Type().IsRegular() || !ok {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		ses := byID[id]
		if ses == nil {
			ses = &session{ID: path.Base(id), Source: src.name, Files: []file{}}
			byID[id] = ses
		}
		full := src.name + "/" + p
		if main {
			ses.Path, ses.Size, ses.meta = full, info.Size(), s.metadata(src, root, p, info)
		} else {
			ses.Files = append(ses.Files, file{full, info.Size()})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	var out []*session
	for id, ses := range byID {
		if ses.Path == "" {
			i := max(0, slices.IndexFunc(ses.Files, func(f file) bool { return path.Ext(f.Path) == ".jsonl" }))
			ses.Path, ses.Size = ses.Files[i].Path, ses.Files[i].Size
			p := strings.TrimPrefix(ses.Path, src.name+"/")
			if info, err := root.Stat(p); err == nil {
				ses.meta = s.metadata(src, root, p, info)
			}
		}
		ses.Project = projectName(ses.Cwd)
		if src.name == "claude" {
			ses.Project = path.Dir(id)
		}
		out = append(out, ses)
	}
	return out, nil
}

// projectName matches how Claude names a project's directory, so sessions from
// different tools group together.
func projectName(cwd string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, cwd)
}

func (s *store) metadata(src source, root *os.Root, p string, info fs.FileInfo) meta {
	key := src.name + "/" + p
	if c, ok := s.cache[key]; ok && c.size == info.Size() && c.mtime.Equal(info.ModTime()) {
		return c.meta
	}
	f, err := root.Open(p)
	if err != nil {
		return meta{}
	}
	defer f.Close()
	m := src.readMeta(f)
	s.cache[key] = cached{info.ModTime(), info.Size(), m}
	return m
}

func eachLine(r io.Reader, fn func(line []byte)) {
	br := bufio.NewReaderSize(r, 1<<16)
	for {
		line, err := br.ReadBytes('\n')
		fn(line)
		if err != nil {
			return
		}
	}
}

func (m *meta) seen(timestamp string) {
	if timestamp == "" {
		return
	}
	if m.Start == "" || timestamp < m.Start {
		m.Start = timestamp
	}
	m.End = max(m.End, timestamp)
}

// The readers ignore decode errors: records vary by version, so keep whatever
// fields decoded.

func readClaudeMeta(r io.Reader) meta {
	var m meta
	var custom string
	eachLine(r, func(line []byte) {
		var rec struct {
			Type        string
			Timestamp   string
			Cwd         string
			AITitle     string
			CustomTitle string
			IsMeta      bool
			Message     struct{ Content json.RawMessage }
		}
		_ = json.Unmarshal(line, &rec)
		m.seen(rec.Timestamp)
		if m.Cwd == "" {
			m.Cwd = rec.Cwd
		}
		if rec.AITitle != "" {
			m.Title = rec.AITitle
		}
		if rec.CustomTitle != "" {
			custom = rec.CustomTitle
		}
		if m.FirstPrompt == "" && rec.Type == "user" && !rec.IsMeta {
			m.FirstPrompt = promptText(rec.Message.Content)
		}
	})
	if custom != "" {
		m.Title = custom
	}
	return m
}

func readCodexMeta(r io.Reader) meta {
	var m meta
	eachLine(r, func(line []byte) {
		var rec struct {
			Type      string
			Timestamp string
			Payload   struct {
				Type    string
				Cwd     string
				Message json.RawMessage
			}
		}
		_ = json.Unmarshal(line, &rec)
		m.seen(rec.Timestamp)
		if m.Cwd == "" {
			m.Cwd = rec.Payload.Cwd
		}
		if m.FirstPrompt == "" && rec.Type == "event_msg" && rec.Payload.Type == "user_message" {
			m.FirstPrompt = promptText(rec.Payload.Message)
		}
	})
	return m
}

func promptText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) != nil {
		var blocks []struct{ Type, Text string }
		_ = json.Unmarshal(raw, &blocks)
		for _, b := range blocks {
			if b.Type == "text" && !strings.HasPrefix(b.Text, "<") {
				text = b.Text
				break
			}
		}
	}
	text = strings.Join(strings.Fields(text), " ")
	if strings.HasPrefix(text, "<") {
		return ""
	}
	if r := []rune(text); len(r) > 200 {
		text = string(r[:200]) + "…"
	}
	return text
}

// open opens a trace file by its source and path, refusing anything that is not
// part of a session.
func (s *store) open(name string) (source, *os.File, fs.FileInfo, bool) {
	name, p, _ := strings.Cut(name, "/")
	i := slices.IndexFunc(sources, func(src source) bool { return src.name == name })
	root := s.roots[name]
	if i < 0 || root == nil || !fs.ValidPath(p) {
		return source{}, nil, nil, false
	}
	if _, _, ok := sources[i].locate(p); !ok {
		return source{}, nil, nil, false
	}
	info, err := root.Stat(p)
	if err != nil || !info.Mode().IsRegular() {
		return source{}, nil, nil, false
	}
	f, err := root.Open(p)
	if err != nil {
		return source{}, nil, nil, false
	}
	return sources[i], f, info, true
}

func (s *store) serveFile(w http.ResponseWriter, r *http.Request) {
	_, f, info, ok := s.open(r.URL.Query().Get("path"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	http.ServeContent(w, r, "", info.ModTime(), f)
}
