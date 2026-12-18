package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func await[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	timeout := time.NewTimer(4 * time.Second)
	defer timeout.Stop()
	select {
	case value := <-ch:
		return value
	case <-timeout.C:
		t.Fatal("timed out waiting for worker")
		var zero T
		return zero
	}
}

func startTestScheduler(t *testing.T, prober *prober, handler http.HandlerFunc) (context.CancelFunc, <-chan struct{}) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-worker-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		handler(w, r)
	}))
	t.Cleanup(server.Close)
	api, err := newChecksAPI(server.URL, "test-worker-token")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(api.client.CloseIdleConnections)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		runScheduler(ctx, api, prober, 25*time.Millisecond)
	}()
	t.Cleanup(func() {
		cancel()
		await(t, done)
	})
	return cancel, done
}

func readPostedResult(t *testing.T, w http.ResponseWriter, r *http.Request) (result, bool) {
	t.Helper()
	var posted result
	if err := json.NewDecoder(r.Body).Decode(&posted); err != nil {
		t.Errorf("invalid posted result: %v", err)
		w.WriteHeader(http.StatusBadRequest)
		return posted, false
	}
	return posted, true
}

func TestSchedulerUsesPersistedRunAndDoesNotReprobeAfterServerFailure(t *testing.T) {
	t.Parallel()
	var probes atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probes.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(target.Close)
	check := checkDefinition{ID: "site", Type: "http", Target: target.URL, IntervalSeconds: 1,
		TimeoutSeconds: 1, LastRunAt: time.Now().UTC()}
	posted := make(chan result, 3)
	var gets, posts atomic.Int32
	startTestScheduler(t, newProber(nil), func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == workerChecksPath:
			if gets.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			json.NewEncoder(w).Encode([]checkDefinition{check})
		case r.Method == http.MethodPost && r.URL.Path == workerChecksPath+"/site/results":
			outcome, ok := readPostedResult(t, w, r)
			if !ok {
				return
			}
			if posts.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
			} else {
				w.WriteHeader(http.StatusCreated)
			}
			select {
			case posted <- outcome:
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	})
	first, second := await(t, posted), await(t, posted)
	firstStart := first.RanAt.Add(-time.Duration(first.DurationMS) * time.Millisecond)
	secondStart := second.RanAt.Add(-time.Duration(second.DurationMS) * time.Millisecond)
	if firstStart.Before(check.LastRunAt.Add(time.Second)) || secondStart.Sub(firstStart) < time.Second-time.Millisecond {
		t.Fatalf("probes started too soon: previous run %s, first start %s, second start %s", check.LastRunAt, firstStart, secondStart)
	}
	if first.Status != "ok" || second.Status != "ok" || probes.Load() != 2 {
		t.Fatalf("got %d probes with results %s and %s; server failures should not produce probe results", probes.Load(), first.Status, second.Status)
	}
}

func TestSchedulerReconcilesDefinitionsAndCancelsInFlightProbes(t *testing.T) {
	t.Parallel()
	longStarted, longCanceled := make(chan struct{}), make(chan struct{})
	var slowCalls atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/slow":
			if slowCalls.Add(1) == 1 {
				close(longStarted)
				defer close(longCanceled)
			}
			<-r.Context().Done()
		case "/short":
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(target.Close)
	long := checkDefinition{ID: "slow", Type: "http", Target: target.URL + "/slow", IntervalSeconds: 60, TimeoutSeconds: 8}
	short := checkDefinition{ID: "short", Type: "http", Target: target.URL + "/short", IntervalSeconds: 1, TimeoutSeconds: 1}
	var phase atomic.Int32
	posted := make(chan string, 8)
	cancel, schedulerDone := startTestScheduler(t, newProber(nil), func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == workerChecksPath:
			switch phase.Load() {
			case 0:
				json.NewEncoder(w).Encode([]checkDefinition{long})
			case 1:
				json.NewEncoder(w).Encode([]checkDefinition{short})
			case 2:
				json.NewEncoder(w).Encode([]checkDefinition{long, short})
			}
		case r.Method == http.MethodPost:
			outcome, ok := readPostedResult(t, w, r)
			if !ok {
				return
			}
			select {
			case posted <- fmt.Sprintf("%s:%s", r.URL.Path, outcome.Status):
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})
	defer cancel()
	await(t, longStarted)
	phase.Store(1) // Remove slow while its probe is running; install short.
	first := await(t, posted)
	t.Run("new definition runs while old definition is in flight", func(t *testing.T) {
		if first != workerChecksPath+"/short/results:ok" {
			t.Errorf("after adding short check, got %s", first)
		}
	})
	phase.Store(2) // Re-adding slow must not start a second concurrent probe.
	second := await(t, posted)
	t.Run("re-adding a running check does not start a duplicate", func(t *testing.T) {
		if second != workerChecksPath+"/short/results:ok" || slowCalls.Load() != 1 {
			t.Errorf("after re-adding running check, got %s and %d calls to slow", second, slowCalls.Load())
		}
	})
	t.Run("shutdown cancels without submitting a result", func(t *testing.T) {
		cancel()
		await(t, schedulerDone)
		await(t, longCanceled)
		select {
		case unexpected := <-posted:
			t.Errorf("shutdown posted an unexpected result: %s", unexpected)
		default:
		}
	})
}

func TestSchedulerRunsOverdueChecksBeforeRecheckingUnderSaturation(t *testing.T) {
	t.Parallel()
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(target.Close)

	const waitingCount = 2 * maxConcurrentChecks
	ids := make([]string, maxConcurrentChecks+waitingCount)
	definitions := make([]checkDefinition, len(ids))
	release := make(map[string]chan struct{}, len(ids))
	now := time.Now().UTC()
	for i := range ids {
		// Use reverse alphabetical order so picking by ID alone is not enough.
		id := fmt.Sprintf("check-%02d", len(ids)-i)
		ids[i] = id
		definitions[i] = checkDefinition{
			ID: id, Type: "http", Target: target.URL, IntervalSeconds: 1, TimeoutSeconds: 1,
			LastRunAt: now.Add(-time.Duration(len(ids)-i+1) * time.Second),
		}
		release[id] = make(chan struct{})
	}

	posted := make(chan string, len(ids))
	startTestScheduler(t, newProber(nil), func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == workerChecksPath {
			json.NewEncoder(w).Encode(definitions)
			return
		}
		id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, workerChecksPath+"/"), "/results")
		slot, ok := release[id]
		if r.Method != http.MethodPost || !ok {
			http.NotFound(w, r)
			return
		}
		if run, ok := readPostedResult(t, w, r); !ok || run.Status != "ok" {
			t.Errorf("check %s failed: %+v", id, run)
			return
		}
		select {
		case posted <- id:
		case <-r.Context().Done():
			return
		}
		// A result waiting for the API still occupies the check's slot.
		select {
		case <-slot:
			w.WriteHeader(http.StatusNoContent)
		case <-r.Context().Done():
		}
	})

	initial := make(map[string]bool, maxConcurrentChecks)
	for range maxConcurrentChecks {
		initial[await(t, posted)] = true
	}
	for _, id := range ids[:maxConcurrentChecks] {
		if !initial[id] {
			t.Fatalf("oldest checks should take the initial slots; %s missing from %v", id, initial)
		}
	}
	// Hold every slot until the first check could already be scheduled again.
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	select {
	case extra := <-posted:
		t.Fatalf("check %s ran with all slots occupied", extra)
	case <-timer.C:
	}

	// Free only one slot at a time. Every waiting check must run before the
	// first check gets another turn, despite all new runs being due as well.
	close(release[ids[0]])
	for _, id := range ids[maxConcurrentChecks:] {
		if got := await(t, posted); got != id {
			t.Fatalf("freed slot went to %s, want oldest waiting check %s", got, id)
		}
		close(release[id])
	}
}

func testCanary(t *testing.T, reachable func() bool, requests *atomic.Int32) (checkDefinition, *prober) {
	t.Helper()
	ca := makeCA(t)
	roots := x509.NewCertPool()
	roots.AddCert(ca.cert)
	makeEndpoint := func(host string, canRecover bool) string {
		server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests.Add(1)
			if canRecover && reachable() {
				// An HTTP error still proves the worker could reach this provider.
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			// Close a real TLS connection before it gets a response.
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			conn.Close()
		}))
		server.TLS = &tls.Config{Certificates: []tls.Certificate{ca.serverCertificate(t, host, day)}}
		server.StartTLS()
		t.Cleanup(server.Close)
		return strings.Replace(server.URL, "127.0.0.1", host, 1)
	}
	definition := checkDefinition{
		ID: "probe-network", Type: "canary", IntervalSeconds: 2, TimeoutSeconds: 2,
		Target: makeEndpoint("127.0.0.1", false), AlternateTargets: []string{makeEndpoint("localhost", true)},
	}
	return definition, newProber(roots)
}

func TestCanaryRetriesUntilAnyProviderResponds(t *testing.T) {
	t.Parallel()
	var providerRequests, requests atomic.Int32
	check, prober := testCanary(t, func() bool { return providerRequests.Add(1) == 2 }, &requests)

	got := prober.run(t.Context(), check, time.Now())
	reasons, _ := got.Evidence["attempt_errors"].([]string)
	if got.Status != "ok" || got.Evidence["reachable"] != "localhost" || got.Evidence["attempts"] != 2 ||
		len(reasons) != 1 || !strings.Contains(reasons[0], "EOF") || providerRequests.Load() != 2 {
		t.Fatalf("canary result = %+v; want an OK second attempt via the provider returning HTTP 503", got)
	}
}

func TestSchedulerAttachesOneSharedCanaryVerdictToConcurrentFailures(t *testing.T) {
	t.Parallel()
	var reachable atomic.Bool
	var requests, submissions atomic.Int32
	canary, prober := testCanary(t, reachable.Load, &requests)
	var recoveringRequests atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/recovering" && recoveringRequests.Add(1) > 1 {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusBadGateway)
	}))
	t.Cleanup(target.Close)
	definitions := []checkDefinition{canary}
	for _, id := range []string{"broken-1", "broken-2", "recovering"} {
		definitions = append(definitions, checkDefinition{
			ID: id, Type: "http", Target: target.URL + "/" + id, TimeoutSeconds: 2, IntervalSeconds: 2,
		})
	}

	type posted struct {
		id  string
		run result
	}
	posts := make(chan posted, 8)
	startTestScheduler(t, prober, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == workerChecksPath {
			json.NewEncoder(w).Encode(definitions)
			return
		}
		if run, ok := readPostedResult(t, w, r); ok {
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, workerChecksPath+"/"), "/results")
			if id == canary.ID {
				submissions.Add(1)
			}
			posts <- posted{id: id, run: run}
			w.WriteHeader(http.StatusNoContent)
		}
	})
	results := make(map[string]result, len(definitions))
	for range definitions {
		post := await(t, posts)
		results[post.id] = post.run
	}
	canaryRun := results[canary.ID]
	t.Run("one failed canary run", func(t *testing.T) {
		reasons, _ := canaryRun.Evidence["attempt_errors"].([]any)
		if canaryRun.Status != "fail" || canaryRun.Canary != nil || submissions.Load() != 1 || requests.Load() != 6 ||
			canaryRun.Evidence["attempts"] != float64(3) || len(reasons) != 3 {
			t.Errorf("canary %+v; %d submissions and %d requests, want one failed run with three attempts on both providers", canaryRun, submissions.Load(), requests.Load())
		}
	})
	for _, id := range []string{"broken-1", "broken-2"} {
		t.Run(id+" gets the shared verdict", func(t *testing.T) {
			run := results[id]
			if run.Status != "fail" || run.Canary == nil || run.Canary.CheckID != canary.ID ||
				run.Canary.Status != "fail" || !run.Canary.RanAt.Equal(canaryRun.RanAt) {
				t.Errorf("%s did not carry the shared failed canary verdict: %+v", id, run)
			}
		})
	}
	t.Run("a recovered target needs no canary verdict", func(t *testing.T) {
		run := results["recovering"]
		recoveryErrors, _ := run.Evidence["attempt_errors"].([]any)
		if run.Status != "ok" || run.Canary != nil || run.Evidence["attempts"] != float64(2) ||
			len(recoveryErrors) != 1 || recoveryErrors[0] != "Unexpected HTTP 502" || recoveringRequests.Load() != 2 {
			t.Errorf("successful retry should produce only an OK result without a canary verdict: %+v", run)
		}
	})
}

func TestTargetFailureRefreshesExpiredCanary(t *testing.T) {
	t.Parallel()
	var reachable atomic.Bool
	var requests, submissions atomic.Int32
	canary, prober := testCanary(t, reachable.Load, &requests)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case workerChecksPath + "/" + canary.ID + "/results":
			if run, ok := readPostedResult(t, w, r); ok {
				submissions.Add(1)
				if run.Status != "ok" {
					t.Errorf("one reachable provider should have made the canary OK: %+v", run)
				}
				w.WriteHeader(http.StatusNoContent)
			}
		case "/target":
			w.WriteHeader(http.StatusBadGateway)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	api, err := newChecksAPI(server.URL, "test-worker-token")
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-canaryMaxAge - time.Second)
	network := &networkCanary{
		definition: canary, startedAt: old,
		verdict: &canaryVerdict{CheckID: canary.ID, Status: "fail", RanAt: old},
	}
	target := checkDefinition{Type: "http", Target: server.URL + "/target", IntervalSeconds: 1, TimeoutSeconds: 2}
	reachable.Store(true)
	fresh := runTarget(t.Context(), api, prober, network, target, time.Now())
	if fresh.Status != "fail" || fresh.Canary == nil || fresh.Canary.Status != "ok" ||
		!fresh.Canary.RanAt.After(old) || submissions.Load() != 1 {
		t.Fatalf("target failure did not refresh the expired verdict: %+v, %d canary submissions", fresh, submissions.Load())
	}
	cached := runTarget(t.Context(), api, prober, network, target, time.Now())
	if cached.Canary == nil || !cached.Canary.RanAt.Equal(fresh.Canary.RanAt) || submissions.Load() != 1 {
		t.Fatalf("target failure did not reuse the fresh verdict: %+v, %d canary submissions", cached, submissions.Load())
	}
}
