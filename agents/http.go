package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const agentsPath = "/api/agents"

type app struct {
	owner       string
	keyHash     string
	herdr       herdrClient
	history     *historyStore
	uploads     *uploadStore
	editors     editorClient
	passwordKey [sha256.Size]byte
	rootOwner   func(*os.Root) bool
}

func (a *app) handler() http.Handler {
	mux := http.NewServeMux()
	// Use path-only patterns so every method reaches the same JSON error handling.
	// In particular, HEAD is not a GET and OPTIONS must not enable CORS.
	mux.HandleFunc("/", unknownAgentRoute)
	for _, prefix := range []string{"", agentsPath} {
		mux.HandleFunc(prefix+"/{$}", getOnly(a.list))
		mux.HandleFunc(prefix+"/password-prompts", getOnly(a.passwordPrompts))
		mux.HandleFunc(prefix+"/uploads", func(w http.ResponseWriter, r *http.Request) {
			serveMutation(w, r, "upload-image", a.upload)
		})
		mux.HandleFunc(prefix+"/{pane}/messages", getOnly(onPane(a.messages)))
		mux.HandleFunc(prefix+"/{pane}/prompt", jsonMutation("send-prompt", onPane(a.prompt)))
		mux.HandleFunc(prefix+"/panes/{pane}/password", jsonMutation("send-password", onPane(a.sendPassword)))
	}
	mux.HandleFunc(agentsPath, getOnly(a.list))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		logins := r.Header.Values("Tailscale-User-Login")
		if len(logins) != 1 || subtle.ConstantTimeCompare([]byte(logins[0]), []byte(a.owner)) != 1 {
			writeError(w, http.StatusForbidden, "Forbidden")
			return
		}
		if !validBearer(r.Header.Values("Authorization"), a.keyHash) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeError(w, http.StatusUnauthorized, "Unauthorized")
			return
		}
		if r.URL.Path == "*" {
			unknownAgentRoute(w, r)
			return
		}
		if !canonicalAgentPath(r.URL) {
			writeError(w, http.StatusNotFound, "Not Found")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// Reject paths ServeMux would clean or interpret as containing a slash in a pane ID.
func canonicalAgentPath(u *url.URL) bool {
	if !strings.HasPrefix(u.Path, "/") || strings.Contains(u.RawPath, "%2F") || strings.Contains(u.RawPath, "%2f") {
		return false
	}
	clean := path.Clean(u.Path)
	return u.Path == clean || (clean != "/" && strings.TrimSuffix(u.Path, "/") == clean)
}

func unknownAgentRoute(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	writeError(w, http.StatusNotFound, "Not Found")
}

func getOnly(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, http.MethodGet)
			return
		}
		handler(w, r)
	}
}

func onPane(handler func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		handler(w, r, r.PathValue("pane"))
	}
}

func serveMutation(w http.ResponseWriter, r *http.Request, intent string, handler func(http.ResponseWriter, *http.Request, string)) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	provided := r.Header.Values("X-Pocket-Intent")
	if len(provided) != 1 || provided[0] != intent {
		writeError(w, http.StatusForbidden, "Missing route intent")
		return
	}
	types := r.Header.Values("Content-Type")
	if len(types) == 1 {
		if mediaType, _, err := mime.ParseMediaType(types[0]); err == nil {
			handler(w, r, mediaType)
			return
		}
	}
	writeError(w, http.StatusUnsupportedMediaType, "Expected one valid Content-Type")
}

func jsonMutation(intent string, handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		serveMutation(w, r, intent, func(w http.ResponseWriter, r *http.Request, mediaType string) {
			if mediaType != "application/json" {
				writeError(w, http.StatusUnsupportedMediaType, "Expected application/json")
				return
			}
			handler(w, r)
		})
	}
}

func methodNotAllowed(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeError(w, http.StatusMethodNotAllowed, "Method Not Allowed")
}

type agent struct {
	PaneID         string `json:"pane_id"`
	WorkspaceID    string `json:"workspace_id"`
	Workspace      string `json:"workspace"`
	TabID          string `json:"tab_id"`
	Tab            string `json:"tab"`
	Name           string `json:"name"`
	Title          string `json:"title"`
	Status         string `json:"status"`
	CWD            string `json:"cwd"`
	SessionID      string `json:"session_id"`
	Preview        string `json:"preview"`
	PasswordPrompt bool   `json:"password_prompt"`
	// DraftCheck is false when the omp session has no draft extension, so Pocket cannot see its composer.
	DraftCheck bool `json:"draft_check"`
}

func (a *app) list(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	snapshot, err := a.herdr.snapshot(ctx)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
		return
	}
	labels := snapshot.labels()
	agents := make([]agent, len(snapshot.Agents))
	const listConcurrency = 4
	var next atomic.Int64
	var group sync.WaitGroup
	for range min(listConcurrency, len(agents)) {
		group.Go(func() {
			for {
				i := int(next.Add(1) - 1)
				if i >= len(agents) {
					return
				}
				agents[i] = a.describeAgent(ctx, snapshot.Agents[i], labels)
			}
		})
	}
	group.Wait()
	writeJSON(w, http.StatusOK, struct {
		Agents []agent `json:"agents"`
	}{agents})
}

func (a *app) describeAgent(ctx context.Context, p herdrAgent, labels snapshotLabels) agent {
	sessionID, snippet := a.history.summary(p.Session)
	prompt, _ := a.detectPasswordPrompt(ctx, p.PaneID)
	return agent{
		PaneID: p.PaneID, WorkspaceID: p.WorkspaceID, Workspace: labels.workspaces[p.WorkspaceID],
		TabID: p.TabID, Tab: labels.tabs[p.TabID], Name: first(p.Name, labels.panes[p.PaneID]),
		Title: first(p.Title, p.TerminalTitle), Status: agentStatus(p.Status), CWD: first(p.ForegroundCWD, p.CWD),
		SessionID: sessionID, Preview: snippet, PasswordPrompt: prompt.line != "",
		DraftCheck: a.editors.available(ctx, sessionID),
	}
}

type snapshotLabels struct {
	workspaces, tabs, panes map[string]string
}

func (s *herdrSnapshot) labels() snapshotLabels {
	labels := snapshotLabels{
		workspaces: make(map[string]string, len(s.Workspaces)),
		tabs:       make(map[string]string, len(s.Tabs)),
		panes:      make(map[string]string, len(s.Panes)),
	}
	for _, ws := range s.Workspaces {
		labels.workspaces[ws.ID] = ws.Label
	}
	for _, tab := range s.Tabs {
		labels.tabs[tab.ID] = tab.Label
	}
	for _, pane := range s.Panes {
		labels.panes[pane.ID] = pane.Label
	}
	return labels
}

func first(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func agentStatus(status string) string {
	switch status {
	case "idle", "working", "blocked", "done":
		return status
	default:
		return "unknown"
	}
}

type conversationPage struct {
	messagePage
	Workspace  string `json:"workspace"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	DraftCheck bool   `json:"draft_check"`
}

func (a *app) messages(w http.ResponseWriter, r *http.Request, pane string) {
	before, limit, ok := pagination(r.URL.RawQuery)
	if !ok {
		writeError(w, http.StatusBadRequest, "Invalid pagination")
		return
	}
	snapshot, err := a.herdr.snapshot(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
		return
	}
	for _, p := range snapshot.Agents {
		if p.PaneID != pane {
			continue
		}
		page, err := a.history.page(p.Session, before, limit)
		if errors.Is(err, fs.ErrNotExist) {
			break
		}
		if errors.Is(err, errCursor) {
			writeError(w, http.StatusBadRequest, "Unknown message cursor")
			return
		}
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "Session history unavailable")
			return
		}
		labels := snapshot.labels()
		writeJSON(w, http.StatusOK, conversationPage{
			messagePage: page,
			Workspace:   labels.workspaces[p.WorkspaceID],
			Name:        first(p.Name, labels.panes[p.PaneID]),
			Status:      agentStatus(p.Status),
			DraftCheck:  a.editors.available(r.Context(), page.SessionID),
		})
		return
	}
	writeError(w, http.StatusNotFound, "Agent session not found")
}

func pagination(rawQuery string) (before string, limit int, ok bool) {
	q, err := url.ParseQuery(rawQuery)
	if err != nil || len(q["before"]) > 1 || len(q["limit"]) > 1 {
		return "", 0, false
	}
	limit = 50
	if value := q.Get("limit"); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 100 {
			return "", 0, false
		}
	}
	return q.Get("before"), limit, true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Print("write agents response failed")
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, struct {
		Error string `json:"error"`
	}{message})
}
