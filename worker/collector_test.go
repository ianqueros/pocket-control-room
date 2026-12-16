package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func collectorTestKey(t *testing.T) (ssh.Signer, ed25519.PrivateKey) {
	t.Helper()
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	return signer, private
}

func serveCollectorFixture(listener net.Listener, config *ssh.ServerConfig, started chan<- struct{}, stdout string, waitForDisconnect bool) error {
	conn, err := listener.Accept()
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, channels, requests, err := ssh.NewServerConn(conn, config)
	if err != nil {
		return err
	}
	go ssh.DiscardRequests(requests)
	incoming, ok := <-channels
	if !ok || incoming.ChannelType() != "session" || len(incoming.ExtraData()) != 0 {
		return fmt.Errorf("expected a single SSH session channel")
	}
	session, requests, err := incoming.Accept()
	if err != nil {
		return err
	}
	req, ok := <-requests
	if !ok || req.Type != "shell" || len(req.Payload) != 0 || !req.WantReply {
		return fmt.Errorf("expected a shell request with no client command or PTY")
	}
	if err := req.Reply(true, nil); err != nil {
		return err
	}
	if _, err := io.WriteString(session.Stderr(), "private stderr fixture"); err != nil {
		return err
	}
	if _, err := io.WriteString(session, stdout); err != nil {
		return err
	}
	close(started)
	if !waitForDisconnect {
		if _, err := session.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{})); err != nil {
			return err
		}
		if err := session.Close(); err != nil {
			return err
		}
	}
	if _, ok := <-channels; ok {
		return fmt.Errorf("collector opened more than one SSH channel")
	}
	return nil
}

func TestCollectorProbe(t *testing.T) {
	t.Parallel()
	hostKey, _ := collectorTestKey(t)
	wrongHostKey, _ := collectorTestKey(t)
	clientKey, private := collectorTestKey(t)
	alternatePrivate, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	alternateHostKey, err := ssh.NewSignerFromKey(alternatePrivate)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM, err := ssh.MarshalPrivateKey(private, "test collector key")
	if err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(t.TempDir(), "collector-key")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(keyPEM), 0600); err != nil {
		t.Fatal(err)
	}
	probe := newProber(nil)
	probe.collectorKeyFile = keyFile
	const object = `{"disk":{"used":17},"count":9007199254740993}`
	atLimit := object + strings.Repeat(" ", (128<<10)-len(object))
	for _, tc := range []struct {
		name       string
		stdout     string
		holdOpen   bool
		mismatch   bool
		noAuth     bool
		cancel     bool
		timeout    int
		wantStatus string
		wantReason string
	}{
		{name: "object at output limit", stdout: atLimit, wantStatus: "ok"},
		{name: "host key mismatch", mismatch: true, wantStatus: "fail", wantReason: "host key mismatch"},
		{name: "server accepted no authentication", noAuth: true, wantStatus: "fail", wantReason: "did not require public key authentication"},
		{name: "timeout after shell request", holdOpen: true, timeout: 1, wantStatus: "fail", wantReason: "timed out"},
		{name: "worker cancellation", holdOpen: true, cancel: true, wantStatus: "fail", wantReason: "canceled"},
		{name: "bad JSON", stdout: `{"private stdout fixture":x}`, wantStatus: "fail", wantReason: "invalid JSON"},
		{name: "multiple documents", stdout: `{} {}`, wantStatus: "fail", wantReason: "invalid JSON"},
		{name: "array", stdout: `[{}]`, wantStatus: "fail", wantReason: "did not return a JSON object"},
		{name: "null", stdout: `null`, wantStatus: "fail", wantReason: "did not return a JSON object"},
		{name: "output limit before exit", stdout: atLimit + " ", holdOpen: true, wantStatus: "fail", wantReason: "exceeded 128 KiB"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			const user = "pocket-monitor"
			var triedAuth atomic.Bool
			public := clientKey.PublicKey().Marshal()
			config := &ssh.ServerConfig{PublicKeyCallback: func(metadata ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
				triedAuth.Store(true)
				if metadata.User() != user || !bytes.Equal(public, key.Marshal()) {
					return nil, fmt.Errorf("unexpected collector SSH credentials")
				}
				return nil, nil
			}}
			config.NoClientAuth = tc.noAuth
			pin := hostKey.PublicKey()
			if tc.mismatch {
				pin = wrongHostKey.PublicKey()
			}
			config.AddHostKey(hostKey)
			config.AddHostKey(alternateHostKey)
			started := make(chan struct{})
			done := make(chan error, 1)
			go func() { done <- serveCollectorFixture(listener, config, started, tc.stdout, tc.holdOpen) }()
			timeout := tc.timeout
			if timeout == 0 {
				timeout = 2
			}
			check := checkDefinition{
				Type: "collector", Target: listener.Addr().String(), TimeoutSeconds: timeout,
				SSHHostKey: strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pin))) + " collector host", SSHUser: user,
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.cancel {
				go func() {
					select {
					case <-started:
						cancel()
					case <-ctx.Done():
					}
				}()
			}
			got := probe.run(ctx, check, time.Now())
			if got.Status != tc.wantStatus || !strings.Contains(got.Summary, tc.wantReason) {
				t.Fatalf("result = %+v; want %s with %q", got, tc.wantStatus, tc.wantReason)
			}
			serverErr := await(t, done)
			if tc.mismatch || tc.noAuth {
				if triedAuth.Load() || serverErr == nil {
					t.Fatalf("untrusted or unauthenticated server reached authentication or opened a session: %v", serverErr)
				}
			} else if serverErr != nil {
				t.Fatal(serverErr)
			}
			if got.Status == "ok" {
				disk, _ := got.Evidence["disk"].(map[string]any)
				if len(got.Evidence) != 2 || disk["used"] != json.Number("17") || got.Evidence["count"] != json.Number("9007199254740993") {
					t.Fatalf("collector object must be the evidence without loss: %+v", got.Evidence)
				}
			} else if details := fmt.Sprint(got); strings.Contains(details, "private stdout fixture") || strings.Contains(details, "private stderr fixture") {
				t.Fatalf("collector failure leaked output: %s", details)
			}
		})
	}
}
