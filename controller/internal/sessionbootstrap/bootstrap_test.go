package sessionbootstrap

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPrepareMigratesDrainedClaimAndRetries(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"workspaces", "slots", "bindings"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "workspaces", "session"), []byte("transcript"), 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := Prepare(root, os.Geteuid(), os.Getegid()); err != nil {
			t.Fatal(err)
		}
	}
	data, err := os.ReadFile(filepath.Join(root, "data", "workspaces", "session"))
	if err != nil || string(data) != "transcript" {
		t.Fatalf("migrated transcript %q, %v", data, err)
	}
	info, err := os.Stat(filepath.Join(root, "data"))
	if err != nil || info.Mode()&os.ModeSetgid == 0 || info.Mode().Perm() != 0700 {
		t.Fatalf("unexpected data layout: %v, %v", info, err)
	}
}

func TestPrepareRefusesLiveLegacyWriterAndExistingDestination(t *testing.T) {
	root := t.TempDir()
	slots := filepath.Join(root, "slots")
	if err := os.Mkdir(slots, 0700); err != nil {
		t.Fatal(err)
	}
	live := filepath.Join(slots, ".live")
	if err := os.WriteFile(live, []byte("writer"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Prepare(root, os.Geteuid(), os.Getegid()); err == nil {
		t.Fatal("migrated active writer")
	}
	if _, err := os.Stat(filepath.Join(root, "data")); !os.IsNotExist(err) {
		t.Fatalf("wrote data during live migration: %v", err)
	}
	if err := os.Remove(live); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "data", "slots"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := Prepare(root, os.Geteuid(), os.Getegid()); err == nil {
		t.Fatal("overwrote an existing destination")
	}
	if _, err := os.Stat(slots); err != nil {
		t.Fatal(err)
	}
}
