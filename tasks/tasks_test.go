package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const owner = "owner@example.com"

var fixtureTime = time.Date(2025, 1, 20, 12, 0, 0, 0, time.UTC)

func writeFile(t *testing.T, path, body string, mod time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mod, mod); err != nil {
		t.Fatal(err)
	}
}

func newTestServer(t *testing.T, dir string) *httptest.Server {
	t.Helper()
	return newTestServerWithManifest(t, dir, filepath.Join(dir, "hosts"))
}

func newTestServerWithManifest(t *testing.T, dir, manifestDir string) *httptest.Server {
	t.Helper()
	a, err := newApp(dir, manifestDir, owner)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.store.root.Close() })
	s := httptest.NewServer(a)
	t.Cleanup(s.Close)
	s.Client().CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return s
}

type response struct {
	status int
	body   string
	header http.Header
}

func request(t *testing.T, s *httptest.Server, method, target string, logins ...string) response {
	t.Helper()
	req, err := http.NewRequest(method, s.URL+target, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, login := range logins {
		req.Header.Add("Tailscale-User-Login", login)
	}
	res, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if got := res.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("%s %s: Cache-Control = %q, want no-store", method, target, got)
	}
	return response{res.StatusCode, string(body), res.Header}
}

// These types describe the JSON seen by the client, independently of the store.
type taskJSON struct {
	Slug       string    `json:"slug"`
	Status     string    `json:"status"`
	Title      string    `json:"title"`
	Brief      *string   `json:"brief"`
	Result     *string   `json:"result"`
	ModifiedAt time.Time `json:"modified_at"`
	Duplicate  *bool     `json:"duplicate"`
}

type skippedJSON struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

type listJSON struct {
	Tasks   []taskJSON               `json:"tasks"`
	Skipped map[string][]skippedJSON `json:"skipped"`
}

type detailJSON struct {
	Task taskJSON `json:"task"`
	View string   `json:"view"`
	Path string   `json:"path"`
	HTML string   `json:"html"`
}

func mustGet[T any](t *testing.T, s *httptest.Server, target string) T {
	t.Helper()
	res := request(t, s, http.MethodGet, target, owner)
	if res.status != http.StatusOK || res.header.Get("Content-Type") != "application/json" {
		t.Fatalf("GET %s: status %d, headers %v, body %q", target, res.status, res.header, res.body)
	}
	var value T
	decoder := json.NewDecoder(strings.NewReader(res.body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("GET %s: invalid JSON %q: %v", target, res.body, err)
	}
	return value
}

func wantTask(t *testing.T, got taskJSON, slug, status, title, brief, result string, mod time.Time, duplicate bool) {
	t.Helper()
	if got.Slug != slug || got.Status != status || got.Title != title || !got.ModifiedAt.Equal(mod) ||
		got.Brief == nil || *got.Brief != brief || got.Result == nil || *got.Result != result ||
		got.Duplicate == nil || *got.Duplicate != duplicate {
		t.Errorf("task %q: got %+v, want %q, %q, brief %q, result %q, modified %v, duplicate %t",
			slug, got, status, title, brief, result, mod, duplicate)
	}
}

func wantDetail(t *testing.T, got detailJSON, view, path, text string) {
	t.Helper()
	if got.View != view || got.Path != path || !strings.Contains(got.HTML, text) {
		t.Errorf("detail: got %+v, want %s view of %s containing %q", got, view, path, text)
	}
}

func TestPocketManifest(t *testing.T) {
	const target = "/internal/deployed-files/manifest"
	manifestDir := filepath.Join(t.TempDir(), "hosts")
	path := filepath.Join(manifestDir, "manifest.json")
	s := newTestServerWithManifest(t, t.TempDir(), manifestDir)
	wantStatus := func(method, target string, status int) response {
		t.Helper()
		res := request(t, s, method, target, owner)
		if res.status != status {
			t.Fatalf("%s %s: status %d, want %d; body %q", method, target, res.status, status, res.body)
		}
		return res
	}
	wantManifest := func(body string) {
		t.Helper()
		res := wantStatus(http.MethodGet, target, http.StatusOK)
		if res.header.Get("Content-Type") != "application/json" || res.body != body {
			t.Fatalf("GET %s: headers %v, body %q, want JSON %q", target, res.header, res.body, body)
		}
	}
	makeManifest := func(hex string) string {
		return `{"homelab":{"~owner/.config/example":{"sha256":"` + strings.Repeat(hex, 64) +
			`","source":"ops:hosts/homelab/home/owner/.config/example"}}}` + "\n"
	}

	wantStatus(http.MethodGet, target, http.StatusServiceUnavailable)
	initial := makeManifest("a")
	writeFile(t, path, initial, fixtureTime)
	if res := request(t, s, http.MethodGet, target); res.status != http.StatusForbidden {
		t.Fatalf("GET %s without owner: status %d, body %q", target, res.status, res.body)
	}
	wantManifest(initial)
	if res := wantStatus(http.MethodPost, target, http.StatusMethodNotAllowed); res.header.Get("Allow") != "GET" {
		t.Fatalf("POST %s: Allow = %q, want GET", target, res.header.Get("Allow"))
	}

	updated := makeManifest("b")
	rebuild := filepath.Join(manifestDir, "rebuild.json")
	writeFile(t, rebuild, updated, fixtureTime)
	if err := os.Rename(rebuild, path); err != nil {
		t.Fatal(err)
	}
	wantManifest(updated)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	wantStatus(http.MethodGet, target, http.StatusServiceUnavailable)

	for _, invalid := range []string{`{"homelab":`, `null`} {
		writeFile(t, path, invalid, fixtureTime)
		wantStatus(http.MethodGet, target, http.StatusServiceUnavailable)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(manifestDir, "other.json")
	writeFile(t, other, initial, fixtureTime)
	if err := os.Symlink("other.json", path); err != nil {
		t.Fatal(err)
	}
	wantStatus(http.MethodGet, target, http.StatusServiceUnavailable)
	for _, otherTarget := range []string{target + "/", "/internal/deployed-files/other.json"} {
		wantStatus(http.MethodGet, otherTarget, http.StatusNotFound)
	}
}

func TestPocketResultLifecycle(t *testing.T) {
	dir := t.TempDir()
	now := fixtureTime
	writeFile(t, filepath.Join(dir, "doing/alpha.md"), "# Alpha task\n\nBrief text.\n", now.Add(-3*time.Hour))
	writeFile(t, filepath.Join(dir, "doing/older.md"), "# Older task\n", now.Add(-5*time.Hour))
	writeFile(t, filepath.Join(dir, "doing/older-result.md"), "# Older result\n", now.Add(-2*time.Hour))
	s := newTestServer(t, dir)

	t.Run("brief is the default before a result", func(t *testing.T) {
		list := mustGet[listJSON](t, s, "/api/tasks")
		if len(list.Tasks) != 2 {
			t.Fatalf("list before result: %+v", list)
		}
		wantTask(t, list.Tasks[0], "older", "doing", "Older task", "older.md", "older-result.md", now.Add(-2*time.Hour), false)
		wantTask(t, list.Tasks[1], "alpha", "doing", "Alpha task", "alpha.md", "", now.Add(-3*time.Hour), false)
		before := mustGet[detailJSON](t, s, "/api/tasks/alpha")
		wantDetail(t, before, "brief", "tasks/doing/alpha.md", "Brief text.")
	})

	writeFile(t, filepath.Join(dir, "doing/alpha-result.md"), "# Alpha result\n\nDistinctive result text.\n", now)
	t.Run("result reorders the list", func(t *testing.T) {
		list := mustGet[listJSON](t, s, "/api/tasks")
		if len(list.Tasks) != 2 {
			t.Fatalf("list after result: %+v", list)
		}
		wantTask(t, list.Tasks[0], "alpha", "doing", "Alpha task", "alpha.md", "alpha-result.md", now, false)
		wantTask(t, list.Tasks[1], "older", "doing", "Older task", "older.md", "older-result.md", now.Add(-2*time.Hour), false)
	})
	t.Run("result is the default once written", func(t *testing.T) {
		for _, target := range []string{"/api/tasks/alpha", "/api/tasks/alpha?view=result"} {
			detail := mustGet[detailJSON](t, s, target)
			wantDetail(t, detail, "result", "tasks/doing/alpha-result.md", "Distinctive result text.")
			wantTask(t, detail.Task, "alpha", "doing", "Alpha task", "alpha.md", "alpha-result.md", now, false)
		}
	})
	t.Run("brief is still available", func(t *testing.T) {
		brief := mustGet[detailJSON](t, s, "/api/tasks/alpha?view=brief")
		wantDetail(t, brief, "brief", "tasks/doing/alpha.md", "Brief text.")
		wantTask(t, brief.Task, "alpha", "doing", "Alpha task", "alpha.md", "alpha-result.md", now, false)
	})

	if err := os.MkdirAll(filepath.Join(dir, "completed"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"alpha.md", "alpha-result.md"} {
		if err := os.Rename(filepath.Join(dir, "doing", f), filepath.Join(dir, "completed", f)); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("completed status follows the files", func(t *testing.T) {
		list := mustGet[listJSON](t, s, "/api/tasks")
		if len(list.Tasks) != 2 {
			t.Fatalf("list after move: %+v", list)
		}
		wantTask(t, list.Tasks[0], "alpha", "completed", "Alpha task", "alpha.md", "alpha-result.md", now, false)
		detail := mustGet[detailJSON](t, s, "/api/tasks/alpha")
		wantDetail(t, detail, "result", "tasks/completed/alpha-result.md", "Distinctive result text.")
		wantTask(t, detail.Task, "alpha", "completed", "Alpha task", "alpha.md", "alpha-result.md", now, false)
	})
}

func TestPocketResultOnlyAndBriefOnly(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "completed/solo-result.md"), "# Solo result\n\nSolo text.\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "backlog/idea.md"), "## Idea\n\nIdea text.\n", fixtureTime)
	s := newTestServer(t, dir)

	list := mustGet[listJSON](t, s, "/api/tasks")
	if len(list.Tasks) != 2 || list.Tasks[0].Slug != "idea" || list.Tasks[1].Slug != "solo" {
		t.Fatalf("expected equal-time tasks sorted by slug: %+v", list)
	}
	result := mustGet[detailJSON](t, s, "/api/tasks/solo")
	wantDetail(t, result, "result", "tasks/completed/solo-result.md", "Solo text.")
	wantTask(t, result.Task, "solo", "completed", "Solo result", "", "solo-result.md", fixtureTime, false)
	brief := mustGet[detailJSON](t, s, "/api/tasks/idea")
	wantDetail(t, brief, "brief", "tasks/backlog/idea.md", "Idea text.")
	wantTask(t, brief.Task, "idea", "backlog", "idea", "idea.md", "", fixtureTime, false)
	for _, target := range []string{"/api/tasks/solo?view=brief", "/api/tasks/idea?view=result"} {
		if res := request(t, s, http.MethodGet, target, owner); res.status != http.StatusNotFound {
			t.Errorf("GET %s: status %d, body %q", target, res.status, res.body)
		}
	}
}

func TestPocketDuplicateSlug(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "doing/dup.md"), "# First\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "completed/dup.md"), "# Second\n", fixtureTime.Add(-time.Hour))
	s := newTestServer(t, dir)

	if res := request(t, s, http.MethodGet, "/api/tasks/dup", owner); res.status != http.StatusConflict {
		t.Fatalf("duplicate detail: status %d, body %q", res.status, res.body)
	}
	list := mustGet[listJSON](t, s, "/api/tasks")
	if len(list.Tasks) != 2 {
		t.Fatalf("list misses duplicate tasks: %+v", list)
	}
	wantTask(t, list.Tasks[0], "dup", "doing", "First", "dup.md", "", fixtureTime, true)
	wantTask(t, list.Tasks[1], "dup", "completed", "Second", "dup.md", "", fixtureTime.Add(-time.Hour), true)
}

func TestPocketMarkdown(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "completed/parent.md"), "# Parent\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "completed/parent-result.md"), "# Parent result\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/src.md"), strings.Join([]string{
		"# Source",
		"",
		"[parent brief](../completed/parent.md#step-2) [parent result](../completed/parent-result.md)",
		"[outside](../../README.md) [missing](../backlog/missing.md) [home](~/notes.md)",
		"[ext](https://example.com/x) [frag](#local) [js](javascript:alert(1))",
		"",
		"<script>alert(1)</script>",
		"",
		`<img src="https://evil.example/a.png" onerror="alert(1)">`,
		"",
		"![pic alt](https://evil.example/p.png)",
		"",
		"| a | b |",
		"|---|---|",
		"| 1 | 2 |",
	}, "\n"), fixtureTime)
	s := newTestServer(t, dir)

	body := mustGet[detailJSON](t, s, "/api/tasks/src").HTML
	for _, want := range []string{
		`href="/tasks/parent?view=brief#step-2"`,
		`href="/tasks/parent"`,
		`href="https://example.com/x"`,
		`href="#local"`,
		`id="source"`,
		"outside", "missing", "home", "<table>",
		`pic alt (external image: <a href="https://evil.example/p.png" class="external-image">https://evil.example/p.png</a>)`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("rendered Markdown misses %q: %s", want, body)
		}
	}
	for _, bad := range []string{"<script", "<img", "evil.example/a.png", "javascript:", "README.md", "missing.md", "notes.md", "onerror"} {
		if strings.Contains(body, bad) {
			t.Errorf("rendered Markdown contains %q: %s", bad, body)
		}
	}
}

func TestPocketServesOnlyTaskFiles(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "secret.md"), "# Secret\n\nsecret text\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/ok.md"), "# Ok\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/notes.txt"), "notes", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/Bad_Name.md"), "# Bad\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/nested/inner.md"), "# Inner\n", fixtureTime)
	writeFile(t, filepath.Join(dir, "README.md"), "# Readme\n", fixtureTime)
	if err := os.Symlink(filepath.Join(outside, "secret.md"), filepath.Join(dir, "doing/link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "backlog")); err != nil {
		t.Fatal(err)
	}
	s := newTestServer(t, dir)

	list := mustGet[listJSON](t, s, "/api/tasks")
	if len(list.Tasks) != 1 || list.Tasks[0].Slug != "ok" {
		t.Fatalf("list includes files outside the task rules: %+v", list)
	}
	wantSkipped := map[string][]skippedJSON{
		"doing": {
			{Name: "Bad_Name.md", Reason: "name is not lowercase kebab-case"},
			{Name: "link.md", Reason: "not a regular file"},
		},
		"backlog": {{Name: "backlog/", Reason: "not a regular folder"}},
	}
	if !reflect.DeepEqual(list.Skipped, wantSkipped) {
		t.Errorf("skipped = %+v, want %+v", list.Skipped, wantSkipped)
	}
	for _, target := range []string{
		"/api/tasks/link", "/api/tasks/secret", "/api/tasks/inner", "/api/tasks/notes", "/api/tasks/README",
		"/api/tasks/..%2fsecret", "/api/tasks/doing/../ok", "/doing/ok.md", "/static/..%2fviewer_test.go",
		"/api/tasks/ok?view=other", "/api/tasks/ok?view=", "/api/tasks/ok?view=brief&view=result",
		"/api/tasks/ok?view=%zz", "/healthz", "/manifest.webmanifest",
	} {
		res := request(t, s, http.MethodGet, target, owner)
		if res.status != http.StatusNotFound || strings.Contains(res.body, "secret text") {
			t.Errorf("GET %s: status %d, body %q", target, res.status, res.body)
		}
	}
}

func TestPocketEmptyList(t *testing.T) {
	s := newTestServer(t, t.TempDir())
	list := mustGet[listJSON](t, s, "/api/tasks")
	if list.Tasks == nil || len(list.Tasks) != 0 || list.Skipped == nil || len(list.Skipped) != 0 {
		t.Fatalf("empty folder must return an empty tasks array and skipped object: %+v", list)
	}
}

func TestPocketIdentity(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "doing/x.md"), "# Private task\n\nprivate text\n", fixtureTime)
	s := newTestServer(t, dir)

	for _, target := range []string{"/api/tasks", "/api/tasks/x"} {
		for _, logins := range [][]string{nil, {"other@example.com"}, {owner, "other@example.com"}, {owner, owner}, {owner + ", " + owner}, {""}} {
			res := request(t, s, http.MethodGet, target, logins...)
			if res.status != http.StatusForbidden || strings.Contains(res.body, "private text") || strings.Contains(res.body, "Private task") {
				t.Errorf("GET %s as %q: status %d, body %q", target, logins, res.status, res.body)
			}
		}
		res := request(t, s, http.MethodGet, target, owner)
		if res.status != http.StatusOK || res.header.Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("GET %s as owner: status %d, headers %v", target, res.status, res.header)
		}
		res = request(t, s, http.MethodPost, target, owner)
		if res.status != http.StatusMethodNotAllowed || res.header.Get("Allow") != http.MethodGet {
			t.Errorf("POST %s as owner: status %d, headers %v", target, res.status, res.header)
		}
	}
}

func TestPocketStartupConfig(t *testing.T) {
	if _, err := newApp(t.TempDir(), t.TempDir(), ""); err == nil {
		t.Fatal("empty owner accepted")
	}
	if _, err := newApp(filepath.Join(t.TempDir(), "missing"), t.TempDir(), owner); err == nil {
		t.Fatal("missing task folder accepted")
	}
}
