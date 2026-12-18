package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"strings"
	"unicode"
)

const (
	maxPromptBytes = 16 << 10
	maxPromptBody  = 128 << 10 // Allow JSON escapes plus attachment IDs.
	maxPromptFiles = 8
)

const (
	draftAppend    = "append"
	draftOverwrite = "overwrite"
)

type promptRequest struct {
	Text        string   `json:"text"`
	UploadIDs   []string `json:"upload_ids"`
	SessionID   string   `json:"session_id"`
	DraftAction string   `json:"draft_action,omitempty"`
	DraftSHA256 string   `json:"draft_sha256,omitempty"`
}

func (a *app) prompt(w http.ResponseWriter, r *http.Request, pane string) {
	input, ok := readPrompt(w, r)
	if !ok {
		return
	}
	text, ok := promptText(w, input)
	if !ok {
		return
	}
	if len(input.UploadIDs) > 0 {
		text, ok = a.attachPromptImages(w, text, input.UploadIDs)
		if !ok {
			return
		}
	}

	// Validate against the current occupant, not the list the client last saw.
	snapshot, err := a.herdr.snapshot(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Herdr unavailable")
		return
	}
	for _, agent := range snapshot.Agents {
		if agent.PaneID != pane || agent.Agent != "omp" {
			continue
		}
		current, err := a.history.sessionID(agent.Session)
		switch {
		case errors.Is(err, fs.ErrNotExist) || (err == nil && current != input.SessionID):
			writeConflict(w, "session_changed", "Agent session changed or is unavailable")
		case err != nil:
			writeError(w, http.StatusServiceUnavailable, "Agent session unavailable")
		default:
			a.deliverPrompt(w, r, agent, current, input, text)
		}
		return
	}
	writeError(w, http.StatusNotFound, "OMP agent not found")
}

func readPrompt(w http.ResponseWriter, r *http.Request) (promptRequest, bool) {
	if r.ContentLength > maxPromptBody {
		writeError(w, http.StatusRequestEntityTooLarge, "Prompt body exceeds 128 KiB")
		return promptRequest{}, false
	}
	body := http.MaxBytesReader(w, r.Body, maxPromptBody)
	defer body.Close()
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	var input promptRequest
	err := dec.Decode(&input)
	if err == nil {
		var extra json.RawMessage
		if err = dec.Decode(&extra); err == io.EOF {
			err = nil
		} else if err == nil {
			err = errors.New("extra JSON value")
		}
	}
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "Prompt body exceeds 128 KiB")
		} else {
			writeError(w, http.StatusBadRequest, "Invalid prompt JSON")
		}
		return promptRequest{}, false
	}
	return input, true
}

func promptText(w http.ResponseWriter, input promptRequest) (string, bool) {
	if input.SessionID == "" || len(input.UploadIDs) > maxPromptFiles {
		writeError(w, http.StatusBadRequest, "Expected a session ID and at most 8 images")
		return "", false
	}
	switch {
	case input.DraftAction == "" && input.DraftSHA256 == "":
	case input.DraftAction == draftAppend && input.DraftSHA256 == "":
	case input.DraftAction == draftOverwrite && sha256Pattern.MatchString(input.DraftSHA256):
	default:
		writeError(w, http.StatusBadRequest, "Expected no draft action, append, or overwrite with the draft's SHA-256")
		return "", false
	}
	if len(input.Text) > maxPromptBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "Prompt text exceeds 16 KiB")
		return "", false
	}
	text := strings.ReplaceAll(input.Text, "\r\n", "\n")
	if hasPromptControl(text) {
		writeError(w, http.StatusBadRequest, "Prompt contains control characters")
		return "", false
	}
	if strings.TrimSpace(text) == "" {
		if len(input.UploadIDs) == 0 {
			writeError(w, http.StatusBadRequest, "Expected prompt text or an image")
			return "", false
		}
		return "", true
	}
	return text, true
}

func (a *app) attachPromptImages(w http.ResponseWriter, text string, ids []string) (string, bool) {
	var prompt strings.Builder
	prompt.WriteString(text)
	for i, id := range ids {
		path, err := a.uploads.resolve(id)
		switch {
		case errors.Is(err, errInvalidUploadID):
			writeError(w, http.StatusBadRequest, "Invalid upload ID")
			return "", false
		case errors.Is(err, fs.ErrNotExist):
			writeError(w, http.StatusNotFound, "Upload not found")
			return "", false
		case err != nil:
			writeError(w, http.StatusServiceUnavailable, "Uploads unavailable")
			return "", false
		}
		if i > 0 || (text != "" && !strings.HasSuffix(text, "\n")) {
			prompt.WriteByte('\n')
		}
		prompt.WriteString("Attached image: ")
		prompt.WriteString(path)
	}
	return prompt.String(), true
}

// deliverPrompt submits text after dealing with an unsent composer draft. herdr pastes at the
// cursor, so a draft the user never saw would otherwise be sent along with the message.
func (a *app) deliverPrompt(w http.ResponseWriter, r *http.Request, agent herdrAgent, session string, input promptRequest, text string) {
	draft, present, err := a.editors.draft(r.Context(), session)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Composer draft check unavailable")
		return
	}
	if present && draft != "" {
		switch input.DraftAction {
		case "":
			writeDraftConflict(w, "draft_present", "The composer holds an unsent draft", draft)
			return
		case draftOverwrite:
			// Clearing is irreversible, so refuse first when the submission is already known to fail.
			if agent.Status == "blocked" {
				writeConflict(w, "agent_blocked", "Agent is blocked and requires interactive input")
				return
			}
			cleared, err := a.editors.clear(r.Context(), session, input.DraftSHA256)
			if err != nil {
				writeError(w, http.StatusServiceUnavailable, "Composer draft check unavailable")
				return
			}
			if !cleared {
				changed, _, err := a.editors.draft(r.Context(), session)
				if err != nil {
					writeError(w, http.StatusServiceUnavailable, "Composer draft check unavailable")
					return
				}
				// A draft emptied meanwhile leaves nothing to overwrite.
				if changed != "" {
					writeDraftConflict(w, "draft_changed", "The composer draft changed", changed)
					return
				}
			}
		}
	}
	// Herdr 22 has no conditional prompt RPC; keep the session and draft checks adjacent to submission.
	err = a.herdr.prompt(r.Context(), agent.PaneID, text)
	if errors.Is(err, errAgentBlocked) {
		writeConflict(w, "agent_blocked", "Agent is blocked and requires interactive input")
	} else if err != nil {
		writeError(w, http.StatusBadGateway, "Herdr did not confirm prompt submission")
	} else {
		w.WriteHeader(http.StatusNoContent)
	}
}

func writeDraftConflict(w http.ResponseWriter, code, message, draft string) {
	sum := sha256.Sum256([]byte(draft))
	writeJSON(w, http.StatusConflict, struct {
		Error       string `json:"error"`
		Code        string `json:"code"`
		Draft       string `json:"draft"`
		DraftSHA256 string `json:"draft_sha256"`
	}{message, code, draft, hex.EncodeToString(sum[:])})
}

func hasPromptControl(text string) bool {
	for _, r := range text {
		if r != '\n' && r != '\t' && unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func writeConflict(w http.ResponseWriter, code, message string) {
	writeJSON(w, http.StatusConflict, struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}{message, code})
}
