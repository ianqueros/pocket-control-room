package main

import (
	"bufio"
	"bytes"
	"context"
	"io/fs"
	"os"
	"strconv"
	"syscall"
)

type sudoProcess struct {
	pid     uint32
	started uint64
}

func sudoName(name string) bool {
	return name == "sudo" || name == "sudo-rs"
}

func (a *app) foregroundSudo(ctx context.Context, paneID string) (sudoProcess, error) {
	info, err := a.herdr.processInfo(ctx, paneID)
	if err != nil {
		return sudoProcess{}, err
	}
	if info.ForegroundGroup == 0 {
		return sudoProcess{}, nil
	}
	for _, process := range info.Processes {
		if process.PID != 0 && sudoName(process.Name) {
			if started, ok := checkSudoProcess(process.PID, info.ForegroundGroup, a.rootOwner); ok {
				return sudoProcess{pid: process.PID, started: started}, nil
			}
		}
	}
	return sudoProcess{}, nil
}

func procPath(pid uint32) string {
	return "/proc/" + strconv.FormatUint(uint64(pid), 10)
}

func checkSudoProcess(pid, foreground uint32, rootOwner func(*os.Root) bool) (uint64, bool) {
	// Pin the proc directory so the credentials and start time describe the same process.
	proc, err := os.OpenRoot(procPath(pid))
	if err != nil {
		return 0, false
	}
	defer proc.Close()
	if !rootOwner(proc) {
		return 0, false
	}
	stat, err := fs.ReadFile(proc.FS(), "stat")
	if err != nil {
		return 0, false
	}
	open, close := bytes.IndexByte(stat, '('), bytes.LastIndexByte(stat, ')')
	if open < 0 || close <= open || !sudoName(string(stat[open+1:close])) {
		return 0, false
	}
	// Fields after (comm) start at field 3: state, ppid, pgrp, session, tty_nr, tpgid.
	fields := bytes.Fields(stat[close+1:])
	group := strconv.FormatUint(uint64(foreground), 10)
	if len(fields) <= 19 || string(fields[2]) != group || string(fields[5]) != group || string(fields[0]) == "Z" {
		return 0, false
	}
	started, err := strconv.ParseUint(string(fields[19]), 10, 64) // Field 22, starttime.
	return started, err == nil
}

func rootOwnedProcess(proc *os.Root) bool {
	info, err := proc.Stat(".")
	if err != nil || info.Sys().(*syscall.Stat_t).Uid != 0 {
		return false
	}
	// Linux can report root ownership on a non-dumpable process's proc directory
	// even when the process is unprivileged. Verify its kernel-reported effective UID too.
	status, err := proc.Open("status")
	if err != nil {
		return false
	}
	defer status.Close()
	scan := bufio.NewScanner(status)
	for scan.Scan() {
		if uids, ok := bytes.CutPrefix(scan.Bytes(), []byte("Uid:")); ok {
			fields := bytes.Fields(uids) // Real, effective, saved-set, filesystem.
			return len(fields) == 4 && bytes.Equal(fields[1], []byte("0"))
		}
	}
	return false
}
