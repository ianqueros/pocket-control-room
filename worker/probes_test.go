package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"math"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHTTPProbe(t *testing.T) {
	t.Parallel()
	text := "scanner ready"
	json := &jsonExpectation{Path: []string{"checks", "jobs"}, Value: "ready"}
	for _, tc := range []struct {
		name      string
		code      int
		body      string
		location  string
		statuses  []int
		text      *string
		json      *jsonExpectation
		jsonArray bool
		want      string
	}{
		{name: "default status", code: 200, want: "ok"},
		{name: "unhealthy status", code: 503, want: "fail"},
		{name: "configured status", code: 204, statuses: []int{200, 204}, want: "ok"},
		{name: "redirect not accepted by default", code: 302, location: "/next", want: "fail"},
		{name: "configured redirect is not followed", code: 307, location: "/next", statuses: []int{307}, want: "ok"},
		{name: "malformed location is not needed", code: 307, location: "%bad%", statuses: []int{307}, want: "ok"},
		{name: "text present", code: 200, body: "status: scanner ready\n", text: &text, want: "ok"},
		{name: "text absent", code: 200, body: "scanner pending", text: &text, want: "fail"},
		{name: "nested JSON match", code: 200, body: "{\n\"checks\": {\"jobs\": \"re\\u0061dy\"}}\r\n", json: json, want: "ok"},
		{name: "JSON text is not structural", code: 200, body: `{"checks":[{"jobs":"ready"}],"checks.jobs":"ready"}`, json: json, want: "fail"},
		{name: "JSON value differs", code: 200, body: `{"checks":{"jobs":"not ready"},"other":"ready"}`, json: json, want: "fail"},
		{name: "JSON with trailing document", code: 200, body: `{"checks":{"jobs":"ready"}}{}`, json: json, want: "fail"},
		{name: "both criteria required", code: 200, body: `{"checks":{"jobs":"ready"}}`, text: &text, json: json, want: "fail"},
		{name: "oversized body", code: 200, body: text + strings.Repeat("x", maxBodyBytes), text: &text, want: "fail"},
		{name: "nonempty JSON array of objects", code: 200, body: "[{\"service\":\"Private Fixture\"}, {}]\n", jsonArray: true, want: "ok"},
		{name: "empty JSON array", code: 200, body: `[]`, jsonArray: true, want: "fail"},
		{name: "JSON object instead of array", code: 200, body: `{}`, jsonArray: true, want: "fail"},
		{name: "JSON array with scalar", code: 200, body: `[{}, "service"]`, jsonArray: true, want: "fail"},
		{name: "JSON array with null", code: 200, body: `[{}, null]`, jsonArray: true, want: "fail"},
		{name: "malformed JSON array", code: 200, body: `[{},]`, jsonArray: true, want: "fail"},
		{name: "JSON array with trailing document", code: 200, body: `[{}] []`, jsonArray: true, want: "fail"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path != "/check" || r.Method != http.MethodGet || r.Header.Get("Authorization") != "" {
					t.Errorf("unexpected external request: %s %s", r.Method, r.URL.Path)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if tc.location != "" {
					w.Header().Set("Location", tc.location)
				}
				w.WriteHeader(tc.code)
				io.WriteString(w, tc.body)
			}))
			defer server.Close()
			check := checkDefinition{Type: "http", Target: server.URL + "/check",
				ExpectedStatuses: tc.statuses, ExpectedText: tc.text, ExpectedJSON: tc.json, ExpectedJSONArray: tc.jsonArray}
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			got := newProber(nil).probeHTTP(ctx, check)
			if got.Status != tc.want || got.Evidence["status_code"] != tc.code || calls.Load() != 1 {
				t.Fatalf("result = %+v, requests = %d; want %s with status %d from one request", got, calls.Load(), tc.want, tc.code)
			}
			if tc.jsonArray && got.Status == "ok" && len(got.Evidence) != 1 {
				t.Fatalf("JSON array contents must not be stored: %+v", got.Evidence)
			}
		})
	}
}

func TestHTTPProbeRetries(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		codes   []int
		status  string
		reasons []string
	}{
		{"success after failure", []int{503, 200}, "ok", []string{"Unexpected HTTP 503"}},
		{"exhausted", []int{503, 502, 504}, "fail", []string{"Unexpected HTTP 503", "Unexpected HTTP 502", "Unexpected HTTP 504"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				index := int(calls.Add(1)) - 1
				if index >= len(tc.codes) {
					t.Errorf("unexpected HTTP attempt %d", index+1)
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				w.WriteHeader(tc.codes[index])
			}))
			defer server.Close()
			check := checkDefinition{Type: "http", Target: server.URL, IntervalSeconds: 1, TimeoutSeconds: 1}
			got := newProber(nil).run(t.Context(), check, time.Now())
			reasons, _ := got.Evidence["attempt_errors"].([]string)
			if got.Status != tc.status || got.Evidence["status_code"] != tc.codes[len(tc.codes)-1] ||
				got.Evidence["attempts"] != len(tc.codes) || int(calls.Load()) != len(tc.codes) ||
				!slices.Equal(reasons, tc.reasons) {
				t.Fatalf("result = %+v, requests = %d; want %s after HTTP statuses %v", got, calls.Load(), tc.status, tc.codes)
			}
		})
	}
}

func TestHTTPProbeRetriesFitScheduleWhileReadingResponse(t *testing.T) {
	t.Parallel()
	flushed := make(chan time.Time, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		select {
		case flushed <- time.Now():
		case <-r.Context().Done():
		}
		<-r.Context().Done()
	}))
	defer server.Close()
	text := "never sent"
	check := checkDefinition{Type: "http", Target: server.URL, IntervalSeconds: 1, TimeoutSeconds: 5, ExpectedText: &text}
	got := newProber(nil).run(t.Context(), check, time.Now())
	reasons, _ := got.Evidence["attempt_errors"].([]string)
	if got.Status != "fail" || got.Evidence["status_code"] != http.StatusOK || got.Evidence["attempts"] != 3 ||
		!slices.Equal(reasons, []string{"context deadline exceeded", "context deadline exceeded", "context deadline exceeded"}) ||
		got.DurationMS < 850 || got.DurationMS > 1250 {
		t.Fatalf("slow body result = %+v; want three attempts and delays within the one-second schedule", got)
	}
	var previous time.Time
	for range 3 {
		headersAt := await(t, flushed)
		if got.RanAt.Before(headersAt) || (!previous.IsZero() && headersAt.Sub(previous) < 300*time.Millisecond) {
			t.Fatalf("headers at %s, previous at %s, result at %s; want spaced attempts before completion", headersAt, previous, got.RanAt)
		}
		previous = headersAt
	}
}

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func makeCA(t *testing.T) testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign, NotBefore: now.Add(-2 * day), NotAfter: now.Add(365 * day)}
	cert.Subject.CommonName = "Pocket test root"
	raw, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	root, err := x509.ParseCertificate(raw)
	if err != nil {
		t.Fatal(err)
	}
	return testCA{cert: root, key: key}
}

func (ca testCA) serverCertificate(t *testing.T, host string, remaining time.Duration) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{SerialNumber: big.NewInt(2),
		NotBefore: now.Add(-2 * day), NotAfter: now.Add(remaining), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	if ip := net.ParseIP(host); ip != nil {
		cert.IPAddresses = []net.IP{ip}
	} else {
		cert.DNSNames = []string{host}
	}
	raw, err := x509.CreateCertificate(rand.Reader, cert, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{raw, ca.cert.Raw}, PrivateKey: key}
}

func TestTLSProbe(t *testing.T) {
	t.Parallel()
	trusted, other := makeCA(t), makeCA(t)
	roots := x509.NewCertPool()
	roots.AddCert(trusted.cert)
	p := newProber(roots)
	for _, tc := range []struct {
		name              string
		remaining         time.Duration
		ip                string
		ca                testCA
		want              string
		verificationError string
	}{
		{"valid", 14*day + time.Minute, "127.0.0.1", trusted, "ok", ""},
		{"near expiration", 14 * day, "127.0.0.1", trusted, "warn", ""},
		{"outside failure threshold", 3*day + time.Minute, "127.0.0.1", trusted, "warn", ""},
		{"expiring", 3 * day, "127.0.0.1", trusted, "fail", ""},
		{"expired", -day, "127.0.0.1", trusted, "fail", "expired"},
		{"wrong hostname", 30 * day, "127.0.0.2", trusted, "fail", "127.0.0.1"},
		{"wrong chain", 30 * day, "127.0.0.1", other, "fail", "unknown authority"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			server.TLS = &tls.Config{Certificates: []tls.Certificate{tc.ca.serverCertificate(t, tc.ip, tc.remaining)}}
			server.StartTLS()
			defer server.Close()
			check := checkDefinition{Type: "tls", Target: server.Listener.Addr().String(), IntervalSeconds: 1, TimeoutSeconds: 1}
			got := p.run(t.Context(), check, time.Now())
			days, ok := got.Evidence["days_remaining"].(float64)
			if got.Status != tc.want || !ok || math.Abs(days-tc.remaining.Hours()/24) > time.Minute.Hours()/24 {
				t.Fatalf("TLS result = %+v; want %s and %s remaining", got, tc.want, tc.remaining)
			}
			attempts := 1
			if tc.want == "fail" {
				attempts = 3
			}
			if got.Evidence["attempts"] != attempts {
				t.Fatalf("TLS result = %+v; want %d attempts", got, attempts)
			}
			if tc.verificationError != "" {
				message, _ := got.Evidence["error"].(string)
				if !strings.Contains(message, tc.verificationError) {
					t.Fatalf("TLS result = %+v; want verification error containing %q", got, tc.verificationError)
				}
			}
			if tc.name == "valid" || tc.name == "wrong chain" {
				check.Type, check.Target = "http", server.URL
				if https := p.run(t.Context(), check, time.Now()); https.Status != tc.want {
					t.Fatalf("HTTPS result = %+v; want %s", https, tc.want)
				}
			}
		})
	}
}

func TestTLSProbeHandshakeDeadline(t *testing.T) {
	t.Parallel()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	// The listener accepts a TCP connection at the kernel level but never answers the TLS hello.
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	check := checkDefinition{Type: "tls", Target: listener.Addr().String(), IntervalSeconds: 1, TimeoutSeconds: 5}
	got := newProber(nil).run(ctx, check, time.Now())
	message, _ := got.Evidence["error"].(string)
	if got.Status != "fail" || !strings.Contains(message, "deadline exceeded") {
		t.Fatalf("slow TLS result = %+v; want handshake deadline failure", got)
	}
}

func TestTCPProbeConnectsWithoutSendingData(t *testing.T) {
	t.Parallel()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := listener.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	check := checkDefinition{Type: "tcp", Target: listener.Addr().String(), IntervalSeconds: 1, TimeoutSeconds: 1}
	p := newProber(nil)
	if got := p.run(t.Context(), check, time.Now()); got.Status != "ok" {
		t.Fatalf("open port result = %+v; want ok", got)
	}
	peer, err := listener.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	if err := peer.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	var data [1]byte
	if n, err := peer.Read(data[:]); n != 0 || err != io.EOF {
		t.Fatalf("peer got %d bytes and %v; expected clean close without payload", n, err)
	}
	listener.Close()
	if got := p.run(t.Context(), check, time.Now()); got.Status != "fail" || got.Evidence["attempts"] != 3 {
		t.Fatalf("closed port result = %+v; want fail after three attempts", got)
	}
}
