package controller

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/lifecycle"
)

type memoryJournal struct{ data json.RawMessage }

func (j *memoryJournal) LoadHandoff() (json.RawMessage, error) { return j.data, nil }
func (j *memoryJournal) SaveHandoff(value any) error {
	data, err := json.Marshal(value)
	if err == nil {
		j.data = data
	}
	return err
}
func (j *memoryJournal) ClearHandoff() error { j.data = nil; return nil }

func TestDurableReplacementFence(t *testing.T) {
	journal := &memoryJournal{}
	queue := newReplacementQueue(journal)
	first := replacementItem{
		Workspace: "workspace-1", PodName: "pod-1", PodUID: "uid-1", Reason: "SandboxUpdated",
		Identity: lifecycle.Identity{WorkspaceKey: lifecycle.WorkspaceKey("Paseo workspace"),
			LaunchID: "8aa49f2f-5cd9-4c30-94c8-eebcb0228482", PodUID: "4ee05cf3-40c3-4628-9d6c-7a69fc326469"},
	}
	second := replacementItem{Workspace: "workspace-2", PodName: "pod-2", PodUID: "uid-2", Reason: "SandboxUpdated"}
	queue.enqueue(first)
	state, _, err := queue.run("", nil, func(item replacementItem, started bool, begin func() error) (replacementResult, error) {
		if item != first || started {
			t.Fatalf("unexpected first handoff %+v, started = %t", item, started)
		}
		return replacementResult{pending: true}, begin()
	})
	if state != replacementProcessed || err != nil {
		t.Fatalf("first run = %s, %v", state, err)
	}

	queue = newReplacementQueue(journal)
	queue.enqueue(second)
	release := func(item replacementItem, started bool, _ func() error) (replacementResult, error) {
		if item != first || !started {
			t.Fatalf("unexpected resumed handoff %+v, started = %t", item, started)
		}
		return replacementResult{}, nil
	}
	if state, _, err := queue.run(second.Workspace, nil, release); state != replacementBusy || err != nil {
		t.Fatalf("second launch should wait for durable handoff: %s, %v", state, err)
	}
	if state, _, err := queue.run("", nil, release); state != replacementProcessed || err != nil {
		t.Fatalf("resumed run = %s, %v", state, err)
	}
	if len(journal.data) != 0 || !queue.has(second.Workspace) {
		t.Fatal("resumed handoff did not preserve the next request")
	}
}

func TestCrashLoopAfterFailedReplacement(t *testing.T) {
	now := time.Now()
	tracker := newCrashTracker(func() time.Time { return now })
	first := Failure{Reason: "OOMKilled", Container: "main", Limit: "2Gi"}
	if !tracker.died("workspace", "old", first) || tracker.replaced("workspace") == nil {
		t.Fatal("first crash was not replaced")
	}
	now = now.Add(time.Minute)
	if tracker.died("workspace", "replacement", first) || tracker.last("workspace").Replaced ||
		tracker.loopMessage("workspace", "replacement") == "" {
		t.Fatal("replacement crash did not activate loop guard")
	}
	tracker.clear("workspace")
	tracker.replacing("workspace", "updated", Failure{Reason: "SandboxUpdated"})
	tracker.replaced("workspace")
	if !tracker.died("workspace", "fresh", first) {
		t.Fatal("release replacement should not count as a crash")
	}
}
