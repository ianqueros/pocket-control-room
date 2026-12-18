package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const testOwner = "owner@example.test"

func TestSessionAppearingDuringResolution(t *testing.T) {
	root := t.TempDir()
	store, err := openHistory(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.root.Close() })

	const pending = "11111111-1111-4111-8111-111111111111"
	const actual = "22222222-2222-4222-8222-222222222222"
	path := filepath.Join(root, "2026-01-01T00-00-00-123Z_"+pending+".jsonl")
	real, err := filepath.EvalSymlinks(path)
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected the session file to be absent: %v", err)
	}
	// Publish the real session after the first lookup but before the pending check.
	writeFixture(t, path, sessionHeader(actual), 0o600)

	store.mu.Lock()
	defer store.mu.Unlock()
	session, err := store.openSessionPath(path, real, err)
	if err != nil || session.file == nil {
		t.Fatalf("new session file not opened (pending ID %q): %v", session.pendingID, err)
	}
	history, err := store.load(session)
	if err != nil {
		t.Fatal(err)
	}
	if history.id != actual {
		t.Fatalf("expected the new file's header ID %q, got %q", actual, history.id)
	}
}

const historySessionID = "11111111-1111-4111-8111-111111111111"

type historyHTTPFixture struct {
	dir, work, path, socket, pane string
	client                       *http.Client
	rpc                          herdrClient
	command                      func(...string) []byte
	stop                         func()
	seq                          int
}

func newHistoryHTTPFixture(t *testing.T) *historyHTTPFixture {
	t.Helper()
	dir := shortTempDir(t)
	sessions := filepath.Join(dir, ".omp", "agent", "sessions")
	work := filepath.Join(sessions, "synthetic-workspace")
	if err := os.MkdirAll(work, 0o700); err != nil {
		t.Fatal(err)
	}
	rpc, command, stop := namedHerdr(t, dir, "omp", "#!/bin/sh\nprintf '\\033]0;Fixture title\\007%s\\r\\n%s' 'synthetic terminal marker' '[sudo] password for fixture:'\nIFS= read -r unused\n")
	socket := filepath.Join(dir, "pocket", "agents.sock")
	client := startAgents(t, config{owner: testOwner, keyHash: testKeyHash(t), socket: socket, herdrSocket: rpc.path, sessions: sessions, uploads: filepath.Join(dir, "uploads")})
	return &historyHTTPFixture{
		dir: dir, work: work, path: filepath.Join(work, "2026-01-01T00-00-00_"+historySessionID+".jsonl"),
		socket: socket, client: client, rpc: rpc, command: command, stop: stop,
	}
}

func (f *historyHTTPFixture) startPane(t *testing.T) {
	t.Helper()
	session := `{"type":"title","title":"private title metadata"}` + "\n" + sessionHeader(historySessionID) + `
{"type":"message","id":"one","parentId":null,"timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":[{"type":"text","text":"question"},{"type":"image","data":"private image"}]}}
{"type":"message","id":"two","parentId":"one","message":{"role":"assistant","content":[{"type":"thinking","thinking":"private thought"},{"type":"text","text":"First"},{"type":"toolCall","name":"private call"},{"type":"text","text":"answer"}]}}
{"type":"custom_message","id":"custom","parentId":"two","content":"private custom"}
{"type":"message","id":"tool","parentId":"custom","message":{"role":"toolResult","content":[{"type":"text","text":"private tool result ` + strings.Repeat("x", 80<<10) + `"}]}}
{"type":"custom_message","id":"three","parentId":"tool","timestamp":"2026-01-01T00:00:03Z","customType":"skill-prompt","display":true,"content":"private expanded skill","details":{"name":"fixture","prompt":"follow-up /skill:fixture"}}
{"type":"message","id":"four","parentId":"three","message":{"role":"assistant","content":[{"type":"text","text":"Latest   answer"}]}}
{"type":"message","id":"sibling","parentId":"three","message":{"role":"assistant","content":[{"type":"text","text":"Other branch answer"}]}}
{"type":"custom","id":"marker","parentId":"four","message":{"content":"not a chat message"}}
{"type":"title","title":"Does not move the leaf"}
{"type":"message","id":"five","parentId":"sibling","message":{"role":"assistant","content":[{"type":"text","text":"Only after newline"}]}}`
	writeFixture(t, f.path, session, 0o600)

	var created struct {
		Result struct {
			Pane struct {
				ID  string `json:"pane_id"`
				Tab string `json:"tab_id"`
			} `json:"root_pane"`
		} `json:"result"`
	}
	if err := json.Unmarshal(f.command("workspace", "create", "--cwd", f.work, "--label", "Fixture workspace"), &created); err != nil {
		t.Fatal(err)
	}
	f.pane = created.Result.Pane.ID
	if f.pane == "" {
		t.Fatal("herdr did not create a pane")
	}
	f.command("tab", "rename", created.Result.Pane.Tab, "Fixture tab")
	f.command("pane", "rename", f.pane, "Fixture pane")
	// The synthetic shell writes its prompt on startup. No input is sent to the pane.
	await(t, func() bool {
		tail, err := f.rpc.visibleTail(t.Context(), f.pane)
		return err == nil && strings.Contains(tail, "[sudo] password for fixture:")
	}, "synthetic pane output")
	await(t, func() bool {
		s, err := f.rpc.snapshot(t.Context())
		return err == nil && len(s.Agents) == 1 && s.Agents[0].PaneID == f.pane
	}, "herdr to detect the synthetic omp process")
	f.reportSession(f.path)
}

func (f *historyHTTPFixture) reportSession(path string) {
	f.seq++
	f.command("pane", "report-agent-session", "--source", "herdr:omp", "--agent", "omp", "--session-start-source", "resume", "--seq", strconv.Itoa(f.seq), "--agent-session-path", path, f.pane)
	f.seq++
	f.command("pane", "report-agent", "--source", "herdr:omp", "--agent", "omp", "--state", "blocked", "--seq", strconv.Itoa(f.seq), "--agent-session-path", path, f.pane)
}

func (f *historyHTTPFixture) get(t *testing.T, path string) testResponse {
	t.Helper()
	return request(t, f.client, http.MethodGet, path, ownerHeaders())
}

func (f *historyHTTPFixture) messages(t *testing.T, query string) messagePage {
	t.Helper()
	return decode[messagePage](t, f.get(t, agentsPath+"/"+f.pane+"/messages"+query))
}

func (f *historyHTTPFixture) agent(t *testing.T, endpoint string) agent {
	t.Helper()
	got := decode[agentList](t, f.get(t, endpoint))
	if len(got.Agents) != 1 {
		t.Fatalf("%s: want one agent, got %+v", endpoint, got)
	}
	return got.Agents[0]
}

func TestAgentsHTTP(t *testing.T) {
	t.Run("empty list and private socket", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		if got := decode[agentList](t, f.get(t, agentsPath)); got.Agents == nil || len(got.Agents) != 0 {
			t.Errorf("empty herdr list: %+v", got)
		}
		if mode := modeAt(t, filepath.Dir(f.socket)); mode.Perm() != 0o700 {
			t.Errorf("socket directory mode: %v", mode)
		}
		if mode := modeAt(t, f.socket); mode.Perm() != 0o600 || mode&os.ModeSocket == 0 {
			t.Errorf("socket mode: %v", mode)
		}
	})

	t.Run("labels and preview without terminal output", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		f.startPane(t)
		for _, endpoint := range []string{agentsPath, agentsPath + "/", "/"} {
			res := f.get(t, endpoint)
			got := decode[agentList](t, res)
			if len(got.Agents) != 1 {
				t.Errorf("%s: want one agent, got %+v", endpoint, got)
				continue
			}
			a := got.Agents[0]
			if a.PaneID != f.pane || a.Workspace != "Fixture workspace" || a.Tab != "Fixture tab" || a.Name != "Fixture pane" || a.Title != "Fixture title" || a.Status != "blocked" || a.CWD != f.work || a.SessionID != historySessionID || a.Preview != "Latest answer" || a.PasswordPrompt {
				t.Errorf("%s: wrong agent: %+v", endpoint, a)
			}
			if bytes.Contains(res.body, []byte("synthetic terminal marker")) || bytes.Contains(res.body, []byte("password for fixture")) {
				t.Error("agent listing leaked terminal output")
			}
		}
		found := decode[struct {
			Prompts []passwordPrompt `json:"prompts"`
		}](t, f.get(t, agentsPath+"/password-prompts")).Prompts
		if found == nil || len(found) != 0 {
			t.Errorf("agent output impersonating sudo qualified as a password prompt: %+v", found)
		}
	})

	t.Run("message pages and cursors", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		f.startPane(t)
		messages := agentsPath + "/" + f.pane + "/messages"
		t.Run("history and conversation metadata", func(t *testing.T) {
			firstPage := decode[conversationPage](t, f.get(t, messages+"?limit=2"))
			if firstPage.Workspace != "Fixture workspace" || firstPage.Name != "Fixture pane" || firstPage.Status != "blocked" {
				t.Errorf("wrong conversation labels or status: %+v", firstPage)
			}
			page := firstPage.messagePage
			checkMessages(t, page, historySessionID, "three", "three", "four")
			if got, want := page.Messages[0], (message{ID: "three", Role: "user", Timestamp: "2026-01-01T00:00:03Z", Text: "follow-up /skill:fixture"}); got != want {
				t.Errorf("skill prompt: got %+v, want %+v", got, want)
			}
			escapedPane := strings.ReplaceAll(f.pane, ":", "%3A")
			page = decode[messagePage](t, f.get(t, "/"+escapedPane+"/messages?before="+page.NextBefore))
			checkMessages(t, page, historySessionID, "", "one", "two")
			want := []message{
				{ID: "one", Role: "user", Timestamp: "2026-01-01T00:00:01Z", Text: "question"},
				{ID: "two", Role: "assistant", Text: "First\nanswer"},
			}
			if !reflect.DeepEqual(page.Messages, want) {
				t.Errorf("messages include incorrect text or roles: %+v", page.Messages)
			}
		})
		for _, q := range []string{"?limit=0", "?limit=101", "?limit=2&limit=1", "?before=%XX", "?before=two&before=one", "?before=gone", "?before=sibling", "?before=marker"} {
			t.Run(q, func(t *testing.T) {
				assertStatus(t, f.get(t, messages+q), http.StatusBadRequest)
			})
		}
		t.Run("unknown pane", func(t *testing.T) {
			assertStatus(t, f.get(t, agentsPath+"/w0:p0/messages"), http.StatusNotFound)
		})
	})

	t.Run("finishing a partial line switches branches", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		f.startPane(t)
		checkMessages(t, f.messages(t, ""), historySessionID, "", "one", "two", "three", "four")
		appendFixture(t, f.path, "\n")
		checkMessages(t, f.messages(t, "?limit=1"), historySessionID, "five", "five")
		checkMessages(t, f.messages(t, "?before=five&limit=2"), historySessionID, "three", "three", "sibling")
		checkMessages(t, f.messages(t, ""), historySessionID, "", "one", "two", "three", "sibling", "five")
		assertStatus(t, f.get(t, agentsPath+"/"+f.pane+"/messages?before=four"), http.StatusBadRequest)
		if got := f.agent(t, agentsPath).Preview; got != "Only after newline" {
			t.Errorf("preview after append: %q", got)
		}
	})

	t.Run("truncation and replacement invalidate cached history", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		f.startPane(t)
		checkMessages(t, f.messages(t, ""), historySessionID, "", "one", "two", "three", "four")

		const id2 = "22222222-2222-4222-8222-222222222222"
		const id3 = "33333333-3333-4333-8333-333333333333"
		// Same inode after truncation; a larger replacement must also reset the cache.
		writeFixture(t, f.path, sessionHeader(id2)+textEntry("six", "After truncation"), 0o600)
		t.Run("truncate", func(t *testing.T) {
			checkMessages(t, f.messages(t, ""), id2, "", "six")
		})
		t.Run("replace", func(t *testing.T) {
			replacement := filepath.Join(f.work, "replacement")
			writeFixture(t, replacement, sessionHeader(id3)+textEntry("seven", strings.Repeat("界", 200)), 0o600)
			if err := os.Rename(replacement, f.path); err != nil {
				t.Fatal(err)
			}
			checkMessages(t, f.messages(t, ""), id3, "", "seven")
			if got := f.agent(t, agentsPath).Preview; got != strings.Repeat("界", 160)+"…" {
				t.Errorf("preview after replacement: %q", got)
			}
		})
	})

	t.Run("only regular files within the sessions root", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		f.startPane(t)
		outside := filepath.Join(f.dir, "outside.jsonl")
		writeFixture(t, outside, sessionHeader("outside")+textEntry("outside", "Never return this"), 0o600)
		alias := filepath.Join(f.work, "alias.jsonl")
		t.Run("symlink within the root", func(t *testing.T) {
			if err := os.Symlink(f.path, alias); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if err := os.Remove(alias); err != nil {
					t.Error(err)
				}
			})
			f.reportSession(alias)
			checkMessages(t, f.messages(t, ""), historySessionID, "", "one", "two", "three", "four")
		})

		fifo := filepath.Join(f.work, "not-a-file.jsonl")
		for _, tc := range []struct {
			path  string
			setup func() error
		}{
			{alias, func() error { return os.Symlink(outside, alias) }},
			{outside, nil},
			{fifo, func() error { return syscall.Mkfifo(fifo, 0o600) }},
		} {
			t.Run(filepath.Base(tc.path), func(t *testing.T) {
				if tc.setup != nil {
					if err := tc.setup(); err != nil {
						t.Fatal(err)
					}
				}
				f.reportSession(tc.path)
				res := f.get(t, agentsPath+"/"+f.pane+"/messages")
				if res.status != http.StatusNotFound || bytes.Contains(res.body, []byte("Never return this")) {
					t.Errorf("unsafe session %s: %d %s", filepath.Base(tc.path), res.status, res.body)
				}
				if a := f.agent(t, agentsPath); a.SessionID != "" || a.Preview != "" {
					t.Error("agent list leaked unconfined session information")
				}
			})
		}
	})

	t.Run("herdr unavailable", func(t *testing.T) {
		f := newHistoryHTTPFixture(t)
		f.stop()
		for _, endpoint := range []string{agentsPath, agentsPath + "/w0:p0/messages"} {
			assertStatus(t, f.get(t, endpoint), http.StatusServiceUnavailable)
		}
	})
}

func TestRejectsProtocolMismatchBeforeListening(t *testing.T) {
	dir := shortTempDir(t)
	path := filepath.Join(dir, "herdr.sock")
	upstream, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	requestLine := make(chan string, 1)
	go func() {
		conn, err := upstream.AcceptUnix()
		if err != nil {
			requestLine <- ""
			return
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(time.Second))
		line, _ := bufio.NewReader(conn).ReadString('\n')
		requestLine <- line
		io.WriteString(conn, `{"id":"pocket-agents","result":{"type":"pong","version":"fixture","protocol":21}}`+"\n")
	}()
	socket := filepath.Join(dir, "pocket", "agents.sock")
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := run(ctx, config{owner: testOwner, keyHash: testKeyHash(t), socket: socket, herdrSocket: path, sessions: dir, uploads: filepath.Join(dir, "uploads")}); err == nil || !strings.Contains(err.Error(), "protocol 21, want 22") {
		t.Fatalf("want protocol mismatch, got %v", err)
	}
	if line := <-requestLine; !strings.HasSuffix(line, "\n") || !strings.Contains(line, `"method":"ping","params":{}`) {
		t.Errorf("expected newline-framed ping, got %q", line)
	}
	if _, err := os.Lstat(socket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket must not exist on mismatch: %v", err)
	}
}

func TestOwnerAndMethodsOverUnix(t *testing.T) {
	// No upstream is needed: these requests must be rejected before touching herdr.
	client := serveTestHandler(t, (&app{owner: testOwner, keyHash: testKeyHash(t)}).handler())
	for _, logins := range [][]string{nil, {"other@example.test"}, {testOwner, testOwner}, {testOwner + ", " + testOwner}} {
		h := http.Header{"Tailscale-User-Login": logins}
		for _, tc := range []struct{ method, path string }{
			{http.MethodGet, agentsPath}, {http.MethodGet, agentsPath + "/w1:p1/messages"},
			{http.MethodPost, agentsPath + "/w1:p1/prompt"}, {http.MethodPost, agentsPath + "/uploads"},
			{http.MethodGet, agentsPath + "/password-prompts"}, {http.MethodPost, agentsPath + "/panes/w1:p1/password"},
			{http.MethodOptions, agentsPath}, {http.MethodGet, "/unknown"},
		} {
			if got := request(t, client, tc.method, tc.path, h); got.status != http.StatusForbidden {
				t.Errorf("%s %s with %v: want 403, got %d", tc.method, tc.path, logins, got.status)
			}
		}
	}
	for _, path := range []string{
		"/unknown", "/api//agents", "/api/./agents", "/api/other/../agents", "/%2E/messages",
		"/nested%2Fpane/prompt", "/api%2Fagents", "/api/agents/uploads/",
	} {
		t.Run(path, func(t *testing.T) {
			res := request(t, client, http.MethodPost, path, ownerHeaders())
			if res.status != http.StatusNotFound || string(res.body) != "{\"error\":\"Not Found\"}\n" || res.headers.Get("Location") != "" {
				t.Fatalf("want JSON 404 without redirect, got %d %v %s", res.status, res.headers, res.body)
			}
		})
	}
	for _, tc := range []struct{ method, path, allow string }{
		{http.MethodOptions, "*", http.MethodGet}, {http.MethodOptions, agentsPath, http.MethodGet},
		{http.MethodOptions, "/unknown", http.MethodGet}, {http.MethodPost, agentsPath, http.MethodGet},
		{http.MethodHead, agentsPath + "/w1:p1/messages", http.MethodGet},
		{http.MethodOptions, agentsPath + "/uploads", http.MethodPost}, {http.MethodOptions, agentsPath + "/w1:p1/prompt", http.MethodPost},
		{http.MethodOptions, agentsPath + "/password-prompts", http.MethodGet}, {http.MethodOptions, agentsPath + "/panes/w1:p1/password", http.MethodPost},
	} {
		h := ownerHeaders()
		h.Set("Origin", "https://other.example.test")
		h.Set("Access-Control-Request-Method", http.MethodPost)
		h.Set("Access-Control-Request-Headers", "content-type,x-pocket-intent")
		res := request(t, client, tc.method, tc.path, h)
		if res.status != http.StatusMethodNotAllowed || res.headers.Get("Allow") != tc.allow {
			t.Errorf("%s %s: want 405 with Allow: %s, got %d %v", tc.method, tc.path, tc.allow, res.status, res.headers)
		}
		for name := range res.headers {
			if strings.HasPrefix(strings.ToLower(name), "access-control-") {
				t.Errorf("sent CORS header %s", name)
			}
		}
	}
}

type agentList struct {
	Agents []agent `json:"agents"`
}

func checkMessages(t *testing.T, page messagePage, session, cursor string, ids ...string) {
	t.Helper()
	got := make([]string, 0, len(page.Messages))
	for _, m := range page.Messages {
		got = append(got, m.ID)
	}
	if page.SessionID != session || page.NextBefore != cursor || !reflect.DeepEqual(got, ids) {
		t.Fatalf("want session %s, cursor %q, messages %v; got session %s, cursor %q, messages %v", session, cursor, ids, page.SessionID, page.NextBefore, got)
	}
}

func sessionHeader(id string) string {
	return `{"type":"session","version":3,"id":"` + id + `","timestamp":"2026-01-01T00:00:00Z"}` + "\n"
}

func textEntry(id, text string) string {
	return `{"type":"message","id":"` + id + `","parentId":null,"message":{"role":"assistant","content":[{"type":"text","text":"` + text + `"}]}}` + "\n"
}

func shortTempDir(t *testing.T) string {
	t.Helper()
	path, err := os.MkdirTemp("", "pa-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(path) })
	return path
}

func namedHerdr(t *testing.T, dir, shellName, script string) (herdrClient, func(...string) []byte, func()) {
	t.Helper()
	bin, err := exec.LookPath("herdr")
	if err != nil {
		t.Skip("herdr is not installed")
	}
	const name = "pocket-test"
	cfg := filepath.Join(dir, "config")
	shell := filepath.Join(dir, shellName) // Herdr detects foreground agents by process name.
	writeFixture(t, shell, script, 0o700)
	// Do not inherit HERDR_SOCKET_PATH, HERDR_* state, or the user's config and shell.
	env := []string{"HOME=" + dir, "XDG_CONFIG_HOME=" + cfg, "XDG_DATA_HOME=" + filepath.Join(dir, "data"),
		"XDG_STATE_HOME=" + filepath.Join(dir, "state"), "XDG_RUNTIME_DIR=" + dir, "SHELL=" + shell,
		"TERM=xterm-256color", "PATH=" + os.Getenv("PATH")}
	makeCommand := func(ctx context.Context, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, bin, append([]string{"--session", name}, args...)...)
		cmd.Dir, cmd.Env = dir, env
		return cmd
	}
	server := makeCommand(context.Background(), "server")
	var stderr bytes.Buffer
	server.Stderr = &stderr
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- server.Wait() }()
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		output, err := makeCommand(ctx, "server", "stop").CombinedOutput()
		if err != nil {
			server.Process.Kill()
		}
		select {
		case waitErr := <-done:
			if err != nil || waitErr != nil {
				t.Errorf("isolated herdr shutdown: command %v, process %v, output %s%s", err, waitErr, output, stderr.String())
			}
		case <-ctx.Done():
			server.Process.Kill()
			<-done
			t.Errorf("isolated herdr shutdown timed out: %s", stderr.String())
		}
	}
	t.Cleanup(stop)
	rpc := herdrClient{path: filepath.Join(cfg, "herdr", "sessions", name, "herdr.sock")}
	await(t, func() bool { return rpc.check(t.Context()) == nil }, "isolated herdr socket")
	command := func(args ...string) []byte {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		output, err := makeCommand(ctx, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("isolated herdr %s: %v: %s", strings.Join(args[:2], " "), err, output)
		}
		return output
	}
	return rpc, command, stop
}

func startAgents(t *testing.T, cfg config) *http.Client {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- run(ctx, cfg) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("agents server: %v", err)
		}
	})
	await(t, func() bool {
		info, err := os.Lstat(cfg.socket)
		return err == nil && info.Mode().Perm() == 0o600
	}, "private agents socket")
	return unixClient(t, cfg.socket)
}

func serveTestHandler(t *testing.T, handler http.Handler) *http.Client {
	t.Helper()
	path := filepath.Join(shortTempDir(t), "socket")
	listener, err := listenPrivate(path)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler, DisableGeneralOptionsHandler: true}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()
	t.Cleanup(func() {
		srv.Close()
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("serve: %v", err)
		}
	})
	return unixClient(t, path)
}

func unixClient(t *testing.T, path string) *http.Client {
	t.Helper()
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 6 * time.Second}
}

type testResponse struct {
	status  int
	headers http.Header
	body    []byte
}

func request(t *testing.T, client *http.Client, method, target string, headers http.Header) testResponse {
	t.Helper()
	return requestBody(t, client, method, target, headers, nil)
}

func requestBody(t *testing.T, client *http.Client, method, target string, headers http.Header, body io.Reader) testResponse {
	t.Helper()
	url := "http://pocket.test" + target
	if target == "*" {
		url = "http://pocket.test/"
	}
	req, err := http.NewRequestWithContext(t.Context(), method, url, body)
	if err != nil {
		t.Fatal(err)
	}
	if target == "*" {
		req.URL.Path = "*"
	}
	req.Header = headers
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, target, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return testResponse{res.StatusCode, res.Header, data}
}

func ownerHeaders() http.Header {
	return http.Header{
		"Tailscale-User-Login": {testOwner},
		"Authorization":        {"Bearer " + testKey},
	}
}

func decode[T any](t *testing.T, res testResponse) T {
	t.Helper()
	if res.status != http.StatusOK || res.headers.Get("Cache-Control") != "no-store" {
		t.Fatalf("want 200 and no-store, got %d %v %s", res.status, res.headers, res.body)
	}
	var v T
	if err := json.Unmarshal(res.body, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func await(t *testing.T, check func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func modeAt(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode()
}

func writeFixture(t *testing.T, path, data string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
}

func appendFixture(t *testing.T, path, data string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(data)
	if err := errors.Join(err, f.Close()); err != nil {
		t.Fatal(err)
	}
}
