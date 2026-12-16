package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeEditor stands in for the omp extension: one Unix socket named by the session ID.
type fakeEditor struct {
	mu       sync.Mutex
	text     string
	id       string // session ID reported in get replies
	silent   bool   // accept connections, never answer
	requests []string
	listener *net.UnixListener
}

func startFakeEditor(t *testing.T, dir, id, text string) *fakeEditor {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(dir, id+".sock"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeEditor{text: text, id: id, listener: listener}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go f.serve(conn)
		}
	}()
	return f
}

func (f *fakeEditor) serve(conn net.Conn) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		return
	}
	var request struct {
		Op     string `json:"op"`
		SHA256 string `json:"sha256"`
	}
	if json.Unmarshal(line, &request) != nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.silent {
		time.Sleep(3 * time.Second)
		return
	}
	f.requests = append(f.requests, request.Op)
	switch request.Op {
	case "get":
		json.NewEncoder(conn).Encode(map[string]any{"session_id": f.id, "text": f.text})
	case "clear":
		sum := sha256.Sum256([]byte(f.text))
		if hex.EncodeToString(sum[:]) != request.SHA256 {
			json.NewEncoder(conn).Encode(map[string]any{"changed": true})
			return
		}
		f.text = ""
		json.NewEncoder(conn).Encode(map[string]any{"cleared": true})
	default:
		json.NewEncoder(conn).Encode(map[string]any{"error": "unsupported"})
	}
}

func (f *fakeEditor) set(text string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.text = text
}

func (f *fakeEditor) state() (text string, requests []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.text, append([]string(nil), f.requests...)
}

func (f *fakeEditor) forget() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = nil
}

func sha(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

type draftConflict struct {
	Code        string `json:"code"`
	Draft       string `json:"draft"`
	DraftSHA256 string `json:"draft_sha256"`
}

func TestPromptDraftOverUnixWithNamedHerdr(t *testing.T) {
	dir := shortTempDir(t)
	const captureScript = `#!/bin/sh
stty raw -echo
printf '\033[?2004hfixture ready\r\n'
cat > "$HOME/pane-input"
`
	herdr, command, _ := namedHerdr(t, dir, "omp", captureScript)
	sessions, editors := filepath.Join(dir, "sessions"), filepath.Join(dir, "editors")
	if err := os.Mkdir(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	const session = "22222222-2222-4222-8222-222222222222"
	sessionPath := filepath.Join(sessions, session+".jsonl")
	writeFixture(t, sessionPath, sessionHeader(session), 0o600)
	client := startAgents(t, config{owner: testOwner, keyHash: testKeyHash(t), socket: filepath.Join(dir, "pocket", "agents.sock"), herdrSocket: herdr.path, sessions: sessions, uploads: filepath.Join(dir, "uploads"), editors: editors})

	var created struct {
		Result struct {
			Pane struct {
				ID string `json:"pane_id"`
			} `json:"root_pane"`
		} `json:"result"`
	}
	if err := json.Unmarshal(command("workspace", "create", "--cwd", dir, "--label", "Draft fixture"), &created); err != nil {
		t.Fatal(err)
	}
	pane := created.Result.Pane.ID
	await(t, func() bool {
		s, err := herdr.snapshot(t.Context())
		return err == nil && len(s.Agents) == 1 && s.Agents[0].PaneID == pane && s.Agents[0].Agent == "omp"
	}, "omp fixture to be recognized")
	await(t, func() bool {
		tail, err := herdr.visibleTail(t.Context(), pane)
		return err == nil && strings.Contains(tail, "fixture ready")
	}, "bracketed paste to be enabled")
	seq := 0
	report := func(status string) {
		seq++
		command("pane", "report-agent-session", "--source", "herdr:omp", "--agent", "omp", "--session-start-source", "resume", "--seq", strconv.Itoa(seq), "--agent-session-path", sessionPath, pane)
		seq++
		command("pane", "report-agent", "--source", "herdr:omp", "--agent", "omp", "--state", status, "--seq", strconv.Itoa(seq), "--agent-session-path", sessionPath, pane)
	}
	report("idle")

	headers := mutationHeaders([]string{"application/json"}, []string{"send-prompt"})
	post := func(input promptRequest) testResponse {
		t.Helper()
		input.SessionID = session
		body, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		return requestBody(t, client, http.MethodPost, agentsPath+"/"+pane+"/prompt", headers, strings.NewReader(string(body)))
	}
	conflict := func(res testResponse, code string) draftConflict {
		t.Helper()
		assertConflict(t, res, code)
		var c draftConflict
		if err := json.Unmarshal(res.body, &c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	checkDraftCheck := func(want bool) {
		t.Helper()
		list := decode[agentList](t, request(t, client, http.MethodGet, agentsPath, ownerHeaders()))
		page := decode[conversationPage](t, request(t, client, http.MethodGet, agentsPath+"/"+pane+"/messages", ownerHeaders()))
		if len(list.Agents) != 1 || list.Agents[0].DraftCheck != want || page.DraftCheck != want {
			t.Fatalf("draft_check: want %v, got agent %+v, page %v", want, list.Agents, page.DraftCheck)
		}
	}
	var want strings.Builder
	paste := func(text string) { want.WriteString("\x1b[200~" + text + "\x1b[201~\r") }

	// No extension socket (session started before install, or not interactive): send as before.
	checkDraftCheck(false)
	assertStatus(t, post(promptRequest{Text: "no extension"}), http.StatusNoContent)
	paste("no extension")
	// Nothing listens on a leftover socket file: same as no extension.
	if err := os.MkdirAll(editors, 0o700); err != nil {
		t.Fatal(err)
	}
	os.Chmod(editors, 0o700)
	stale, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(editors, session+".sock"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	stale.SetUnlinkOnClose(false)
	stale.Close()
	checkDraftCheck(false)
	assertStatus(t, post(promptRequest{Text: "stale socket"}), http.StatusNoContent)
	paste("stale socket")
	// A non-socket at the path is unsafe: nothing is sent.
	if err := os.Remove(filepath.Join(editors, session+".sock")); err != nil {
		t.Fatal(err)
	}
	writeFixture(t, filepath.Join(editors, session+".sock"), "", 0o600)
	assertStatus(t, post(promptRequest{Text: "unsafe socket must not arrive"}), http.StatusServiceUnavailable)
	if err := os.Remove(filepath.Join(editors, session+".sock")); err != nil {
		t.Fatal(err)
	}

	const draft = "unsent <b>draft</b>\nsecond line"
	fake := startFakeEditor(t, editors, session, draft)
	checkDraftCheck(true)
	fake.forget()

	// A draft without a decision sends nothing and is returned for display.
	c := conflict(post(promptRequest{Text: "first"}), "draft_present")
	if c.Draft != draft || c.DraftSHA256 != sha(draft) {
		t.Fatalf("draft_present: %+v", c)
	}
	if text, requests := fake.state(); text != draft || strings.Join(requests, ",") != "get" {
		t.Fatalf("draft_present touched the composer: %q %v", text, requests)
	}
	for name, input := range map[string]promptRequest{
		"unknown action":        {Text: "x", DraftAction: "replace"},
		"overwrite without sum": {Text: "x", DraftAction: draftOverwrite},
		"overwrite bad sum":     {Text: "x", DraftAction: draftOverwrite, DraftSHA256: strings.ToUpper(sha(draft))},
		"append with sum":       {Text: "x", DraftAction: draftAppend, DraftSHA256: sha(draft)},
		"sum without action":    {Text: "x", DraftSHA256: sha(draft)},
	} {
		t.Run(name, func(t *testing.T) { assertStatus(t, post(input), http.StatusBadRequest) })
	}

	// Append keeps the draft; omp receives draft and message as it always did.
	assertStatus(t, post(promptRequest{Text: "appended", DraftAction: draftAppend}), http.StatusNoContent)
	paste("appended")
	if text, _ := fake.state(); text != draft {
		t.Fatalf("append changed the draft: %q", text)
	}

	// The draft changed after Pocket showed it: nothing is cleared or sent.
	fake.set("edited on the keyboard")
	fake.forget()
	c = conflict(post(promptRequest{Text: "stale overwrite", DraftAction: draftOverwrite, DraftSHA256: sha(draft)}), "draft_changed")
	if c.Draft != "edited on the keyboard" || c.DraftSHA256 != sha("edited on the keyboard") {
		t.Fatalf("draft_changed: %+v", c)
	}
	if text, requests := fake.state(); text != "edited on the keyboard" || strings.Join(requests, ",") != "get,clear,get" {
		t.Fatalf("changed overwrite: %q %v", text, requests)
	}

	// Overwrite clears first and then sends, so a slash command arrives at an empty composer.
	assertStatus(t, post(promptRequest{Text: "/help", DraftAction: draftOverwrite, DraftSHA256: c.DraftSHA256}), http.StatusNoContent)
	paste("/help")
	if text, requests := fake.state(); text != "" || strings.Join(requests, ",") != "get,clear,get,get,clear" {
		t.Fatalf("overwrite: %q %v", text, requests)
	}

	// A draft emptied after the 409 leaves nothing to overwrite; the message is sent.
	assertStatus(t, post(promptRequest{Text: "after empty", DraftAction: draftOverwrite, DraftSHA256: sha(draft)}), http.StatusNoContent)
	paste("after empty")
	assertStatus(t, post(promptRequest{Text: "empty composer"}), http.StatusNoContent)
	paste("empty composer")

	// A blocked agent refuses before anything is cleared.
	fake.set(draft)
	fake.forget()
	report("blocked")
	assertConflict(t, post(promptRequest{Text: "blocked", DraftAction: draftOverwrite, DraftSHA256: sha(draft)}), "agent_blocked")
	if text, requests := fake.state(); text != draft || strings.Contains(strings.Join(requests, ","), "clear") {
		t.Fatalf("blocked overwrite cleared the draft: %q %v", text, requests)
	}
	report("idle")

	// An extension that answers for another session cannot be trusted.
	fake.mu.Lock()
	fake.id = "33333333-3333-4333-8333-333333333333"
	fake.mu.Unlock()
	assertStatus(t, post(promptRequest{Text: "wrong session must not arrive", DraftAction: draftAppend}), http.StatusServiceUnavailable)
	fake.mu.Lock()
	fake.id = session
	fake.silent = true
	fake.mu.Unlock()
	started := time.Now()
	assertStatus(t, post(promptRequest{Text: "silent must not arrive", DraftAction: draftAppend}), http.StatusServiceUnavailable)
	if elapsed := time.Since(started); elapsed > 2500*time.Millisecond {
		t.Fatalf("silent extension held the request for %v", elapsed)
	}

	// Every accepted prompt arrived in order, once; rejected ones never reached the pane.
	var received []byte
	await(t, func() bool {
		received, _ = os.ReadFile(filepath.Join(dir, "pane-input"))
		return len(received) >= want.Len()
	}, "all accepted prompts on the isolated PTY")
	if string(received) != want.String() {
		t.Fatalf("pane input = %q, want exactly %q", received, want.String())
	}
}

func TestEditorSocketIsConfined(t *testing.T) {
	root := shortTempDir(t)
	editors := filepath.Join(root, "editors")
	e := editorClient{dir: editors}
	for _, id := range []string{"", "../x", "a/b", "a.b", strings.Repeat("a", 65), "a b"} {
		if path, ok, err := e.socket(id); ok || err != nil || path != "" {
			t.Errorf("session ID %q: %q %v %v", id, path, ok, err)
		}
	}
	if err := os.Mkdir(editors, 0o755); err != nil {
		t.Fatal(err)
	}
	os.Chmod(editors, 0o755)
	if _, _, err := e.socket("abc"); err == nil {
		t.Error("accepted a group-readable editors directory")
	}
	os.Chmod(editors, 0o700)
	if _, ok, err := e.socket("abc"); ok || err != nil {
		t.Errorf("missing socket: %v %v", ok, err)
	}
	if err := os.Symlink(root, filepath.Join(editors, "abc.sock")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.socket("abc"); err == nil {
		t.Error("followed a symlink named like a socket")
	}
}
