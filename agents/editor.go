package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"syscall"
	"time"
)

// The omp extension agents/omp-extension/pocket-agents-draft.ts serves one private Unix socket per
// interactive session under the editors directory, named by the session ID. It only reads or
// clears the composer draft; this client sends one JSON request per connection.

const (
	editorTimeout  = 1500 * time.Millisecond
	maxEditorReply = 1 << 20
)

var (
	sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	sha256Pattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type editorClient struct {
	dir string
}

type editorReply struct {
	SessionID string  `json:"session_id"`
	Text      *string `json:"text"`
	Cleared   bool    `json:"cleared"`
	Changed   bool    `json:"changed"`
	Error     string  `json:"error"`
}

// socket returns the confined socket path, or false when no extension socket can exist for the
// session. A path, owner, or mode that is not what the extension creates is an error.
func (e editorClient) socket(id string) (string, bool, error) {
	if !sessionIDPattern.MatchString(id) {
		return "", false, nil
	}
	info, err := os.Lstat(e.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if !info.IsDir() || info.Mode().Perm() != 0o700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return "", false, errors.New("editors directory must be owned by this user with mode 0700")
	}
	path := filepath.Join(e.dir, id+".sock")
	info, err = os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if info.Mode()&os.ModeSocket == 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return "", false, errors.New("editor socket must be a socket owned by this user")
	}
	return path, true, nil
}

// dial reports false for a socket nobody listens on (a leftover from a crashed omp).
func (e editorClient) dial(ctx context.Context, id string) (net.Conn, bool, error) {
	path, ok, err := e.socket(id)
	if !ok || err != nil {
		return nil, false, err
	}
	ctx, cancel := context.WithTimeout(ctx, editorTimeout)
	defer cancel()
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", path)
	if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		conn.Close()
		return nil, false, err
	}
	return conn, true, nil
}

// available reports whether a live extension socket exists for the session.
func (e editorClient) available(ctx context.Context, id string) bool {
	conn, ok, err := e.dial(ctx, id)
	if ok && err == nil {
		conn.Close()
	}
	return ok && err == nil
}

func (e editorClient) call(ctx context.Context, id string, request any) (editorReply, bool, error) {
	conn, ok, err := e.dial(ctx, id)
	if !ok || err != nil {
		return editorReply{}, false, err
	}
	defer conn.Close()
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return editorReply{}, true, err
	}
	var reply editorReply
	if err := json.NewDecoder(io.LimitReader(conn, maxEditorReply)).Decode(&reply); err != nil {
		return editorReply{}, true, err
	}
	if reply.Error != "" {
		return editorReply{}, true, fmt.Errorf("editor extension: %s", reply.Error)
	}
	return reply, true, nil
}

// draft returns the unsent composer text. present is false when the session has no extension.
func (e editorClient) draft(ctx context.Context, id string) (text string, present bool, err error) {
	reply, present, err := e.call(ctx, id, struct {
		Op string `json:"op"`
	}{"get"})
	if err != nil || !present {
		return "", false, err
	}
	if reply.Text == nil || reply.SessionID != id {
		return "", true, errors.New("unexpected editor reply")
	}
	return *reply.Text, true, nil
}

// clear empties the composer only if its text still hashes to sum.
func (e editorClient) clear(ctx context.Context, id, sum string) (cleared bool, err error) {
	reply, present, err := e.call(ctx, id, struct {
		Op     string `json:"op"`
		SHA256 string `json:"sha256"`
	}{"clear", sum})
	switch {
	case err != nil:
		return false, err
	case !present:
		return false, errors.New("editor socket disappeared")
	case reply.Cleared != !reply.Changed:
		return false, errors.New("unexpected editor reply")
	}
	return reply.Cleared, nil
}
