package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	maxUploadBytes = 10 << 20
	uploadLifetime = 7 * 24 * time.Hour
)

var uploadTypes = map[string]string{
	"image/png":  ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
}
var uploadIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

var errInvalidUploadID = errors.New("invalid upload ID")

type uploadStore struct {
	dir  string
	root *os.Root
}

func openUploads(path string) (*uploadStore, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err := ensurePrivateDir(absolute); err != nil {
		return nil, err
	}
	real, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, err
	}
	if strings.ContainsAny(real, "\t\n") || hasPromptControl(real) {
		return nil, errors.New("uploads directory contains control characters")
	}
	root, err := os.OpenRoot(real)
	if err != nil {
		return nil, err
	}
	return &uploadStore{dir: real, root: root}, nil
}

func (s *uploadStore) resolve(id string) (string, error) {
	if !uploadIDPattern.MatchString(id) {
		return "", errInvalidUploadID
	}
	for _, ext := range uploadTypes {
		name := id + ext
		info, err := s.root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		if info.Mode().IsRegular() {
			return filepath.Join(s.dir, name), nil
		}
	}
	return "", fs.ErrNotExist
}

func (s *uploadStore) expire(now time.Time) error {
	dir, err := s.root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	cutoff := now.Add(-uploadLifetime)
	for {
		names, err := dir.Readdirnames(128)
		if err != nil && err != io.EOF {
			return err
		}
		for _, name := range names {
			ext := filepath.Ext(name)
			if !uploadIDPattern.MatchString(strings.TrimSuffix(name, ext)) || !isUploadExt(ext) {
				continue
			}
			info, err := s.root.Lstat(name)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			if info.Mode().IsRegular() && info.ModTime().Before(cutoff) {
				if err := s.root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
					return err
				}
			}
		}
		if err == io.EOF {
			return nil
		}
	}
}

func isUploadExt(ext string) bool {
	for _, allowed := range uploadTypes {
		if ext == allowed {
			return true
		}
	}
	return false
}

func (s *uploadStore) expireDaily(ctx context.Context) {
	ticker := time.NewTicker(24 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := s.expire(time.Now()); err != nil {
				log.Printf("expire uploads: %v", err)
			}
		}
	}
}

func (a *app) upload(w http.ResponseWriter, r *http.Request, mediaType string) {
	ext, ok := uploadTypes[mediaType]
	if !ok {
		writeError(w, http.StatusUnsupportedMediaType, "Expected image/png, image/jpeg, or image/webp")
		return
	}
	if r.ContentLength > maxUploadBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "Image exceeds 10 MiB")
		return
	}
	body := http.MaxBytesReader(w, r.Body, maxUploadBytes)
	defer body.Close()
	var prefix [512]byte // DetectContentType examines at most 512 bytes.
	n, err := io.ReadFull(body, prefix[:])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		writeError(w, http.StatusBadRequest, "Could not read image")
		return
	}
	if http.DetectContentType(prefix[:n]) != mediaType {
		writeError(w, http.StatusBadRequest, "Image bytes do not match Content-Type")
		return
	}

	var random [16]byte
	rand.Read(random[:])
	id := hex.EncodeToString(random[:])
	name := id + ext
	file, err := a.uploads.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not store image")
		return
	}
	// The randomly named file ID is not returned until the full body is stored.
	payload := io.MultiReader(bytes.NewReader(prefix[:n]), body)
	_, err = io.Copy(file, payload)
	err = errors.Join(err, file.Close())
	if err != nil {
		a.uploads.root.Remove(name)
	}
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "Image exceeds 10 MiB")
	case err != nil:
		writeError(w, http.StatusServiceUnavailable, "Could not store image")
	default:
		writeJSON(w, http.StatusCreated, struct {
			UploadID string `json:"upload_id"`
		}{id})
	}
}
