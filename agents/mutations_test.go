package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const pngFixture = "\x89PNG\r\n\x1a\nfixture"
const jpegFixture = "\xff\xd8\xfffixture"
const webpFixture = "RIFF\x0c\x00\x00\x00WEBPVP8 fixture"

func TestImageUploadsOverUnix(t *testing.T) {
	dir := filepath.Join(shortTempDir(t), "uploads")
	store, err := openUploads(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.root.Close() })
	client := serveTestHandler(t, (&app{owner: testOwner, keyHash: testKeyHash(t), uploads: store}).handler())
	post := func(t *testing.T, types, intents []string, body io.Reader) testResponse {
		t.Helper()
		return requestBody(t, client, http.MethodPost, agentsPath+"/uploads", mutationHeaders(types, intents), body)
	}
	for _, tc := range []struct {
		name, body    string
		types, intent []string
		status        int
	}{
		{"missing intent", pngFixture, []string{"image/png"}, nil, 403},
		{"wrong intent", pngFixture, []string{"image/png"}, []string{"send-prompt"}, 403},
		{"duplicate intent", pngFixture, []string{"image/png"}, []string{"upload-image", "upload-image"}, 403},
		{"missing type", pngFixture, nil, []string{"upload-image"}, 415},
		{"wrong type", pngFixture, []string{"application/json"}, []string{"upload-image"}, 415},
		{"duplicate type", pngFixture, []string{"image/png", "image/png"}, []string{"upload-image"}, 415},
		{"bad magic", "not an image", []string{"image/png"}, []string{"upload-image"}, 400},
		{"wrong magic", jpegFixture, []string{"image/png"}, []string{"upload-image"}, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertStatus(t, post(t, tc.types, tc.intent, strings.NewReader(tc.body)), tc.status)
		})
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("rejected requests left files: %v, %v", files, err)
	}
	if mode := modeAt(t, dir).Perm(); mode != 0o700 {
		t.Fatalf("upload directory mode %o", mode)
	}
	for _, tc := range []struct{ mime, ext, content string }{
		{"image/png", ".png", pngFixture}, {"image/jpeg", ".jpg", jpegFixture}, {"image/webp", ".webp", webpFixture},
	} {
		t.Run(tc.mime, func(t *testing.T) {
			id := readUploadID(t, post(t, []string{tc.mime}, []string{"upload-image"}, strings.NewReader(tc.content)))
			path := filepath.Join(dir, id+tc.ext)
			if mode := modeAt(t, path); !mode.IsRegular() || mode.Perm() != 0o600 {
				t.Fatalf("stored image mode %v", mode)
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != tc.content {
				t.Fatalf("stored image bytes %q, err %v", got, err)
			}
		})
	}
	// An unknown-length transport forces the server to enforce the limit while reading.
	stream := func(size int64) io.Reader {
		return io.MultiReader(strings.NewReader(pngFixture), io.LimitReader(zeroReader{}, size-int64(len(pngFixture))))
	}
	types, intents := []string{"image/png"}, []string{"upload-image"}
	id := readUploadID(t, post(t, types, intents, stream(10<<20)))
	if info, err := os.Stat(filepath.Join(dir, id+".png")); err != nil || info.Size() != 10<<20 {
		t.Fatalf("exact-limit upload: %v, %v", info, err)
	}
	assertStatus(t, post(t, types, intents, stream((10<<20)+1)), http.StatusRequestEntityTooLarge)
	if files, err := os.ReadDir(dir); err != nil || len(files) != 4 {
		t.Fatalf("oversized upload left a partial file: %v, %v", files, err)
	}
}

func TestPromptOverUnixWithNamedHerdr(t *testing.T) {
	dir := shortTempDir(t)
	const captureScript = `#!/bin/sh
stty raw -echo
printf '\033[?2004hfixture ready\r\n'
cat > "$HOME/pane-input"
`
	herdr, command, stop := namedHerdr(t, dir, "omp", captureScript)
	sessions := filepath.Join(dir, "sessions")
	uploads := filepath.Join(dir, "uploads")
	for _, path := range []string{sessions, uploads} {
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	const stale = "11111111-1111-4111-8111-111111111111"
	const current = "22222222-2222-4222-8222-222222222222"
	stalePath, currentPath := filepath.Join(sessions, stale+".jsonl"), filepath.Join(sessions, current+".jsonl")
	writeFixture(t, stalePath, sessionHeader(stale), 0o600)
	writeFixture(t, currentPath, `{"type":"title","title":"Fixture"}`+"\n"+sessionHeader(current), 0o600)

	oldImage := filepath.Join(uploads, strings.Repeat("a", 32)+".png")
	unrelated := filepath.Join(uploads, "unrelated.png")
	freshImage := filepath.Join(uploads, strings.Repeat("b", 32)+".jpg")
	for _, path := range []string{oldImage, unrelated, freshImage} {
		writeFixture(t, path, "fixture", 0o600)
	}
	oldTime := time.Now().Add(-8 * 24 * time.Hour)
	for _, path := range []string{oldImage, unrelated} {
		if err := os.Chtimes(path, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}
	const linkID = "cccccccccccccccccccccccccccccccc"
	outside := filepath.Join(dir, "outside.png")
	writeFixture(t, outside, pngFixture, 0o600)
	if err := os.Symlink(outside, filepath.Join(uploads, linkID+".png")); err != nil {
		t.Fatal(err)
	}

	client := startAgents(t, config{owner: testOwner, keyHash: testKeyHash(t), socket: filepath.Join(dir, "pocket", "agents.sock"), herdrSocket: herdr.path, sessions: sessions, uploads: uploads})
	t.Run("startup expiry only removes expired uploads", func(t *testing.T) {
		if _, err := os.Lstat(oldImage); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("startup expiry did not delete old upload: %v", err)
		}
		for _, path := range []string{unrelated, freshImage, outside} {
			if _, err := os.Stat(path); err != nil {
				t.Errorf("startup expiry removed %s: %v", filepath.Base(path), err)
			}
		}
	})

	var created struct {
		Result struct {
			Pane struct {
				ID string `json:"pane_id"`
			} `json:"root_pane"`
		} `json:"result"`
	}
	if err := json.Unmarshal(command("workspace", "create", "--cwd", dir, "--label", "Prompt fixture"), &created); err != nil {
		t.Fatal(err)
	}
	pane := created.Result.Pane.ID
	if pane == "" {
		t.Fatal("isolated herdr did not create a pane")
	}
	await(t, func() bool {
		s, err := herdr.snapshot(t.Context())
		return err == nil && len(s.Agents) == 1 && s.Agents[0].PaneID == pane && s.Agents[0].Agent == "omp"
	}, "omp fixture to be recognized")
	await(t, func() bool {
		tail, err := herdr.visibleTail(t.Context(), pane)
		return err == nil && strings.Contains(tail, "fixture ready")
	}, "bracketed paste to be enabled")
	seq := 0
	reportSession := func(source, path string) {
		seq++
		command("pane", "report-agent-session", "--source", "herdr:omp", "--agent", "omp", "--session-start-source", source, "--seq", strconv.Itoa(seq), "--agent-session-path", path, pane)
	}
	reportStatus := func(status, path string) {
		seq++
		command("pane", "report-agent", "--source", "herdr:omp", "--agent", "omp", "--state", status, "--seq", strconv.Itoa(seq), "--agent-session-path", path, pane)
	}
	reportSession("startup", stalePath)
	msgPath := agentsPath + "/" + pane + "/messages"
	get := func(t *testing.T, path string) testResponse {
		t.Helper()
		return request(t, client, http.MethodGet, path, ownerHeaders())
	}
	t.Run("previous session is visible before switching", func(t *testing.T) {
		if page := decode[messagePage](t, get(t, msgPath)); page.SessionID != stale {
			t.Errorf("fixture did not establish the initial session: %+v", page)
		}
	})
	reportSession("resume", currentPath)
	reportStatus("blocked", currentPath)

	promptPath := agentsPath + "/" + pane + "/prompt"
	goodPromptHeaders := mutationHeaders([]string{"application/json; charset=utf-8"}, []string{"send-prompt"})
	post := func(t *testing.T, endpoint string, headers http.Header, input promptRequest) testResponse {
		t.Helper()
		body, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		return requestBody(t, client, http.MethodPost, endpoint, headers, bytes.NewReader(body))
	}
	for _, tc := range []struct {
		name          string
		types, intent []string
		status        int
	}{
		{"missing intent", []string{"application/json"}, nil, 403},
		{"wrong intent", []string{"application/json"}, []string{"upload-image"}, 403},
		{"duplicate intent", []string{"application/json"}, []string{"send-prompt", "send-prompt"}, 403},
		{"missing type", nil, []string{"send-prompt"}, 415},
		{"wrong type", []string{"text/plain"}, []string{"send-prompt"}, 415},
		{"duplicate type", []string{"application/json", "text/plain"}, []string{"send-prompt"}, 415},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertStatus(t, post(t, promptPath, mutationHeaders(tc.types, tc.intent), promptRequest{Text: "must not arrive", SessionID: current}), tc.status)
		})
	}
	t.Run("stale session", func(t *testing.T) {
		assertConflict(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "stale must not arrive", SessionID: stale}), "session_changed")
	})
	t.Run("blocked agent", func(t *testing.T) {
		assertConflict(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "blocked must not arrive", SessionID: current}), "agent_blocked")
	})
	reportStatus("idle", currentPath)
	for _, tc := range []struct {
		name, text string
		ids        []string
		status     int
	}{
		{"unknown upload", "nope", []string{strings.Repeat("d", 32)}, 404},
		{"path traversal", "nope", []string{"../outside.png"}, 400},
		{"symlink upload", "nope", []string{linkID}, 404},
		{"empty prompt", " \n ", nil, 400},
		{"terminal escape", "nope\x1b[201~", nil, 400},
		{"oversized prompt", strings.Repeat("x", (16<<10)+1), nil, 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertStatus(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: tc.text, UploadIDs: tc.ids, SessionID: current}), tc.status)
		})
	}
	t.Run("unknown pane", func(t *testing.T) {
		assertStatus(t, post(t, agentsPath+"/w0:p0/prompt", goodPromptHeaders, promptRequest{Text: "must not arrive", SessionID: current}), 404)
	})

	const pending = "33333333-3333-7333-8333-333333333333"
	const basename = "2026-01-01T00-00-00-123Z_" + pending + ".jsonl"
	pendingPath := filepath.Join(sessions, basename)
	reportSession("resume", pendingPath)
	reportStatus("idle", pendingPath)
	var pendingInput string
	t.Run("pending session can receive its first prompt", func(t *testing.T) {
		empty := decode[conversationPage](t, get(t, msgPath))
		if empty.SessionID != pending || empty.Messages == nil || len(empty.Messages) != 0 || empty.NextBefore != "" || empty.Workspace != "Prompt fixture" || empty.Status != "idle" {
			t.Errorf("wrong pending session page: %+v", empty)
		}
		agents := decode[agentList](t, get(t, agentsPath)).Agents
		if len(agents) != 1 || agents[0].SessionID != pending || agents[0].Preview != "" {
			t.Errorf("wrong pending session summary: %+v", agents)
		}
		assertStatus(t, get(t, msgPath+"?before=not-a-message"), http.StatusBadRequest)
		assertStatus(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "first prompt", SessionID: pending}), http.StatusNoContent)
		pendingInput = "\x1b[200~first prompt\x1b[201~\r"
	})

	// The previously absent file appeared before prompt preflight. Its header wins.
	writeFixture(t, pendingPath, sessionHeader(current), 0o600)
	t.Run("header supersedes pending session ID", func(t *testing.T) {
		assertConflict(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "wrong header must not arrive", SessionID: pending}), "session_changed")
		if page := decode[messagePage](t, get(t, msgPath)); page.SessionID != current {
			t.Errorf("basename overrode the new header: %+v", page)
		}
	})
	writeFixture(t, pendingPath, "", 0o600)

	escapedParent := filepath.Join(sessions, "escaped")
	if err := os.Symlink(dir, escapedParent); err != nil {
		t.Fatal(err)
	}
	linkParent := filepath.Join(sessions, "links")
	if err := os.Mkdir(linkParent, 0o700); err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(linkParent, basename)
	if err := os.Symlink(filepath.Join(linkParent, "absent.jsonl"), dangling); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, path string }{
		{"outside parent", filepath.Join(dir, basename)},
		{"traversal", sessions + "/../" + basename},
		{"symlink to outside parent", filepath.Join(escapedParent, basename)},
		{"missing parent", filepath.Join(sessions, "missing", basename)},
		{"missing parent before dot-dot", sessions + "/missing/../" + basename},
		{"dangling leaf", dangling},
		{"not an omp basename", filepath.Join(sessions, pending+".jsonl")},
		{"invalid timestamp", filepath.Join(sessions, "2026-02-30T00-00-00-123Z_"+pending+".jsonl")},
		{"present file without a header", pendingPath},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reportSession("resume", tc.path)
			assertStatus(t, get(t, msgPath), http.StatusNotFound)
			assertConflict(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "unsafe path must not arrive", SessionID: pending}), "session_changed")
		})
	}
	reportSession("resume", currentPath)
	reportStatus("idle", currentPath)

	t.Run("only accepted prompts and uploads reach the pane", func(t *testing.T) {
		png := readUploadID(t, requestBody(t, client, http.MethodPost, "/uploads", mutationHeaders([]string{"image/png"}, []string{"upload-image"}), strings.NewReader(pngFixture)))
		jpeg := readUploadID(t, requestBody(t, client, http.MethodPost, agentsPath+"/uploads", mutationHeaders([]string{"image/jpeg"}, []string{"upload-image"}), strings.NewReader(jpegFixture)))
		assertStatus(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "first line\r\nsecond line", UploadIDs: []string{png, jpeg}, SessionID: current}), http.StatusNoContent)
		assertStatus(t, post(t, "/"+pane+"/prompt", goodPromptHeaders, promptRequest{UploadIDs: []string{jpeg}, SessionID: current}), http.StatusNoContent)

		pngLine := "Attached image: " + filepath.Join(uploads, png+".png")
		jpegLine := "Attached image: " + filepath.Join(uploads, jpeg+".jpg")
		want := pendingInput + "\x1b[200~first line\nsecond line\n" + pngLine + "\n" + jpegLine + "\x1b[201~\r" + "\x1b[200~" + jpegLine + "\x1b[201~\r"
		checkPaneInput(t, dir, want)
	})

	t.Run("herdr unavailable", func(t *testing.T) {
		stop()
		assertStatus(t, post(t, promptPath, goodPromptHeaders, promptRequest{Text: "herdr unavailable", SessionID: current}), http.StatusServiceUnavailable)
	})
}

func checkPaneInput(t *testing.T, dir, want string) {
	t.Helper()
	var received []byte
	path := filepath.Join(dir, "pane-input")
	await(t, func() bool {
		received, _ = os.ReadFile(path)
		return len(received) >= len(want)
	}, "complete prompts on the isolated PTY")
	if string(received) != want {
		t.Fatalf("pane input = %q, want exactly %q", received, want)
	}
}

func mutationHeaders(types, intents []string) http.Header {
	h := ownerHeaders()
	h["Content-Type"] = types
	h["X-Pocket-Intent"] = intents
	return h
}

func readUploadID(t *testing.T, res testResponse) string {
	t.Helper()
	assertStatus(t, res, http.StatusCreated)
	var result struct {
		ID string `json:"upload_id"`
	}
	if err := json.Unmarshal(res.body, &result); err != nil || result.ID == "" || filepath.Base(result.ID) != result.ID {
		t.Fatalf("invalid upload reply: %s (%v)", res.body, err)
	}
	return result.ID
}

func assertConflict(t *testing.T, res testResponse, code string) {
	t.Helper()
	assertStatus(t, res, http.StatusConflict)
	var result struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(res.body, &result); err != nil || result.Code != code {
		t.Fatalf("want conflict %q, got %s (%v)", code, res.body, err)
	}
}

func assertStatus(t *testing.T, res testResponse, status int) {
	t.Helper()
	if res.status != status {
		t.Fatalf("want HTTP %d, got %d: %s", status, res.status, res.body)
	}
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}
