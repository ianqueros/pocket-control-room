// Command pocket-tasks serves agent task records and the deployed files manifest as read-only JSON.
package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type app struct {
	store        Store
	owner        string
	manifestPath string
}

func newApp(tasksDir, manifestDir, owner string) (*app, error) {
	if owner == "" {
		return nil, errors.New("POCKET_OWNER_LOGIN is empty: set it to the Tailscale login allowed to read tasks")
	}
	root, err := os.OpenRoot(tasksDir)
	if err != nil {
		return nil, fmt.Errorf("open task folder: %w", err)
	}
	return &app{store: Store{root: root}, owner: owner, manifestPath: filepath.Join(manifestDir, "manifest.json")}, nil
}

func (a *app) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	logins := r.Header.Values("Tailscale-User-Login")
	if len(logins) != 1 || subtle.ConstantTimeCompare([]byte(logins[0]), []byte(a.owner)) != 1 {
		writeError(w, http.StatusForbidden, "Forbidden")
		return
	}

	isManifest := r.URL.Path == "/internal/deployed-files/manifest"
	imagePath, isImage := strings.CutPrefix(r.URL.Path, imagePrefix)
	const tasksPath = "/api/tasks"
	slug, detail := strings.CutPrefix(r.URL.Path, tasksPath+"/")
	if !isManifest && !isImage && r.URL.Path != tasksPath && (!detail || !slugRe.MatchString(slug)) {
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "Method Not Allowed")
		return
	}
	if isImage {
		a.image(w, imagePath)
		return
	}
	if isManifest {
		a.manifest(w)
		return
	}
	if detail {
		a.task(w, r, slug)
		return
	}
	a.list(w)
}

func (a *app) manifest(w http.ResponseWriter) {
	data, err := readManifest(a.manifestPath)
	if err != nil {
		log.Printf("read deployed files manifest: %v", err)
		writeError(w, http.StatusServiceUnavailable, "Manifest unavailable")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if _, err := w.Write(data); err != nil {
		log.Printf("write response: %v", err)
	}
}

func readManifest(path string) ([]byte, error) {
	// Open the current file on every request. Refuse symlinks and don't block on
	// a non-regular file (e.g. a FIFO) before we can check its type.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("manifest is not a regular file")
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, err
	}
	body := bytes.TrimSpace(data)
	if len(body) == 0 || body[0] != '{' || !json.Valid(data) {
		return nil, errors.New("manifest is not a JSON object")
	}
	return data, nil
}

func (a *app) list(w http.ResponseWriter) {
	scan, err := a.store.Scan()
	if err != nil {
		serverError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, scan)
}

type taskDetail struct {
	Task *Task  `json:"task"`
	View string `json:"view"`
	Path string `json:"path"`
	HTML string `json:"html"`
}

func (a *app) task(w http.ResponseWriter, r *http.Request, slug string) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	views := query["view"]
	var view string
	if len(views) == 1 {
		view = views[0]
	}
	if err != nil || (len(views) > 0 && view != "brief" && view != "result") {
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	scan, err := a.store.Scan()
	if err != nil {
		serverError(w, err)
		return
	}
	bySlug := map[string][]*Task{}
	for _, t := range scan.Tasks {
		bySlug[t.Slug] = append(bySlug[t.Slug], t)
	}
	matches := bySlug[slug]
	switch len(matches) {
	case 0:
		writeError(w, http.StatusNotFound, "Not Found")
		return
	case 1:
	default:
		writeError(w, http.StatusConflict, "Task exists in more than one folder")
		return
	}
	a.renderTask(w, matches[0], view, bySlug)
}

func (a *app) renderTask(w http.ResponseWriter, t *Task, view string, bySlug map[string][]*Task) {
	if view == "" {
		view = "result"
		if t.Result == "" {
			view = "brief"
		}
	}
	name := t.Result
	if view == "brief" {
		name = t.Brief
	}
	if name == "" {
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	src, err := a.store.Read(t.Status, name)
	if errors.Is(err, fs.ErrNotExist) {
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	if err != nil {
		serverError(w, err)
		return
	}
	content, err := renderMarkdown(src, &linkResolver{status: t.Status, bySlug: bySlug})
	if err != nil {
		serverError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, taskDetail{
		Task: t,
		View: view,
		Path: "tasks/" + t.Status + "/" + name,
		HTML: content,
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("write response: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, struct {
		Error string `json:"error"`
	}{message})
}

func serverError(w http.ResponseWriter, err error) {
	log.Print(err)
	writeError(w, http.StatusInternalServerError, "Internal Server Error")
}

func main() {
	tasksDir := os.Getenv("POCKET_TASKS_DIR")
	if tasksDir == "" {
		tasksDir = "/data/tasks"
	}
	manifestDir := os.Getenv("POCKET_MANIFEST_DIR")
	if manifestDir == "" {
		manifestDir = "/data/hosts"
	}
	addr := os.Getenv("POCKET_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	a, err := newApp(tasksDir, manifestDir, os.Getenv("POCKET_OWNER_LOGIN"))
	if err != nil {
		log.Fatal(err)
	}
	defer a.store.root.Close()

	srv := &http.Server{
		Addr:              addr,
		Handler:           a,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			log.Printf("shutdown: %v", err)
		}
	}()
	log.Printf("serving %s on %s", tasksDir, addr)
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-done
}
