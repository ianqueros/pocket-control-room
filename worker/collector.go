package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"

	"golang.org/x/crypto/ssh"
)

const maxCollectorOutputBytes = 128 << 10

var errCollectorHostKeyMismatch = errors.New("server key does not match ssh_host_key")

func (p *prober) probeCollector(ctx context.Context, check checkDefinition) result {
	host, port, err := net.SplitHostPort(check.Target)
	if err != nil || host == "" || port == "" {
		return failure("Expected a collector SSH host:port", nil, err)
	}
	if check.SSHUser == "" {
		return failure("Collector ssh_user is missing", nil, nil)
	}
	pin := strings.TrimSpace(check.SSHHostKey)
	if strings.ContainsAny(pin, "\r\n") {
		return failure("Expected one OpenSSH collector host key", nil, nil)
	}
	hostKey, _, _, _, err := ssh.ParseAuthorizedKey([]byte(pin))
	if err != nil {
		return failure("Expected one OpenSSH collector host key", nil, nil)
	}
	if p.collectorKeyFile == "" {
		return failure("POCKET_COLLECTOR_KEY_FILE is not configured", nil, nil)
	}
	key, err := os.ReadFile(p.collectorKeyFile)
	if err != nil {
		return failure("Could not read collector SSH private key", nil, nil)
	}
	signer, err := ssh.ParsePrivateKey(key)
	if err != nil {
		return failure("Could not parse collector SSH private key", nil, nil)
	}
	pinnedKey := hostKey.Marshal()
	usedPublicKey := false
	config := &ssh.ClientConfig{
		User: check.SSHUser,
		Auth: []ssh.AuthMethod{ssh.PublicKeysCallback(func() ([]ssh.Signer, error) {
			usedPublicKey = true
			return []ssh.Signer{signer}, nil
		})},
		// Negotiate the pinned key type even when the server offers other host keys.
		HostKeyAlgorithms: []string{hostKey.Type()},
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if !bytes.Equal(key.Marshal(), pinnedKey) {
				return errCollectorHostKeyMismatch
			}
			return nil
		},
	}
	conn, err := p.dialer.DialContext(ctx, "tcp", check.Target)
	if err != nil {
		return collectorSSHFailure(ctx, "Could not connect to collector SSH", err)
	}
	defer conn.Close()
	// Closing the transport interrupts handshake, session requests, reads and
	// Wait on either a check deadline or worker shutdown.
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()

	transport, channels, requests, err := ssh.NewClientConn(conn, check.Target, config)
	if err != nil {
		if errors.Is(err, errCollectorHostKeyMismatch) {
			return failure("Collector SSH host key mismatch", nil, errCollectorHostKeyMismatch)
		}
		return collectorSSHFailure(ctx, "Collector SSH handshake or authentication failed", nil)
	}
	// SSH always tries "none" first. Refuse a server that accepted it.
	if !usedPublicKey {
		return failure("Collector SSH server did not require public key authentication", nil, nil)
	}
	client := ssh.NewClient(transport, channels, requests)
	return collectorSessionResult(ctx, client)
}

func collectorSessionResult(ctx context.Context, client *ssh.Client) result {
	session, err := client.NewSession()
	if err != nil {
		return collectorSSHFailure(ctx, "Could not open collector SSH session", nil)
	}
	stdout, _ := session.StdoutPipe() // A new session has not started or configured stdout.
	// A shell request has no client command. The server runs its forced command.
	// The SSH library discards stderr unless a writer is configured.
	if err := session.Shell(); err != nil {
		return collectorSSHFailure(ctx, "Could not start collector SSH shell", nil)
	}
	body, err := readBounded(stdout, maxCollectorOutputBytes)
	if errors.Is(err, errBodyTooLarge) {
		return failure("Collector output exceeded 128 KiB", nil, err)
	}
	if err != nil {
		return collectorSSHFailure(ctx, "Could not read collector output", nil)
	}
	if err := session.Wait(); err != nil {
		// Remote exit messages can contain command output; keep only the status.
		var exitErr *ssh.ExitError
		var detail error
		if errors.As(err, &exitErr) {
			detail = fmt.Errorf("exit status %d", exitErr.ExitStatus())
		}
		return collectorSSHFailure(ctx, "Collector command did not exit successfully", detail)
	}
	value, err := decodeJSONDocument(body)
	if err != nil {
		return failure("Collector returned invalid JSON", nil, err)
	}
	evidence, ok := value.(map[string]any)
	if !ok {
		return failure("Collector did not return a JSON object", nil, nil)
	}
	return result{Status: "ok", Summary: "Collector returned host evidence", Evidence: evidence}
}

func collectorSSHFailure(ctx context.Context, summary string, err error) result {
	switch ctx.Err() {
	case context.DeadlineExceeded:
		return failure("Collector SSH timed out", nil, context.DeadlineExceeded)
	case context.Canceled:
		return failure("Collector SSH canceled", nil, context.Canceled)
	default:
		return failure(summary, nil, err)
	}
}
