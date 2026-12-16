package main

import (
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"syscall"
)

// imagePrefix is the route for image files in the task tree, by path relative to the tasks root.
const imagePrefix = "/api/task-images/"

var imageTypes = map[string]string{
	".gif":  "image/gif",
	".jpeg": "image/jpeg",
	".jpg":  "image/jpeg",
	".png":  "image/png",
	".svg":  "image/svg+xml",
	".webp": "image/webp",
}

// An SVG opened on its own is a document: let it draw, but never run scripts or load anything.
const imageCSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"

// imageType returns the content type of a clean, relative path to an image file, or false.
// Hidden segments, including "..", are refused.
func imageType(p string) (string, bool) {
	if p == "" || path.Clean(p) != p || strings.HasPrefix(p, "/") {
		return "", false
	}
	for _, segment := range strings.Split(p, "/") {
		if strings.HasPrefix(segment, ".") {
			return "", false
		}
	}
	contentType, ok := imageTypes[strings.ToLower(path.Ext(p))]
	return contentType, ok
}

func imageURL(p string) string {
	segments := strings.Split(p, "/")
	for i, segment := range segments {
		segments[i] = url.PathEscape(segment)
	}
	return imagePrefix + strings.Join(segments, "/")
}

// OpenImage opens a regular file under the tasks root. The root refuses paths and symlinks
// that lead outside it.
func (s *Store) OpenImage(p string) (*os.File, int64, error) {
	f, err := s.root.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = fs.ErrNotExist
	}
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, info.Size(), nil
}

func (a *app) image(w http.ResponseWriter, p string) {
	contentType, ok := imageType(p)
	if !ok {
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	f, size, err := a.store.OpenImage(p)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			log.Printf("open task image: %v", err)
		}
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	defer f.Close()
	// Raster files must match their extension; SVG has no reliable signature and relies on imageCSP.
	head := make([]byte, 512)
	n, err := io.ReadFull(f, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		serverError(w, err)
		return
	}
	head = head[:n]
	if contentType != "image/svg+xml" && http.DetectContentType(head) != contentType {
		writeError(w, http.StatusNotFound, "Not Found")
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Content-Security-Policy", imageCSP)
	if _, err := w.Write(head); err == nil {
		_, err = io.Copy(w, f)
		if err != nil {
			log.Printf("write task image: %v", err)
		}
	}
}
