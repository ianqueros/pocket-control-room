package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func validBearer(headers []string, path string) bool {
	if len(headers) != 1 {
		return false
	}
	scheme, token, ok := strings.Cut(headers[0], " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return false
	}
	token = strings.TrimLeft(token, " ")
	// Bearer credentials use the token68 alphabet, with padding only at the end.
	value := strings.TrimRight(token, "=")
	if value == "" {
		return false
	}
	for i := range len(value) {
		c := value[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("-._~+/", rune(c))) {
			return false
		}
	}

	// Open by name on each request so an atomic rotation takes effect immediately.
	want, err := readKeyHash(path)
	if err != nil {
		return false
	}
	got := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(got[:], want[:]) == 1
}

// Pin the private directory before opening any entries relative to it.
func openKeyDir(dir string) (int, error) {
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	var info syscall.Stat_t
	err = syscall.Fstat(fd, &info)
	if err == nil && (info.Mode&0o7777 != 0o700 || info.Uid != uint32(os.Geteuid())) {
		err = errors.New("key hash directory must be owned by this user and have mode 0700")
	}
	if err != nil {
		syscall.Close(fd)
		return -1, err
	}
	return fd, nil
}

func readKeyHash(path string) ([sha256.Size]byte, error) {
	var digest [sha256.Size]byte
	dir, err := openKeyDir(filepath.Dir(path))
	if err != nil {
		return digest, err
	}
	defer syscall.Close(dir)
	fd, err := syscall.Openat(dir, filepath.Base(path), syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return digest, err
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		return digest, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG || info.Mode&0o077 != 0 || info.Uid != uint32(os.Geteuid()) {
		return digest, errors.New("key hash must be a regular file owned by this user with no group or other permissions")
	}

	const hexSize = sha256.Size * 2
	var line [hexSize + 2]byte // Space for one newline and detection of extra bytes.
	n, err := io.ReadFull(file, line[:])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return digest, err
	}
	if n != hexSize && (n != hexSize+1 || line[hexSize] != '\n') {
		return digest, errors.New("key hash must contain one SHA-256 hex digest")
	}
	if _, err := hex.Decode(digest[:], line[:hexSize]); err != nil {
		return digest, errors.New("key hash must contain one SHA-256 hex digest")
	}
	return digest, nil
}

func newKey(path string, stdout io.Writer) error {
	var random [32]byte
	rand.Read(random[:])
	key := base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding).EncodeToString(random[:])
	if err := replaceKeyHash(path, sha256.Sum256([]byte(key))); err != nil {
		return fmt.Errorf("write agents key hash: %w", err)
	}
	_, err := fmt.Fprintln(stdout, key)
	return err
}

func replaceKeyHash(path string, digest [sha256.Size]byte) error {
	parent := filepath.Dir(path)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return err
	}
	dir, err := openKeyDir(parent)
	if err != nil {
		return err
	}
	defer syscall.Close(dir)

	tmp := ".key-hash-" + rand.Text()
	fd, err := syscall.Openat(dir, tmp, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return err
	}
	defer syscall.Unlinkat(dir, tmp)
	file := os.NewFile(uintptr(fd), tmp)
	defer file.Close()
	// Set the exact file mode even when a restrictive umask removed owner bits.
	if err := file.Chmod(0o600); err != nil {
		return err
	}
	var line [sha256.Size*2 + 1]byte
	line[hex.Encode(line[:], digest[:])] = '\n'
	if _, err := file.Write(line[:]); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	// Rename replaces the directory entry itself without following a destination symlink.
	return syscall.Renameat(dir, tmp, dir, filepath.Base(path))
}
