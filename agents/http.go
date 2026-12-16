package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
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

func (a *app) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	logins := r.Header.Values("Tailscale-User-Login")
	if len(logins) != 1 || subtle.ConstantTimeCompare([]byte(logins[0]), []byte(a.owner)) != 1 {
		writeError(w, http.StatusForbidden, "Forbidden")
		return
	}
	if !validBearer(r.Header.Values("Authorization"), a.keyHash) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, "{\"error\":\"Unauthorized\"}\n")
		return
	}
	// Serve strips /api/agents when proxying to this socket. Also accept the full API path.
	path := r.URL.Path
	if path == agentsPath || strings.HasPrefix(path, agentsPath+"/") {
		path = path[len(agentsPath):]
	}
	switch path {
	case "", "/":
		serveGET(w, r, a.list)
		return
	case "/password-prompts":
		serveGET(w, r, a.passwordPrompts)
		return
	case "/uploads":
		serveMutation(w, r, "upload-image", a.upload)
		return
	}
	if rest, ok := strings.CutPrefix(path, "/panes/"); ok {
		if pane, ok := strings.CutSuffix(rest, "/password"); ok && pane != "" && !strings.Contains(pane, "/") {
			serveJSONMutation(w, r, "send-password", func(w http.ResponseWriter, r *http.Request) {
				a.sendPassword(w, r, pane)
			})
			return
		}
	}
	pane, action, ok := strings.Cut(strings.TrimPrefix(path, "/"), "/")
	if ok && pane != "" {
		switch action {
		case "messages":
			serveGET(w, r, func(w http.ResponseWriter, r *http.Request) {
				a.messages(w, r, pane)
			})
			return
		case "prompt":
			serveJSONMutation(w, r, "send-prompt", func(w http.ResponseWriter, r *http.Request) {
				a.prompt(w, r, pane)
			})
			return
		}
	}
	if r.Method == http.MethodOptions {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	writeError(w, http.StatusNotFound, "Not Found")
}

func serveGET(w http.ResponseWriter, r *http.Request, handler http.HandlerFunc) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	handler(w, r)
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

func serveJSONMutation(w http.ResponseWriter, r *http.Request, intent string, handler http.HandlerFunc) {
	serveMutation(w, r, intent, func(w http.ResponseWriter, r *http.Request, mediaType string) {
		if mediaType != "application/json" {
			writeError(w, http.StatusUnsupportedMediaType, "Expected application/json")
			return
		}
		handler(w, r)
	})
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
	workspaces, tabs := snapshot.labels()
	panes := make(map[string]string, len(snapshot.Panes))
	for _, pane := range snapshot.Panes {
		panes[pane.ID] = pane.Label
	}
	agents := make([]agent, 0, len(snapshot.Agents))
	for _, p := range snapshot.Agents {
		sessionID, snippet := a.history.summary(p.Session)
		prompt, _ := a.detectPasswordPrompt(ctx, p.PaneID)
		agents = append(agents, agent{
			PaneID: p.PaneID, WorkspaceID: p.WorkspaceID, Workspace: workspaces[p.WorkspaceID],
			TabID: p.TabID, Tab: tabs[p.TabID], Name: first(p.Name, panes[p.PaneID]),
			Title: first(p.Title, p.TerminalTitle), Status: agentStatus(p.Status), CWD: first(p.ForegroundCWD, p.CWD),
			SessionID: sessionID, Preview: snippet, PasswordPrompt: prompt.line != "",
			DraftCheck: a.editors.available(ctx, sessionID),
		})
	}
	writeJSON(w, http.StatusOK, struct {
		Agents []agent `json:"agents"`
	}{agents})
}

func (s *herdrSnapshot) labels() (workspaces, tabs map[string]string) {
	workspaces = make(map[string]string, len(s.Workspaces))
	for _, ws := range s.Workspaces {
		workspaces[ws.ID] = ws.Label
	}
	tabs = make(map[string]string, len(s.Tabs))
	for _, tab := range s.Tabs {
		tabs[tab.ID] = tab.Label
	}
	return workspaces, tabs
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
		response := conversationPage{messagePage: page, Name: p.Name, Status: agentStatus(p.Status), DraftCheck: a.editors.available(r.Context(), page.SessionID)}
		for _, workspace := range snapshot.Workspaces {
			if workspace.ID == p.WorkspaceID {
				response.Workspace = workspace.Label
				break
			}
		}
		if response.Name == "" {
			for _, candidate := range snapshot.Panes {
				if candidate.ID == p.PaneID {
					response.Name = candidate.Label
					break
				}
			}
		}
		writeJSON(w, http.StatusOK, response)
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
