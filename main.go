package main

import (
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

//go:embed web
var webFS embed.FS

func main() {
	home, _ := os.UserHomeDir()
	dirs := map[string]*string{
		"claude": flag.String("claude", filepath.Join(home, ".claude", "projects"), "Claude projects directory"),
		"codex":  flag.String("codex", filepath.Join(home, ".codex", "sessions"), "Codex sessions directory"),
	}
	addr := flag.String("addr", "127.0.0.1:7777", "listen address")
	flag.Parse()
	given := map[string]bool{}
	flag.Visit(func(f *flag.Flag) { given[f.Name] = true })

	st := newStore()
	for _, src := range sources {
		root, err := os.OpenRoot(*dirs[src.name])
		if errors.Is(err, fs.ErrNotExist) && !given[src.name] {
			continue
		}
		if err != nil {
			log.Fatal(err)
		}
		st.roots[src.name] = root
	}
	if len(st.roots) == 0 {
		log.Fatal("no trace directories found; use -claude or -codex")
	}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	host, _, _ := net.SplitHostPort(*addr)
	for _, src := range sources {
		if st.roots[src.name] != nil {
			fmt.Printf("atview: %s traces in %s\n", src.name, *dirs[src.name])
		}
	}
	fmt.Printf("atview: serving at http://%s\n", ln.Addr())
	log.Fatal(http.Serve(ln, newHandler(st, host)))
}

func newHandler(s *store, host string) http.Handler {
	web, err := fs.Sub(webFS, "web")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(web))
	mux.HandleFunc("GET /api/sessions", func(w http.ResponseWriter, r *http.Request) {
		sessions, err := s.sessions()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(sessions)
	})
	mux.HandleFunc("GET /api/trace", s.serveTrace)
	mux.HandleFunc("GET /api/file", s.serveFile)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hostAllowed(r.Host, host) {
			http.Error(w, "host not allowed", http.StatusForbidden)
			return
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-cache")
		mux.ServeHTTP(w, r)
	})
}

// DNS rebinding needs a hostname, so IP literals are safe to accept.
func hostAllowed(hostport, configured string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	return host != "" && (strings.EqualFold(host, "localhost") || strings.EqualFold(host, configured) || net.ParseIP(host) != nil)
}
