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
	Project string `json:"project"`
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	Files   []file `json:"files"`
}

type cached struct {
	mtime time.Time
	size  int64
	meta  meta
}

type store struct {
	root  *os.Root
	mu    sync.Mutex
	cache map[string]cached
}

func newStore(root *os.Root) *store {
	return &store{root: root, cache: map[string]cached{}}
}

func pathAllowed(p string) bool {
	if !fs.ValidPath(p) {
		return false
	}
	parts := strings.Split(p, "/")
	if len(parts) == 2 {
		return strings.HasSuffix(p, ".jsonl")
	}
	return len(parts) > 2 && parts[1] != "memory"
}

func (s *store) sessions() ([]*session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	byKey := map[string]*session{}
	err := fs.WalkDir(s.root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == "." {
				return err
			}
			return nil
		}
		if !d.Type().IsRegular() || !pathAllowed(p) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		parts := strings.Split(p, "/")
		id := strings.TrimSuffix(parts[1], ".jsonl")
		key := parts[0] + "/" + id
		ses := byKey[key]
		if ses == nil {
			ses = &session{ID: id, Project: parts[0], Files: []file{}}
			byKey[key] = ses
		}
		if len(parts) == 2 {
			ses.Path, ses.Size, ses.meta = p, info.Size(), s.metadata(p, info)
		} else {
			ses.Files = append(ses.Files, file{p, info.Size()})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	out := []*session{}
	for _, ses := range byKey {
		if ses.Path == "" {
			i := slices.IndexFunc(ses.Files, func(f file) bool { return path.Ext(f.Path) == ".jsonl" })
			if i < 0 {
				i = 0
			}
			ses.Path, ses.Size = ses.Files[i].Path, ses.Files[i].Size
			if info, err := s.root.Stat(ses.Path); err == nil {
				ses.meta = s.metadata(ses.Path, info)
			}
		}
		out = append(out, ses)
	}
	slices.SortFunc(out, func(a, b *session) int {
		if c := strings.Compare(b.End, a.End); c != 0 {
			return c
		}
		return strings.Compare(a.Path, b.Path)
	})
	return out, nil
}

func (s *store) metadata(p string, info fs.FileInfo) meta {
	if c, ok := s.cache[p]; ok && c.size == info.Size() && c.mtime.Equal(info.ModTime()) {
		return c.meta
	}
	f, err := s.root.Open(p)
	if err != nil {
		return meta{}
	}
	defer f.Close()
	m := readMeta(f)
	s.cache[p] = cached{info.ModTime(), info.Size(), m}
	return m
}

func readMeta(r io.Reader) meta {
	var m meta
	var custom string
	br := bufio.NewReaderSize(r, 1<<16)
	for {
		line, err := br.ReadBytes('\n')
		var rec struct {
			Type        string
			Timestamp   string
			Cwd         string
			AITitle     string
			CustomTitle string
			IsMeta      bool
			Message     struct{ Content json.RawMessage }
		}
		// Records vary by version; keep whatever fields decoded.
		_ = json.Unmarshal(line, &rec)
		if rec.Timestamp != "" {
			if m.Start == "" || rec.Timestamp < m.Start {
				m.Start = rec.Timestamp
			}
			m.End = max(m.End, rec.Timestamp)
		}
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
		if err != nil {
			break
		}
	}
	if custom != "" {
		m.Title = custom
	}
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

func (s *store) serveFile(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	if !pathAllowed(p) {
		http.NotFound(w, r)
		return
	}
	info, err := s.root.Stat(p)
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	f, err := s.root.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	http.ServeContent(w, r, "", info.ModTime(), f)
}
