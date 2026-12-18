// Command pocket-agents serves omp history, prompts, and password entry over a private Unix socket.
package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

type config struct {
	owner, socket, herdrSocket, sessions string
	uploads, keyHash, editors            string
	rootOwner                            func(*os.Root) bool
}

func main() {
	if err := runCommand(os.Args[1:], os.Stdout); err != nil {
		log.Fatal(err)
	}
}

func runCommand(args []string, stdout io.Writer) error {
	generate := len(args) == 1 && args[0] == "new-key"
	if len(args) != 0 && !generate {
		return errors.New("usage: pocket-agents [new-key]")
	}
	keyHash := os.Getenv("POCKET_AGENTS_KEY_HASH")
	var home string
	if !generate || keyHash == "" {
		var err error
		home, err = os.UserHomeDir()
		if err != nil {
			return err
		}
	}
	if keyHash == "" {
		keyHash = filepath.Join(home, ".config/pocket-agents/key-hash")
	}
	if generate {
		return newKey(keyHash, stdout)
	}
	state := filepath.Join(home, ".local/state/pocket-agents")
	cfg := config{
		owner:       os.Getenv("POCKET_OWNER_LOGIN"),
		socket:      os.Getenv("POCKET_AGENTS_SOCKET"),
		herdrSocket: filepath.Join(home, ".config/herdr/herdr.sock"),
		sessions:    filepath.Join(home, ".omp/agent/sessions"),
		uploads:     os.Getenv("POCKET_AGENTS_UPLOADS_DIR"),
		keyHash:     keyHash,
		editors:     filepath.Join(state, "editors"),
	}
	if cfg.socket == "" {
		cfg.socket = filepath.Join(state, "agents.sock")
	}
	if cfg.uploads == "" {
		cfg.uploads = filepath.Join(state, "uploads")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return run(ctx, cfg)
}

func run(ctx context.Context, cfg config) error {
	if cfg.owner == "" {
		return errors.New("POCKET_OWNER_LOGIN must be set")
	}
	if _, err := readKeyHash(cfg.keyHash); err != nil {
		return fmt.Errorf("read agents key hash: %w", err)
	}
	herdr := herdrClient{path: cfg.herdrSocket}
	if err := herdr.check(ctx); err != nil {
		return fmt.Errorf("check herdr protocol: %w", err)
	}
	history, err := openHistory(cfg.sessions)
	if err != nil {
		return fmt.Errorf("open omp sessions directory: %w", err)
	}
	defer history.root.Close()
	uploads, err := openUploads(cfg.uploads)
	if err != nil {
		return fmt.Errorf("open uploads directory: %w", err)
	}
	defer uploads.root.Close()
	if err := uploads.expire(time.Now()); err != nil {
		return fmt.Errorf("expire uploads: %w", err)
	}
	listener, err := listenPrivate(cfg.socket)
	if err != nil {
		return fmt.Errorf("listen on agents socket: %w", err)
	}
	defer listener.Close()

	expiryCtx, cancelExpiry := context.WithCancel(ctx)
	expiryDone := make(chan struct{})
	go func() {
		defer close(expiryDone)
		uploads.expireDaily(expiryCtx)
	}()
	defer func() {
		cancelExpiry()
		<-expiryDone
	}()

	rootOwner := cfg.rootOwner
	if rootOwner == nil {
		rootOwner = rootOwnedProcess
	}
	service := &app{owner: cfg.owner, keyHash: cfg.keyHash, herdr: herdr, history: history, uploads: uploads, editors: editorClient{dir: cfg.editors}, rootOwner: rootOwner}
	rand.Read(service.passwordKey[:])
	srv := &http.Server{
		Handler:                      service.handler(),
		DisableGeneralOptionsHandler: true,
		ReadHeaderTimeout:            5 * time.Second,
		ReadTimeout:                  time.Minute,
		WriteTimeout:                 time.Minute,
		IdleTimeout:                  time.Minute,
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			srv.Close()
			return err
		}
		return nil
	}
}

func listenPrivate(path string) (*net.UnixListener, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dir := filepath.Dir(path)
	if err := ensurePrivateDir(dir); err != nil {
		return nil, err
	}

	// Serialize stale-socket recovery and bind across service starts.
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("socket path is occupied by a non-socket")
		}
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			conn.Close()
			return nil, errors.New("socket is already accepting connections")
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}

	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}

func ensurePrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm() != 0o700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("directory must be owned by this user and have mode 0700")
	}
	return nil
}
