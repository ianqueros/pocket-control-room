package main

import (
	"bufio"
	"bytes"
	"container/list"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

const cachedSessions = 64

// omp names a session before it writes its header (YYYY-MM-DDTHH-MM-SS-mmmZ_uuid.jsonl).
var ompSessionName = regexp.MustCompile(`^(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d)-\d{3}Z_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$`)

type message struct {
	ID        string `json:"id"`
	Role      string `json:"role"`
	Timestamp string `json:"timestamp"`
	Text      string `json:"text"`
}

type sessionHistory struct {
	path     string
	info     fs.FileInfo
	offset   int64 // End of the last complete line, not the last byte read.
	id       string
	leaf     string
	parents  map[string]string
	messages map[string]message
}

type historyStore struct {
	rootPath string
	root     *os.Root
	mu       sync.Mutex
	byPath   map[string]*list.Element
	recent   list.List
}

type openedSession struct {
	file      *os.File
	path      string
	info      fs.FileInfo
	pendingID string
}

func openHistory(path string) (*historyStore, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	real, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(real)
	if err != nil {
		return nil, err
	}
	return &historyStore{rootPath: real, root: root, byPath: make(map[string]*list.Element)}, nil
}

func (s *historyStore) summary(ref *sessionRef) (id, snippet string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.openSession(ref)
	if err != nil || session.file == nil {
		return session.pendingID, ""
	}
	h, err := s.load(session)
	if err != nil || h.id == "" {
		return "", ""
	}
	for msg := range h.activeMessages {
		if msg.Role == "assistant" {
			return h.id, preview(msg.Text)
		}
	}
	return h.id, ""
}

func (s *historyStore) openSession(ref *sessionRef) (openedSession, error) {
	if ref == nil || ref.Agent != "omp" || ref.Kind != "path" || !filepath.IsAbs(ref.Value) || filepath.Ext(ref.Value) != ".jsonl" {
		return openedSession{}, fs.ErrNotExist
	}
	real, err := filepath.EvalSymlinks(ref.Value)
	return s.openSessionPath(ref.Value, real, err)
}

func (s *historyStore) openSessionPath(path, real string, err error) (openedSession, error) {
	if errors.Is(err, fs.ErrNotExist) {
		id, pendingErr := s.pendingSessionID(path)
		if pendingErr != nil || id != "" {
			return openedSession{pendingID: id}, pendingErr
		}
		// The leaf appeared. Only the normal confined open can establish its identity now.
		real, err = filepath.EvalSymlinks(path)
	}
	if err != nil {
		return openedSession{}, err
	}
	rel, err := s.relative(real)
	if err != nil || filepath.Ext(rel) != ".jsonl" {
		return openedSession{}, fs.ErrNotExist
	}
	// Root also confines the actual open if a directory changes after EvalSymlinks.
	file, err := s.root.OpenFile(rel, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return openedSession{}, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return openedSession{}, err
	}
	if !info.Mode().IsRegular() {
		file.Close()
		return openedSession{}, fs.ErrNotExist
	}
	return openedSession{file: file, path: rel, info: info}, nil
}

func (s *historyStore) relative(real string) (string, error) {
	rel, err := filepath.Rel(s.rootPath, real)
	if err != nil || !filepath.IsLocal(rel) {
		return "", fs.ErrNotExist
	}
	return rel, nil
}

// An empty ID without an error means the leaf exists and must use its header.
func (s *historyStore) pendingSessionID(path string) (string, error) {
	// Split instead of Dir: cleaning away ".." could hide a nonexistent parent or symlink.
	parent, base := filepath.Split(path)
	match := ompSessionName.FindStringSubmatch(base)
	if match == nil {
		return "", fs.ErrNotExist
	}
	if _, err := time.Parse("2006-01-02T15-04-05", match[1]); err != nil {
		return "", fs.ErrNotExist
	}
	real, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", err
	}
	rel, err := s.relative(real)
	if err != nil {
		return "", err
	}
	dir, err := s.root.OpenRoot(rel)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	// Lstat does not mistake a dangling symlink for an absent leaf. The parent
	// must already be open so ENOENT can only come from the basename lookup.
	if _, err := dir.Lstat(base); !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	return match[2], nil
}

// Verify the header from a fresh confined open without scanning the conversation.
func (s *historyStore) sessionID(ref *sessionRef) (string, error) {
	session, err := s.openSession(ref)
	if err != nil || session.file == nil {
		return session.pendingID, err
	}
	defer session.file.Close()
	scan := sessionLines(io.LimitReader(session.file, 64<<10))
	for scan.Scan() {
		var entry sessionEntry
		if json.Unmarshal(scan.Bytes(), &entry) == nil && entry.Type == "session" && entry.ID != "" {
			return entry.ID, nil
		}
	}
	if err := scan.Err(); err != nil {
		return "", err
	}
	return "", fs.ErrNotExist
}

// The caller holds s.mu while loading and traversing the mutable entry index.
func (s *historyStore) load(session openedSession) (*sessionHistory, error) {
	file, rel, info := session.file, session.path, session.info
	defer file.Close()

	var h *sessionHistory
	entry := s.byPath[rel]
	if entry != nil {
		old := entry.Value.(*sessionHistory)
		if os.SameFile(old.info, info) && info.Size() >= old.info.Size() {
			switch {
			case info.Size() > old.info.Size():
				h = old
			case info.ModTime().Equal(old.info.ModTime()):
				s.recent.MoveToFront(entry)
				return old, nil
			}
		}
	}
	if h == nil {
		h = &sessionHistory{path: rel, parents: make(map[string]string)}
	}
	h.info = info
	if err := h.scan(file); err != nil {
		// The scan may have updated the index before failing; never reuse it.
		if entry != nil {
			delete(s.byPath, rel)
			s.recent.Remove(entry)
		}
		return nil, err
	}
	if entry == nil {
		if s.recent.Len() == cachedSessions {
			last := s.recent.Back()
			delete(s.byPath, last.Value.(*sessionHistory).path)
			s.recent.Remove(last)
		}
		s.byPath[rel] = s.recent.PushFront(h)
	} else {
		entry.Value = h
		s.recent.MoveToFront(entry)
	}
	return h, nil
}

type sessionEntry struct {
	Type     string `json:"type"`
	ID       string `json:"id"`
	ParentID string `json:"parentId"`
}

func sessionLines(r io.Reader) *bufio.Scanner {
	scan := bufio.NewScanner(r)
	// Image and tool records can be much larger than Scanner's default line limit.
	scan.Buffer(make([]byte, 4<<10), 32<<20)
	scan.Split(func(data []byte, _ bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			return i + 1, data[:i+1], nil
		}
		return 0, nil, nil // Retry a partial line from its start after the next append.
	})
	return scan
}

func (h *sessionHistory) scan(file *os.File) error {
	if h.offset == h.info.Size() {
		return nil
	}
	scan := sessionLines(io.NewSectionReader(file, h.offset, h.info.Size()-h.offset))
	for scan.Scan() {
		line := scan.Bytes()
		h.offset += int64(len(line))
		var entry sessionEntry
		if json.Unmarshal(line, &entry) != nil || entry.ID == "" {
			continue
		}
		h.leaf = entry.ID
		h.parents[entry.ID] = entry.ParentID
		if entry.Type == "session" && h.id == "" {
			h.id = entry.ID
		}
		// Payload shape must not determine whether an entry can link the branch.
		if msg, ok := entry.message(line); ok {
			if h.messages == nil {
				h.messages = make(map[string]message)
			}
			h.messages[entry.ID] = msg
		}
	}
	return scan.Err()
}

type messagePart struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func (entry sessionEntry) message(line []byte) (message, bool) {
	if entry.Type != "message" && entry.Type != "custom_message" {
		return message{}, false
	}
	var payload struct {
		Timestamp  string `json:"timestamp"`
		CustomType string `json:"customType"`
		Details    struct {
			Prompt string `json:"prompt"`
		} `json:"details"`
		Message struct {
			Role    string        `json:"role"`
			Content []messagePart `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &payload) != nil {
		return message{}, false
	}
	if entry.Type == "custom_message" {
		// omp stores the expanded skill as content and what the user typed in details.prompt.
		if payload.CustomType == "skill-prompt" && payload.Details.Prompt != "" {
			return message{entry.ID, "user", payload.Timestamp, payload.Details.Prompt}, true
		}
		return message{}, false
	}
	role := payload.Message.Role
	if role != "user" && role != "assistant" {
		return message{}, false
	}
	text := joinMessageText(payload.Message.Content)
	return message{entry.ID, role, payload.Timestamp, text}, text != ""
}

func joinMessageText(parts []messagePart) string {
	var text string
	var joined strings.Builder
	for _, part := range parts {
		if part.Type != "text" || part.Text == "" {
			continue
		}
		if text == "" {
			text = part.Text
			continue
		}
		if joined.Len() == 0 {
			joined.WriteString(text)
		}
		joined.WriteByte('\n')
		joined.WriteString(part.Text)
	}
	if joined.Len() != 0 {
		return joined.String()
	}
	return text
}

var errCursor = errors.New("unknown message cursor")

type messagePage struct {
	SessionID  string    `json:"session_id"`
	Messages   []message `json:"messages"`
	NextBefore string    `json:"next_before,omitempty"`
}

// Walk newest to oldest. The entry count bounds the walk if a file has a parent cycle.
func (h *sessionHistory) activeMessages(yield func(message) bool) {
	for id, left := h.leaf, len(h.parents); id != "" && left > 0; id, left = h.parents[id], left-1 {
		if msg, ok := h.messages[id]; ok && !yield(msg) {
			return
		}
	}
}

func (s *historyStore) page(ref *sessionRef, before string, limit int) (messagePage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.openSession(ref)
	if err != nil {
		return messagePage{}, err
	}
	if session.file == nil {
		if before != "" {
			return messagePage{}, errCursor
		}
		return messagePage{SessionID: session.pendingID, Messages: []message{}}, nil
	}
	h, err := s.load(session)
	if err != nil {
		return messagePage{}, err
	}
	if h.id == "" {
		return messagePage{}, fs.ErrNotExist
	}
	page := messagePage{SessionID: h.id}
	for msg := range h.activeMessages {
		if before != "" {
			if msg.ID == before {
				before = ""
			}
			continue
		}
		if len(page.Messages) == limit {
			page.NextBefore = page.Messages[limit-1].ID
			break
		}
		if page.Messages == nil {
			page.Messages = make([]message, 0, min(limit, len(h.messages)))
		}
		page.Messages = append(page.Messages, msg)
	}
	if before != "" {
		return messagePage{}, errCursor
	}
	if page.Messages == nil {
		page.Messages = []message{}
	}
	slices.Reverse(page.Messages)
	return page, nil
}

func preview(text string) string {
	const limit = 160
	var b strings.Builder
	n := 0
	for word := range strings.FieldsSeq(text) {
		if n > 0 {
			if n == limit {
				return b.String() + "…"
			}
			b.WriteByte(' ')
			n++
		}
		for i := range word {
			if n == limit {
				b.WriteString(word[:i])
				return b.String() + "…"
			}
			n++
		}
		b.WriteString(word)
	}
	return b.String()
}
