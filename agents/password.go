package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxPasswordBytes = 256
	maxPasswordBody  = 4 << 10
)

// Only the default sudo and sudo-rs prompts. Generic "Password:" also appears in unrelated applications.
var sudoPrompt = regexp.MustCompile(`^\[sudo\] password for [A-Za-z0-9_.@-]+:$`)

func passwordPromptLine(visible string) string {
	visible = strings.TrimRightFunc(visible, unicode.IsSpace)
	line := visible[strings.LastIndexByte(visible, '\n')+1:]
	if line == "[sudo: authenticate] Password:" || sudoPrompt.MatchString(line) {
		return line
	}
	return ""
}

type passwordPrompt struct {
	PaneID      string `json:"pane_id"`
	WorkspaceID string `json:"workspace_id"`
	Workspace   string `json:"workspace"`
	TabID       string `json:"tab_id"`
	Tab         string `json:"tab"`
	Name        string `json:"name"`
	Prompt      string `json:"prompt"`
	Fingerprint string `json:"fingerprint"`
}

type observedPasswordPrompt struct {
	line, visible string
	sudo          sudoProcess
}

func (a *app) detectPasswordPrompt(ctx context.Context, paneID string) (observedPasswordPrompt, error) {
	visible, err := a.herdr.visibleTail(ctx, paneID)
	if err != nil {
		return observedPasswordPrompt{}, err
	}
	line := passwordPromptLine(visible)
	if line == "" {
		return observedPasswordPrompt{}, nil
	}
	sudo, err := a.foregroundSudo(ctx, paneID)
	if err != nil || sudo.pid == 0 {
		return observedPasswordPrompt{}, err
	}
	return observedPasswordPrompt{line: line, visible: visible, sudo: sudo}, nil
}

func (a *app) passwordFingerprint(pane herdrPane, prompt observedPasswordPrompt) [sha256.Size]byte {
	// Key the digest so it cannot be used to check guesses about hidden terminal text.
	mac := hmac.New(sha256.New, a.passwordKey[:])
	io.WriteString(mac, pane.ID)
	mac.Write([]byte{0})
	io.WriteString(mac, pane.TerminalID)
	mac.Write([]byte{0})
	var process [12]byte
	binary.LittleEndian.PutUint32(process[:4], prompt.sudo.pid)
	binary.LittleEndian.PutUint64(process[4:], prompt.sudo.started)
	mac.Write(process[:])
	io.WriteString(mac, prompt.visible)
	var digest [sha256.Size]byte
	mac.Sum(digest[:0])
	return digest
}

func (a *app) passwordPrompts(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	snapshot, err := a.herdr.snapshot(ctx)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
		return
	}
	labels := snapshot.labels()
	prompts := []passwordPrompt{}
	for _, pane := range snapshot.Panes {
		prompt, err := a.detectPasswordPrompt(ctx, pane.ID)
		if errors.Is(err, errPaneNotFound) {
			continue
		}
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
			return
		}
		if prompt.line != "" {
			fingerprint := a.passwordFingerprint(pane, prompt)
			prompts = append(prompts, passwordPrompt{
				PaneID: pane.ID, WorkspaceID: pane.WorkspaceID, Workspace: labels.workspaces[pane.WorkspaceID],
				TabID: pane.TabID, Tab: labels.tabs[pane.TabID], Name: pane.Label,
				Prompt: prompt.line, Fingerprint: hex.EncodeToString(fingerprint[:]),
			})
		}
	}
	writeJSON(w, http.StatusOK, struct {
		Prompts []passwordPrompt `json:"prompts"`
	}{prompts})
}

func (a *app) sendPassword(w http.ResponseWriter, r *http.Request, paneID string) {
	if r.ContentLength > maxPasswordBody {
		writeError(w, http.StatusRequestEntityTooLarge, "Password request exceeds 4 KiB")
		return
	}
	body := http.MaxBytesReader(w, r.Body, maxPasswordBody)
	defer body.Close()
	var buf [maxPasswordBody + 1]byte
	defer clear(buf[:])
	n, err := io.ReadFull(body, buf[:])
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "Password request exceeds 4 KiB")
		return
	}
	var input struct {
		Secret      json.RawMessage `json:"secret"`
		Fingerprint string          `json:"fingerprint"`
	}
	defer func() { clear(input.Secret[:cap(input.Secret)]) }()
	if err != io.ErrUnexpectedEOF || !utf8.Valid(buf[:n]) || json.Unmarshal(buf[:n], &input) != nil || !validPassword(input.Secret) {
		writeError(w, http.StatusBadRequest, "Expected a non-empty password of at most 256 bytes without control characters")
		return
	}
	var fingerprint [sha256.Size]byte
	if len(input.Fingerprint) != hex.EncodedLen(len(fingerprint)) {
		passwordChanged(w)
		return
	}
	if _, err := hex.Decode(fingerprint[:], []byte(input.Fingerprint)); err != nil {
		passwordChanged(w)
		return
	}
	a.deliverPassword(w, r.Context(), paneID, fingerprint, input.Secret)
}

func (a *app) deliverPassword(w http.ResponseWriter, ctx context.Context, paneID string, fingerprint [sha256.Size]byte, secret json.RawMessage) {
	snapshot, err := a.herdr.snapshot(ctx)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
		return
	}
	for _, pane := range snapshot.Panes {
		if pane.ID != paneID {
			continue
		}
		prompt, err := a.detectPasswordPrompt(ctx, pane.ID)
		if errors.Is(err, errPaneNotFound) {
			passwordChanged(w)
			return
		}
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
			return
		}
		if prompt.line == "" {
			passwordChanged(w)
			return
		}
		want := a.passwordFingerprint(pane, prompt)
		if !hmac.Equal(fingerprint[:], want[:]) {
			passwordChanged(w)
			return
		}
		// Herdr cannot condition input on the read result. Queue text and Enter together immediately.
		err = a.herdr.sendPassword(ctx, pane.ID, secret)
		if errors.Is(err, errPaneNotFound) {
			passwordChanged(w)
		} else if err != nil {
			writeError(w, http.StatusBadGateway, "Herdr did not confirm password input")
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
		return
	}
	passwordChanged(w)
}

func validPassword(raw json.RawMessage) bool {
	var secret string
	if json.Unmarshal(raw, &secret) != nil || len(secret) == 0 || len(secret) > maxPasswordBytes {
		return false
	}
	for _, r := range secret {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return false
		}
	}
	return true
}

func passwordChanged(w http.ResponseWriter) {
	writeConflict(w, "password_prompt_changed", "Password prompt changed or closed")
}
