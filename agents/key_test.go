package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base32"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const testKey = "fixture-agents-key"

func testDigestLine(key string) string {
	return fmt.Sprintf("%x\n", sha256.Sum256([]byte(key)))
}

func testKeyHash(t *testing.T) string {
	t.Helper()
	path := filepath.Join(shortTempDir(t), "key-hash")
	writeFixture(t, path, testDigestLine(testKey), 0o600)
	return path
}

func TestBearerAuthenticationOverUnix(t *testing.T) {
	dir := shortTempDir(t)
	upstream, _, _ := namedHerdr(t, dir, "omp", "#!/bin/sh\nexit 0\n")
	keyHash := testKeyHash(t)
	client := startAgents(t, config{
		owner: testOwner, keyHash: keyHash, socket: filepath.Join(dir, "agents.sock"),
		herdrSocket: upstream.path, sessions: dir, uploads: filepath.Join(dir, "uploads"),
	})
	check := func(t *testing.T, method, path string, status int, authorization ...string) {
		t.Helper()
		h := ownerHeaders()
		h["Authorization"] = authorization
		res := request(t, client, method, path, h)
		if res.status != status {
			t.Fatalf("%s %s: got %d, want %d", method, path, res.status, status)
		}
		if status == http.StatusUnauthorized && (string(res.body) != "{\"error\":\"Unauthorized\"}\n" || res.headers.Get("WWW-Authenticate") != "Bearer") {
			t.Fatal("authentication failure did not use the generic Bearer challenge")
		}
	}

	for _, prefix := range []string{"", agentsPath} {
		for _, route := range []struct{ method, path string }{
			{http.MethodGet, "/"}, {http.MethodGet, "/w1:p1/messages"},
			{http.MethodPost, "/w1:p1/prompt"}, {http.MethodPost, "/uploads"},
			{http.MethodGet, "/password-prompts"}, {http.MethodPost, "/panes/w1:p1/password"},
			{http.MethodOptions, "/uploads"}, {http.MethodGet, "/unknown"},
		} {
			check(t, route.method, prefix+route.path, http.StatusUnauthorized)
		}
	}
	check(t, http.MethodOptions, "*", http.StatusUnauthorized)

	valid := "Bearer " + testKey
	for _, bad := range []struct {
		name   string
		values []string
	}{
		{"wrong", []string{"Bearer wrong"}},
		{"duplicate", []string{valid, valid}},
		{"duplicate empty", []string{valid, ""}},
		{"merged", []string{valid + ", " + valid}},
		{"multiple tokens", []string{valid + " second"}},
		{"empty token", []string{"Bearer "}},
		{"wrong scheme", []string{"Basic " + testKey}},
	} {
		t.Run(bad.name, func(t *testing.T) {
			check(t, http.MethodGet, agentsPath, http.StatusUnauthorized, bad.values...)
		})
	}
	check(t, http.MethodGet, agentsPath, http.StatusOK, valid)
	check(t, http.MethodGet, "/", http.StatusOK, "bEaReR "+testKey)
	check(t, http.MethodOptions, "*", http.StatusMethodNotAllowed, valid)

	var printed bytes.Buffer
	if err := newKey(keyHash, &printed); err != nil {
		t.Fatalf("rotate key: %v", err)
	}
	rotated := "Bearer " + strings.TrimSuffix(printed.String(), "\n")
	check(t, http.MethodGet, agentsPath, http.StatusUnauthorized, valid)
	check(t, http.MethodGet, agentsPath, http.StatusOK, rotated)

	if err := os.Remove(keyHash); err != nil {
		t.Fatal(err)
	}
	check(t, http.MethodGet, agentsPath, http.StatusUnauthorized, rotated)
	writeFixture(t, keyHash, testDigestLine(testKey)+"\n", 0o600)
	check(t, http.MethodGet, agentsPath, http.StatusUnauthorized, valid)
	writeFixture(t, keyHash, testDigestLine(testKey), 0o600)
	if err := os.Chmod(keyHash, 0o640); err != nil {
		t.Fatal(err)
	}
	check(t, http.MethodGet, agentsPath, http.StatusUnauthorized, valid)
	if err := os.Chmod(keyHash, 0o600); err != nil {
		t.Fatal(err)
	}
	check(t, http.MethodGet, agentsPath, http.StatusOK, valid)
}

func TestUntrustedKeyHashPreventsListening(t *testing.T) {
	for _, name := range []string{"missing", "public file", "public directory", "symlink file", "symlink directory", "non-regular file", "invalid hex", "extra line"} {
		t.Run(name, func(t *testing.T) {
			dir := shortTempDir(t)
			path := filepath.Join(dir, "key-hash")
			switch name {
			case "public file":
				writeFixture(t, path, testDigestLine(testKey), 0o600)
				if err := os.Chmod(path, 0o640); err != nil {
					t.Fatal(err)
				}
			case "public directory":
				writeFixture(t, path, testDigestLine(testKey), 0o600)
				if err := os.Chmod(dir, 0o750); err != nil {
					t.Fatal(err)
				}
			case "symlink file":
				target := testKeyHash(t)
				if err := os.Symlink(target, path); err != nil {
					t.Fatal(err)
				}
			case "symlink directory":
				target := testKeyHash(t)
				alias := filepath.Join(dir, "alias")
				if err := os.Symlink(filepath.Dir(target), alias); err != nil {
					t.Fatal(err)
				}
				path = filepath.Join(alias, filepath.Base(target))
			case "non-regular file":
				if err := os.Mkdir(path, 0o700); err != nil {
					t.Fatal(err)
				}
			case "invalid hex":
				writeFixture(t, path, strings.Repeat("z", 64)+"\n", 0o600)
			case "extra line":
				writeFixture(t, path, testDigestLine(testKey)+"\n", 0o600)
			}

			socket := filepath.Join(dir, "agents.sock")
			// No upstream is needed: the key configuration must fail before startup proceeds.
			err := run(t.Context(), config{owner: testOwner, keyHash: path, socket: socket})
			if err == nil || !strings.HasPrefix(err.Error(), "read agents key hash: ") {
				t.Fatalf("expected startup rejection of the key configuration, got %v", err)
			}
			if _, err := os.Lstat(socket); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("agents socket was created with an untrusted key hash: %v", err)
			}
		})
	}
}

func TestNewKeyCommand(t *testing.T) {
	t.Setenv("POCKET_OWNER_LOGIN", "")
	home := shortTempDir(t)
	t.Setenv("HOME", home)
	t.Setenv("POCKET_AGENTS_KEY_HASH", "")
	var out bytes.Buffer
	if err := runCommand([]string{"new-key"}, &out); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".config/pocket-agents/key-hash")
	first := checkGeneratedKey(t, path, out.String())
	if mode := modeAt(t, filepath.Dir(path)).Perm(); mode != 0o700 {
		t.Fatalf("key hash directory mode = %o, want 700", mode)
	}

	// An explicit hash path needs neither HOME nor existing service state. A
	// restrictive umask must not affect the mode of a rotated hash file.
	t.Setenv("HOME", "")
	t.Setenv("POCKET_AGENTS_KEY_HASH", path)
	out.Reset()
	func() {
		previous := syscall.Umask(0o777)
		defer syscall.Umask(previous)
		if err := runCommand([]string{"new-key"}, &out); err != nil {
			t.Fatal(err)
		}
	}()
	if next := checkGeneratedKey(t, path, out.String()); next == first {
		t.Fatal("new-key did not rotate the credential")
	}

	// A failed destination rename must not print a credential or leave a
	// temporary file behind.
	blocked := filepath.Join(filepath.Dir(path), "blocked")
	if err := os.Mkdir(blocked, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("POCKET_AGENTS_KEY_HASH", blocked)
	out.Reset()
	if err := runCommand([]string{"new-key"}, &out); err == nil || out.Len() != 0 {
		t.Fatal("new-key must fail without printing when it cannot install the hash")
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(entries) != 2 {
		t.Fatalf("failed generation did not clean up its temporary file: %v", err)
	}
}

func checkGeneratedKey(t *testing.T, path, output string) string {
	t.Helper()
	key, ok := strings.CutSuffix(output, "\n")
	encoding := base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)
	random, err := encoding.DecodeString(key)
	if !ok || err != nil || len(random) != 32 || encoding.EncodeToString(random) != key {
		t.Fatal("new-key must print exactly one line of lowercase unpadded base32 encoding 32 bytes")
	}
	if mode := modeAt(t, path); !mode.IsRegular() || mode.Perm() != 0o600 {
		t.Fatalf("key hash mode = %v, want a regular file with mode 600", mode)
	}
	digest, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(digest) != testDigestLine(key) {
		t.Fatal("key hash file must contain only the hex digest of the printed credential")
	}
	return key
}
