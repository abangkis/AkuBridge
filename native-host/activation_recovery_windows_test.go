//go:build windows

package main

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestSwapRecoveryWaitsForBriefRollbackFileLock(t *testing.T) {
	f, r := handoffFixture(t)
	path := filepath.Join(f.root, "rollback.json")
	prior := f.active
	prior.Version = "0.7.1"
	f.active.RollbackVersion = &prior.Version
	writeJSONFile(t, filepath.Join(f.root, "current.json"), f.active)
	writeJSONFile(t, path, prior)
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	released := make(chan error, 1)
	attempt := failSwap(t, f, "current.json", func() {
		// A concurrent reader can temporarily deny replacement on Windows.
		file, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE,
			nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
		if err != nil {
			t.Fatal(err)
		}
		time.AfterFunc(40*time.Millisecond, func() { released <- syscall.CloseHandle(file) })
	})
	if err := <-released; err != nil {
		t.Fatal(err)
	}
	if !metadataMatches(path, prior) || r.running != f.active.Version || len(r.starts) != 1 || attempt.Code != "internal_error" {
		t.Fatalf("attempt=%+v runtime=%+v", attempt, r)
	}
}
