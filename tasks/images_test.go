package main

import (
	"bytes"
	"image"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pngBytes(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 2, 1))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPocketTaskImages(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	pic := pngBytes(t)
	svg := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script>alert(1)</script></svg>`
	writeFile(t, filepath.Join(dir, "doing/images/chart.png"), string(pic), fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/images/drawing.svg"), svg, fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/images/fake.png"), "not an image", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/images/notes.txt"), "notes", fixtureTime)
	writeFile(t, filepath.Join(dir, "doing/.hidden.png"), string(pic), fixtureTime)
	writeFile(t, filepath.Join(dir, "completed/old.png"), string(pic), fixtureTime)
	writeFile(t, filepath.Join(outside, "secret.png"), string(pic), fixtureTime)
	for link, target := range map[string]string{
		"doing/images/out.png":   filepath.Join(outside, "secret.png"),
		"doing/outdir":           outside,
		"doing/images/alias.png": "chart.png",
	} {
		if err := os.Symlink(target, filepath.Join(dir, link)); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, filepath.Join(dir, "doing/pics.md"), strings.Join([]string{
		"# Pictures",
		"",
		"![chart](images/chart.png) ![old](../completed/old.png) ![spaced](images/my%20chart.png)",
		"![escape](../../secret.png) ![text](images/notes.txt) ![absolute](/etc/x.png) ![data](data:image/png;base64,AA==)",
		"[![linked](images/chart.png)](https://example.com/page)",
	}, "\n"), fixtureTime)
	s := newTestServer(t, dir)

	t.Run("Markdown embeds only task images", func(t *testing.T) {
		body := mustGet[detailJSON](t, s, "/api/tasks/pics").HTML
		for _, want := range []string{
			`<a href="/api/task-images/doing/images/chart.png" class="task-image"><img src="/api/task-images/doing/images/chart.png" alt="chart" loading="lazy"></a>`,
			`<a href="/api/task-images/completed/old.png" class="task-image"><img src="/api/task-images/completed/old.png" alt="old"`,
			`src="/api/task-images/doing/images/my%20chart.png"`,
			`<a href="https://example.com/page"><img src="/api/task-images/doing/images/chart.png" alt="linked"`,
			"escape", "text", "absolute", "data",
		} {
			if !strings.Contains(body, want) {
				t.Errorf("rendered Markdown misses %q: %s", want, body)
			}
		}
		for _, bad := range []string{"secret.png", "notes.txt", "/etc/x.png", "data:"} {
			if strings.Contains(body, bad) {
				t.Errorf("rendered Markdown contains %q: %s", bad, body)
			}
		}
	})

	for target, want := range map[string]struct{ contentType, body string }{
		"/api/task-images/doing/images/chart.png":   {"image/png", string(pic)},
		"/api/task-images/completed/old.png":        {"image/png", string(pic)},
		"/api/task-images/doing/images/alias.png":   {"image/png", string(pic)},
		"/api/task-images/doing/images/drawing.svg": {"image/svg+xml", svg},
	} {
		t.Run("serve "+target, func(t *testing.T) {
			res := request(t, s, http.MethodGet, target, owner)
			if res.status != http.StatusOK || res.header.Get("Content-Type") != want.contentType || res.body != want.body {
				t.Errorf("GET %s: status %d, type %q, body %q", target, res.status, res.header.Get("Content-Type"), res.body)
			}
			if csp := res.header.Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") || !strings.Contains(csp, "default-src 'none'") {
				t.Errorf("GET %s: Content-Security-Policy = %q", target, csp)
			}
		})
	}

	for _, target := range []string{
		"/api/task-images/doing/images/missing.png",
		"/api/task-images/doing/images/notes.txt",
		"/api/task-images/doing/images/fake.png",
		"/api/task-images/doing/pics.md",
		"/api/task-images/doing/.hidden.png",
		"/api/task-images/doing/images/out.png",
		"/api/task-images/doing/outdir/secret.png",
		"/api/task-images/../secret.png",
		"/api/task-images/doing/../../secret.png",
		"/api/task-images/doing/..%2f..%2fsecret.png",
		"/api/task-images//etc/passwd.png",
		"/api/task-images/",
	} {
		t.Run("reject "+target, func(t *testing.T) {
			res := request(t, s, http.MethodGet, target, owner)
			if res.status != http.StatusNotFound || strings.Contains(res.body, "PNG") {
				t.Errorf("GET %s: status %d, body %q", target, res.status, res.body)
			}
		})
	}
	t.Run("only owner can read images", func(t *testing.T) {
		if res := request(t, s, http.MethodGet, "/api/task-images/doing/images/chart.png"); res.status != http.StatusForbidden {
			t.Errorf("GET image without owner: status %d", res.status)
		}
	})
}
