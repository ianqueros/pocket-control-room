package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"time"
	"unicode/utf8"
)

const (
	maxBodyBytes          = 64 << 10
	maxErrorBytes         = 256
	maxAttemptErrorBytes  = 128
	maxProbeEvidenceBytes = 4096 // Worker result evidence limit enforced by the server.
	maxProbeAttempts      = 3
	probeRetryDelay       = 15 * time.Second
	day                   = 24 * time.Hour
)

var errBodyTooLarge = errors.New("response body exceeds size limit")

type prober struct {
	dialer           net.Dialer
	http             *http.Transport
	roots            *x509.CertPool
	collectorKeyFile string
}

func newProber(roots *x509.CertPool) *prober {
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	p := &prober{roots: roots}
	p.http = &http.Transport{
		DialContext:            p.dialer.DialContext,
		Protocols:              protocols,
		DisableKeepAlives:      true,
		DisableCompression:     true,
		MaxResponseHeaderBytes: 32 << 10,
		TLSClientConfig:        &tls.Config{RootCAs: roots},
	}
	return p
}

func (p *prober) run(ctx context.Context, check checkDefinition, start time.Time) result {
	var run result
	switch check.Type {
	case "http":
		run = runRetries(ctx, check, start, p.probeHTTP)
	case "tls":
		run = runRetries(ctx, check, start, p.probeTLS)
	case "tcp":
		run = runRetries(ctx, check, start, p.probeTCP)
	case "canary":
		run = runRetries(ctx, check, start, p.probeCanary)
	case "collector":
		ctx, cancel := context.WithDeadline(ctx, start.Add(time.Duration(check.TimeoutSeconds)*time.Second))
		run = p.probeCollector(ctx, check)
		cancel()
	default:
		run = failure("Unknown check type", nil, nil)
	}
	end := time.Now()
	run.RanAt = end.UTC()
	run.DurationMS = end.Sub(start).Milliseconds()
	return run
}

func runRetries(ctx context.Context, check checkDefinition, start time.Time, probe func(context.Context, checkDefinition) result) result {
	interval := time.Duration(check.IntervalSeconds) * time.Second
	ctx, cancel := context.WithDeadline(ctx, start.Add(interval))
	defer cancel()

	// Prefer the configured attempt timeout, but leave a real pause even
	// when three full timeouts cannot fit before the next scheduled run.
	const retries = maxProbeAttempts - 1
	minDelay := min(time.Second, interval/(maxProbeAttempts+retries))
	timeout := min(time.Duration(check.TimeoutSeconds)*time.Second, (interval-retries*minDelay)/maxProbeAttempts)
	delay := min(probeRetryDelay, (interval-maxProbeAttempts*timeout)/retries)

	var run result
	attemptErrors := []string{}
	attemptStart := start
	attempts := 0
	for {
		attemptCtx, cancel := context.WithDeadline(ctx, attemptStart.Add(timeout))
		run = probe(attemptCtx, check)
		cancel()
		attempts++
		if run.Status != "fail" {
			break
		}
		message, ok := run.Evidence["error"].(string)
		if !ok {
			message = run.Summary
		}
		attemptErrors = append(attemptErrors, truncateUTF8(message, maxAttemptErrorBytes))
		if attempts == maxProbeAttempts || ctx.Err() != nil {
			break
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
		if ctx.Err() != nil {
			break
		}
		attemptStart = time.Now()
	}
	run.Evidence["attempts"] = attempts
	run.Evidence["attempt_errors"] = attemptErrors
	// Keep the per-attempt errors even when exceptionally long provider
	// names or errors would make the full canary diagnostics too large.
	if _, ok := run.Evidence["unreachable"]; ok {
		if encoded, _ := json.Marshal(run.Evidence); len(encoded) > maxProbeEvidenceBytes {
			delete(run.Evidence, "unreachable")
		}
	}
	return run
}

func (p *prober) probeCanary(ctx context.Context, check checkDefinition) result {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	type response struct {
		host    string
		err     error
		primary bool
	}
	targetCount := 1 + len(check.AlternateTargets)
	responses := make(chan response, targetCount)
	probe := func(target string, primary bool) {
		req, err := http.NewRequestWithContext(ctx, http.MethodHead, target, nil)
		if err != nil {
			responses <- response{err: err, primary: primary}
			return
		}
		resp, err := p.http.RoundTrip(req)
		if err == nil {
			resp.Body.Close()
		}
		responses <- response{host: req.URL.Hostname(), err: err, primary: primary}
	}
	go probe(check.Target, true)
	for _, target := range check.AlternateTargets {
		go probe(target, false)
	}
	var errorsByHost map[string]any
	var primaryError string
	for range targetCount {
		got := <-responses
		// Any HTTP response confirms DNS, TLS and the path to this provider.
		if got.err == nil {
			return result{
				Status: "ok", Summary: "Probe network reachable",
				Evidence: map[string]any{"reachable": got.host},
			}
		}
		if errorsByHost == nil {
			errorsByHost = make(map[string]any, targetCount)
		}
		message := probeError(got.err)
		if got.primary {
			primaryError = message
		}
		errorsByHost[got.host] = message
	}
	return failure("Probe network down", map[string]any{"unreachable": errorsByHost, "error": primaryError}, nil)
}

func readBounded(body io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errBodyTooLarge
	}
	return data, nil
}

func failure(summary string, evidence map[string]any, err error) result {
	if evidence == nil {
		evidence = make(map[string]any, 1)
	}
	if err != nil {
		evidence["error"] = probeError(err)
	}
	return result{Status: "fail", Summary: summary, Evidence: evidence}
}

func probeError(err error) string {
	// Do not copy the request URL or query into evidence on a failed HTTP request.
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		err = urlErr.Err
	}
	return truncateUTF8(err.Error(), maxErrorBytes)
}

func truncateUTF8(msg string, limit int) string {
	if len(msg) > limit {
		for limit > 0 && !utf8.RuneStart(msg[limit]) {
			limit--
		}
		return msg[:limit]
	}
	return msg
}

func (p *prober) probeHTTP(ctx context.Context, check checkDefinition) result {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, check.Target, nil)
	if err != nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") || req.URL.Hostname() == "" || req.URL.User != nil {
		return failure("Expected an HTTP(S) URL without credentials", nil, nil)
	}
	req.Header.Set("Accept-Encoding", "identity")
	resp, err := p.http.RoundTrip(req)
	if err != nil {
		return failure("HTTP request failed", nil, err)
	}
	defer resp.Body.Close()

	evidence := map[string]any{"status_code": resp.StatusCode}
	expectedStatus := resp.StatusCode == http.StatusOK
	if check.ExpectedStatuses != nil {
		expectedStatus = slices.Contains(check.ExpectedStatuses, resp.StatusCode)
	}
	if !expectedStatus {
		return failure(fmt.Sprintf("Unexpected HTTP %d", resp.StatusCode), evidence, nil)
	}
	if check.ExpectedText != nil || check.ExpectedJSON != nil || check.ExpectedJSONArray {
		if summary, err := matchHTTPBody(resp, check); summary != "" {
			return failure(summary, evidence, err)
		}
	}
	return result{Status: "ok", Summary: fmt.Sprintf("HTTP %d", resp.StatusCode), Evidence: evidence}
}

func matchHTTPBody(resp *http.Response, check checkDefinition) (string, error) {
	if resp.StatusCode == http.StatusSwitchingProtocols {
		return "HTTP upgrade did not return a response body", nil
	}
	body, err := readBounded(resp.Body, maxBodyBytes)
	if err != nil {
		return "Could not read HTTP response", err
	}
	if check.ExpectedText != nil && !bytes.Contains(body, []byte(*check.ExpectedText)) {
		return "Expected text not found in HTTP response", nil
	}
	if check.ExpectedJSON != nil || check.ExpectedJSONArray {
		if err := matchJSON(body, check.ExpectedJSON, check.ExpectedJSONArray); err != nil {
			return "Unexpected JSON response", err
		}
	}
	return "", nil
}

func decodeJSONDocument(body []byte) (any, error) {
	if !utf8.Valid(body) {
		return nil, errors.New("expected UTF-8 JSON")
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, errors.New("expected valid JSON")
	}
	if len(bytes.Trim(body[decoder.InputOffset():], " \t\r\n")) != 0 {
		return nil, errors.New("expected one JSON document")
	}
	return value, nil
}

func matchJSON(body []byte, expected *jsonExpectation, expectedArray bool) error {
	value, err := decodeJSONDocument(body)
	if err != nil {
		return err
	}
	if expectedArray {
		items, ok := value.([]any)
		if !ok || len(items) == 0 {
			return errors.New("expected a nonempty JSON array of objects")
		}
		for _, item := range items {
			if _, ok := item.(map[string]any); !ok {
				return errors.New("expected a JSON object in every array entry")
			}
		}
	}
	if expected == nil {
		return nil
	}
	for _, key := range expected.Path {
		object, ok := value.(map[string]any)
		if !ok {
			return errors.New("expected JSON path is missing")
		}
		value, ok = object[key]
		if !ok {
			return errors.New("expected JSON path is missing")
		}
	}
	if text, ok := value.(string); !ok || text != expected.Value {
		return errors.New("string at expected JSON path does not match")
	}
	return nil
}

func certificateEvidence(cert *x509.Certificate, remaining time.Duration) map[string]any {
	return map[string]any{"days_remaining": remaining.Hours() / 24, "expires_at": cert.NotAfter.UTC()}
}

func (p *prober) probeTLS(ctx context.Context, check checkDefinition) result {
	host, _, err := net.SplitHostPort(check.Target)
	if err != nil || host == "" {
		return failure("Expected a TLS host:port", nil, err)
	}
	conn, err := p.dialer.DialContext(ctx, "tcp", check.Target)
	if err != nil {
		return failure("Could not connect for TLS", nil, err)
	}
	defer conn.Close()

	secure := tls.Client(conn, &tls.Config{ServerName: host, RootCAs: p.roots})
	if err := secure.HandshakeContext(ctx); err != nil {
		var certErr *tls.CertificateVerificationError
		if errors.As(err, &certErr) {
			leaf := certErr.UnverifiedCertificates[0]
			return failure("TLS certificate verification failed", certificateEvidence(leaf, time.Until(leaf.NotAfter)), err)
		}
		return failure("TLS handshake failed", nil, err)
	}
	leaf := secure.ConnectionState().PeerCertificates[0]
	remaining := time.Until(leaf.NotAfter)
	status := "ok"
	if remaining <= 3*day {
		status = "fail"
	} else if remaining <= 14*day {
		status = "warn"
	}
	return result{
		Status:   status,
		Summary:  fmt.Sprintf("TLS certificate expires in %.1f days", remaining.Hours()/24),
		Evidence: certificateEvidence(leaf, remaining),
	}
}

func (p *prober) probeTCP(ctx context.Context, check checkDefinition) result {
	conn, err := p.dialer.DialContext(ctx, "tcp", check.Target)
	if err != nil {
		return failure("TCP connection failed", nil, err)
	}
	conn.Close()
	return result{Status: "ok", Summary: "TCP connection accepted", Evidence: map[string]any{}}
}
