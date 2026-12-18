package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPasswordPromptsOverUnix(t *testing.T) {
	dir := shortTempDir(t)
	const fakePassword = `fixture-"quoted"-\-é `
	const classicPrompt = "[sudo] password for test:"
	const prompt = "[sudo: authenticate] Password:"
	const script = `#!/bin/sh
stty -echo || exit 1
printf '%s\n%s \n\n' 'private fixture tail' '` + classicPrompt + `'
(
    n=0
    until [ -f "$HOME/redraw" ]; do
        n=$((n+1))
        [ "$n" -lt 250 ] || exit 1
        sleep 0.02
    done
    printf '\033[2J\033[H%s\n%s ' 'changed fixture tail' '` + prompt + `'
) &
IFS= read -r received || exit 1
if [ "$received" = '` + fakePassword + `' ]; then
    printf 'ok' > "$HOME/password-result"
else
    printf 'unexpected input' > "$HOME/password-result"
fi
unset received
printf '\nfixture shell log: %s ' '` + prompt + `'
IFS= read -r received || exit 1
if [ "$received" = 'fixture-probe' ]; then
    printf 'no password input' > "$HOME/probe-result"
else
    printf 'unexpected input' > "$HOME/probe-result"
fi
`
	herdr, command, _ := namedHerdr(t, dir, "sudo-rs", script)
	var created struct {
		Result struct {
			Pane struct {
				ID  string `json:"pane_id"`
				Tab string `json:"tab_id"`
			} `json:"root_pane"`
		} `json:"result"`
	}
	if err := json.Unmarshal(command("workspace", "create", "--cwd", dir, "--label", "Password workspace"), &created); err != nil {
		t.Fatal(err)
	}
	pane := created.Result.Pane.ID
	if pane == "" {
		t.Fatal("isolated herdr did not create a pane")
	}
	command("tab", "rename", created.Result.Pane.Tab, "Password tab")
	command("pane", "rename", pane, "Password pane")
	var fixturePID uint32
	await(t, func() bool {
		info, err := herdr.processInfo(t.Context(), pane)
		if err != nil || info.ForegroundGroup == 0 {
			return false
		}
		for _, p := range info.Processes {
			if p.Name == "sudo-rs" {
				fixturePID = p.PID
				return fixturePID != 0
			}
		}
		return false
	}, "isolated sudo-rs fixture in the foreground")
	fixtureProc := procPath(fixturePID)
	var trustFixture atomic.Bool
	client := startAgents(t, config{
		owner: testOwner, keyHash: testKeyHash(t), socket: filepath.Join(dir, "pocket", "agents.sock"),
		herdrSocket: herdr.path, sessions: dir, uploads: filepath.Join(dir, "uploads"),
		rootOwner: func(proc *os.Root) bool {
			if proc.Name() == fixtureProc && trustFixture.Load() {
				return true
			}
			// When run as root, the synthetic shell is privileged unless we deny it explicitly.
			return os.Geteuid() != 0 && rootOwnedProcess(proc)
		},
	})
	waitForScreen := func(t *testing.T, marker string) {
		t.Helper()
		await(t, func() bool {
			visible, err := herdr.visibleTail(t.Context(), pane)
			return err == nil && strings.Contains(visible, marker)
		}, marker)
	}
	waitForScreen(t, classicPrompt)
	type discovery struct {
		Prompts []passwordPrompt `json:"prompts"`
	}
	getPrompts := func(t *testing.T, path string) []passwordPrompt {
		t.Helper()
		res := request(t, client, http.MethodGet, path, ownerHeaders())
		if bytes.Contains(res.body, []byte("fixture tail")) || bytes.Contains(res.body, []byte(fakePassword)) {
			t.Fatal("password discovery leaked visible terminal text")
		}
		return decode[discovery](t, res).Prompts
	}
	t.Run("an untrusted pane cannot impersonate sudo", func(t *testing.T) {
		if agents := decode[agentList](t, request(t, client, http.MethodGet, agentsPath, ownerHeaders())).Agents; len(agents) != 0 {
			t.Errorf("fixture must be a plain pane, got %d agents", len(agents))
		}
		if found := getPrompts(t, agentsPath+"/password-prompts"); found == nil || len(found) != 0 {
			t.Errorf("unprivileged sudo-named phishing pane qualified: %+v", found)
		}
	})

	trustFixture.Store(true)
	found := getPrompts(t, agentsPath+"/password-prompts")
	oldFingerprint := ""
	if len(found) == 1 {
		oldFingerprint = found[0].Fingerprint
	}
	t.Run("discover a trusted prompt with pane labels", func(t *testing.T) {
		if len(found) != 1 || found[0].PaneID != pane || found[0].Workspace != "Password workspace" || found[0].Tab != "Password tab" || found[0].Name != "Password pane" || found[0].Prompt != classicPrompt || oldFingerprint == "" {
			t.Errorf("wrong password discovery: %+v", found)
		}
	})

	writeFixture(t, filepath.Join(dir, "redraw"), "", 0o600)
	waitForScreen(t, "changed fixture tail")
	found = getPrompts(t, "/password-prompts")
	fingerprint := ""
	if len(found) == 1 {
		fingerprint = found[0].Fingerprint
	}
	t.Run("redraw changes the fingerprint", func(t *testing.T) {
		if len(found) != 1 || found[0].Prompt != prompt || fingerprint == "" || fingerprint == oldFingerprint {
			t.Errorf("changing the visible tail did not invalidate the prompt fingerprint: %+v", found)
		}
	})
	stripped := "/panes/" + pane + "/password"
	endpoint := agentsPath + stripped
	goodHeaders := mutationHeaders([]string{"application/json"}, []string{"send-password"})
	post := func(t *testing.T, path string, headers http.Header, secret, token string) testResponse {
		t.Helper()
		body, err := json.Marshal(map[string]string{"secret": secret, "fingerprint": token})
		if err != nil {
			t.Fatal(err)
		}
		res := requestBody(t, client, http.MethodPost, path, headers, bytes.NewReader(body))
		if secret != "" && bytes.Contains(res.body, []byte(secret)) {
			t.Fatal("password echoed in response")
		}
		return res
	}
	t.Run("a matching fingerprint still requires a trusted process", func(t *testing.T) {
		if fingerprint == "" {
			t.Fatal("no current fingerprint")
		}
		trustFixture.Store(false)
		t.Cleanup(func() { trustFixture.Store(true) })
		assertConflict(t, post(t, endpoint, goodHeaders, "unprivileged process must not receive this", fingerprint), "password_prompt_changed")
	})
	t.Run("stale fingerprint", func(t *testing.T) {
		if oldFingerprint == "" {
			t.Fatal("no original fingerprint")
		}
		assertConflict(t, post(t, endpoint, goodHeaders, "stale must not arrive", oldFingerprint), "password_prompt_changed")
	})
	t.Run("missing intent", func(t *testing.T) {
		assertStatus(t, post(t, endpoint, mutationHeaders([]string{"application/json"}, nil), "no intent must not arrive", fingerprint), http.StatusForbidden)
	})
	t.Run("wrong media type", func(t *testing.T) {
		assertStatus(t, post(t, endpoint, mutationHeaders([]string{"text/plain"}, []string{"send-password"}), "wrong type must not arrive", fingerprint), http.StatusUnsupportedMediaType)
	})
	for _, tc := range []struct{ name, input string }{
		{"newline", "bad\npassword"}, {"carriage return", "bad\rpassword"}, {"escape", "bad\x1bpassword"},
		{"tab", "bad\tpassword"}, {"unicode separator", "bad\u2028password"}, {"too long", strings.Repeat("x", 257)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertStatus(t, post(t, endpoint, goodHeaders, tc.input, fingerprint), http.StatusBadRequest)
		})
	}
	t.Run("deliver exactly once then reject the closed prompt", func(t *testing.T) {
		assertStatus(t, post(t, stripped, goodHeaders, fakePassword, fingerprint), http.StatusNoContent)
		waitForScreen(t, "fixture shell log:")
		if result, err := os.ReadFile(filepath.Join(dir, "password-result")); err != nil || string(result) != "ok" {
			t.Errorf("fixture did not receive exactly the expected password: %q, %v", result, err)
		}
		if prompts := getPrompts(t, agentsPath+"/password-prompts"); prompts == nil || len(prompts) != 0 {
			t.Errorf("a line containing but not matching the sudo prompt qualified: %+v", prompts)
		}
		t.Run("no further password input", func(t *testing.T) {
			assertConflict(t, post(t, endpoint, goodHeaders, "closed prompt must not arrive", fingerprint), "password_prompt_changed")

			// Probe only the isolated fixture: the first line after the prompt must be this harmless marker.
			if _, err := herdr.call(t.Context(), "pane.send_input", map[string]any{
				"pane_id": pane, "text": "fixture-probe", "keys": []string{"enter"},
			}, "ok"); err != nil {
				t.Fatal(err)
			}
			var probe []byte
			await(t, func() bool {
				probe, _ = os.ReadFile(filepath.Join(dir, "probe-result"))
				return len(probe) != 0
			}, "isolated pane probe result")
			if string(probe) != "no password input" {
				t.Errorf("rejected password reached the fixture pane: outcome %q", probe)
			}
		})
	})
}

func TestRootOwnedProcessRejectsOwnProcess(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("the test process is privileged")
	}
	proc, err := os.OpenRoot(procPath(uint32(os.Getpid())))
	if err != nil {
		t.Fatal(err)
	}
	defer proc.Close()
	if rootOwnedProcess(proc) {
		t.Fatal("unprivileged test process passed the root ownership check")
	}
}

func TestPasswordFingerprintRejectsReplacementProcess(t *testing.T) {
	a := app{}
	pane := herdrPane{ID: "w1:p1", TerminalID: "terminal"}
	prompt := observedPasswordPrompt{visible: "[sudo] password for test:", sudo: sudoProcess{pid: 100, started: 200}}
	original := a.passwordFingerprint(pane, prompt)
	for _, replacement := range []sudoProcess{{pid: 101, started: 200}, {pid: 100, started: 201}} {
		prompt.sudo = replacement
		if a.passwordFingerprint(pane, prompt) == original {
			t.Errorf("replacement sudo process %+v retained the original fingerprint", replacement)
		}
	}
}
