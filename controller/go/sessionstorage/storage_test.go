package sessionstorage

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

const (
	firstPod  = "sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	secondPod = "sbx-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	workspace = "sbx-cccccccccccccccccccccccccccccccc"
)

func testStore(t *testing.T) (*Store, string) {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, os.ModeSetgid|0700); err != nil {
		t.Fatal(err)
	}
	s, err := Open(root, uint32(os.Getuid()), uint32(os.Getgid()), SyncDirectory)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Initialize(); err != nil {
		t.Fatal(err)
	}
	return s, root
}

func TestSessionSurvivesWriterReplacement(t *testing.T) {
	s, root := testStore(t)
	mappings := []Mapping{
		{Harness: "claude", ConfigDir: "/home/paseo/.claude", Directory: "projects"},
		{Harness: "codex", ConfigDir: "/home/paseo/.codex", Directory: "sessions"},
	}
	for _, pod := range []string{firstPod, secondPod} {
		if err := s.PrepareSlot(pod); err != nil {
			t.Fatal(err)
		}
		s.Created(pod)
	}
	if err := s.Activate(firstPod, workspace, mappings); err != nil {
		t.Fatal(err)
	}
	transcript := filepath.Join("claude", "projects", "session.jsonl")
	state := []byte("{\"session\":\"existing\"}\n")
	if err := os.WriteFile(filepath.Join(root, "slots", firstPod, workspace, transcript), state, 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.Activate(secondPod, workspace, mappings); !errors.Is(err, ErrBound) {
		t.Fatalf("second writer should be blocked, got %v", err)
	}
	orphans, err := s.UnboundOrphans(nil)
	if err != nil || !reflect.DeepEqual(orphans, []string{secondPod}) {
		t.Fatalf("orphan collection included bound writer: %v, %v", orphans, err)
	}
	if err := s.Retire(firstPod, workspace); err != nil {
		t.Fatal(err)
	}
	if err := s.Retire(firstPod, workspace); err != nil {
		t.Fatalf("retirement retry: %v", err)
	}
	if err := s.Activate(secondPod, workspace, mappings); err != nil {
		t.Fatal(err)
	}
	if err := s.Activate(secondPod, workspace, mappings); err != nil {
		t.Fatalf("activation retry: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(root, "slots", secondPod, workspace, transcript))
	if err != nil || string(got) != string(state) {
		t.Fatalf("persisted transcript = %q, %v", got, err)
	}
}

func TestResumeAfterBindingBeforeMove(t *testing.T) {
	s, root := testStore(t)
	if err := s.PrepareSlot(firstPod); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(firstPod, filepath.Join(root, "bindings", workspace)); err != nil {
		t.Fatal(err)
	}
	if err := s.Activate(firstPod, workspace, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "slots", firstPod, workspace)); err != nil {
		t.Fatal(err)
	}
}

func TestRollingRecordCompatibility(t *testing.T) {
	s, _ := testStore(t)
	record := json.RawMessage(`{"name":"first","phase":"retiring"}`)
	if err := s.SaveHandoff(record); err != nil {
		t.Fatal(err)
	}
	got, err := s.LoadHandoff()
	if err != nil || string(got) != string(record) {
		t.Fatalf("record = %s, %v", got, err)
	}
	for range 2 {
		if err := s.ClearHandoff(); err != nil {
			t.Fatal(err)
		}
	}
	got, err = s.LoadHandoff()
	if err != nil || got != nil {
		t.Fatalf("cleared record = %s, %v", got, err)
	}
}

func TestMountSyncMode(t *testing.T) {
	const mount = "7 1 0:10 /export /sessions rw - nfs4 server:/export "
	for _, options := range []string{"rw,soft", "rw,softerr"} {
		if _, err := MountSyncMode(mount+options, Root, true); err == nil {
			t.Errorf("allowed unsafe NFS options %q", options)
		}
	}
	if got, err := MountSyncMode(mount+"rw,hard", Root, true); err != nil || got != SyncNFSExport {
		t.Fatalf("mode = %q, %v", got, err)
	}
	if _, err := MountSyncMode(mount+"rw,hard", "/session", false); err == nil {
		t.Fatal("allowed missing exact mount")
	}
}
