package main

import (
	"bufio"
	"errors"
	"io"
	"io/fs"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"
)

// statuses lists the task folders in display order.
var statuses = []string{"doing", "completed", "backlog"}

var slugRe = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

const resultSuffix = "-result"

// Task is a brief and/or a result with the same slug in one status folder.
type Task struct {
	Slug      string    `json:"slug"`
	Status    string    `json:"status"`
	Title     string    `json:"title"`
	Brief     string    `json:"brief"`  // file name in the status folder; empty when absent
	Result    string    `json:"result"` // file name in the status folder; empty when absent
	Mod       time.Time `json:"modified_at"`
	Duplicate bool      `json:"duplicate"` // the slug exists in more than one status folder
}

// parseName maps a task file name to its slug. ok is false for names that are not task files.
func parseName(name string) (slug string, isResult, ok bool) {
	stem, found := strings.CutSuffix(name, ".md")
	if !found || !slugRe.MatchString(stem) {
		return "", false, false
	}
	if s, cut := strings.CutSuffix(stem, resultSuffix); cut && s != "" {
		return s, true, true
	}
	return stem, false, true
}

// Store reads task files from a confined root on every call; it keeps no cache.
type Store struct {
	root *os.Root
}

// Skipped is a Markdown file (or a status folder) that the tasks API does not show.
type Skipped struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

// Scan is one read of the task folders.
type Scan struct {
	Tasks   []*Task              `json:"tasks"`   // newest first
	Skipped map[string][]Skipped `json:"skipped"` // by status, sorted by name
}

// Scan reads all status folders.
func (s *Store) Scan() (*Scan, error) {
	sc := &Scan{Tasks: []*Task{}, Skipped: map[string][]Skipped{}}
	seen := map[string]int{}
	for _, status := range statuses {
		found, skipped, err := s.scanStatus(status)
		if err != nil {
			return nil, err
		}
		for _, t := range found {
			seen[t.Slug]++
		}
		sc.Tasks = append(sc.Tasks, found...)
		if len(skipped) > 0 {
			sort.Slice(skipped, func(i, j int) bool { return skipped[i].Name < skipped[j].Name })
			sc.Skipped[status] = skipped
		}
	}
	for _, t := range sc.Tasks {
		t.Duplicate = seen[t.Slug] > 1
	}
	sort.SliceStable(sc.Tasks, func(i, j int) bool {
		a, b := sc.Tasks[i], sc.Tasks[j]
		if !a.Mod.Equal(b.Mod) {
			return a.Mod.After(b.Mod)
		}
		return a.Slug < b.Slug
	})
	return sc, nil
}

func (s *Store) scanStatus(status string) ([]*Task, []Skipped, error) {
	info, err := s.root.Lstat(status)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if !info.IsDir() { // also rejects a symlink to a folder
		return nil, []Skipped{{Name: status + "/", Reason: "not a regular folder"}}, nil
	}
	dir, err := s.root.Open(status)
	if err != nil {
		return nil, nil, err
	}
	entries, err := dir.ReadDir(-1)
	dir.Close()
	if err != nil {
		return nil, nil, err
	}

	bySlug := map[string]*Task{}
	var skipped []Skipped
	var briefMod, resultMod = map[string]time.Time{}, map[string]time.Time{}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		if !e.Type().IsRegular() {
			skipped = append(skipped, Skipped{Name: e.Name(), Reason: "not a regular file"})
			continue
		}
		slug, isResult, ok := parseName(e.Name())
		if !ok {
			skipped = append(skipped, Skipped{Name: e.Name(), Reason: "name is not lowercase kebab-case"})
			continue
		}
		fi, err := e.Info()
		if errors.Is(err, fs.ErrNotExist) { // moved during the scan
			continue
		}
		if err != nil {
			return nil, nil, err
		}
		t := bySlug[slug]
		if t == nil {
			t = &Task{Slug: slug, Status: status}
			bySlug[slug] = t
		}
		if isResult {
			t.Result = e.Name()
			resultMod[slug] = fi.ModTime()
		} else {
			t.Brief = e.Name()
			briefMod[slug] = fi.ModTime()
		}
	}

	tasks := make([]*Task, 0, len(bySlug))
	for slug, t := range bySlug {
		if t.Result != "" {
			t.Mod = resultMod[slug]
		} else {
			t.Mod = briefMod[slug]
		}
		t.Title = s.title(t)
		tasks = append(tasks, t)
	}
	return tasks, skipped, nil
}

// title is the first "# " heading of the brief, else of the result, else the slug.
func (s *Store) title(t *Task) string {
	for _, name := range []string{t.Brief, t.Result} {
		if name == "" {
			continue
		}
		if h := s.heading(t.Status + "/" + name); h != "" {
			return h
		}
	}
	return t.Slug
}

func (s *Store) heading(name string) string {
	f, err := s.root.Open(name)
	if err != nil {
		return ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if h, ok := strings.CutPrefix(sc.Text(), "# "); ok {
			return strings.TrimSpace(h)
		}
	}
	return ""
}

// Read returns the content of one regular task file.
func (s *Store) Read(status, name string) ([]byte, error) {
	p := status + "/" + name
	info, err := s.root.Lstat(p)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fs.ErrNotExist
	}
	f, err := s.root.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}
