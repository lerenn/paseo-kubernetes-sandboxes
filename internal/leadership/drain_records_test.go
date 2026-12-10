package leadership

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"testing"
	"time"
)

type fakeDrainClient struct {
	fakeClient
	records map[string]*Lease
}

func (f *fakeDrainClient) Lease(ctx context.Context, name string) (*Lease, error) {
	if name == "controller" {
		return f.fakeClient.Lease(ctx, name)
	}
	if record := f.records[name]; record != nil {
		return copiedLease(record, name), nil
	}
	return nil, nil
}

func (f *fakeDrainClient) WriteLease(ctx context.Context, lease *Lease, create bool) (*Lease, error) {
	if lease.Metadata.Name == "controller" {
		return f.fakeClient.WriteLease(ctx, lease, create)
	}
	record := copiedLease(lease, lease.Metadata.Name)
	f.records[lease.Metadata.Name] = record
	return record, nil
}

func (f *fakeDrainClient) ListLeases(_ context.Context, selector string) ([]Lease, error) {
	if selector != controllerLeaseLabel+"=controller" {
		return nil, errors.New("wrong selector")
	}
	var records []Lease
	for _, record := range f.records {
		records = append(records, *record)
	}
	return records, nil
}

func (f *fakeDrainClient) DeleteLease(_ context.Context, lease *Lease) error {
	delete(f.records, lease.Metadata.Name)
	return nil
}

func TestControllerPublishesDrainBeforeReleasingLease(t *testing.T) {
	client := &fakeDrainClient{
		fakeClient: fakeClient{pods: map[string]*Pod{
			"old": {Metadata: Metadata{Name: "old", UID: "uid-old"}},
			"new": {Metadata: Metadata{Name: "new", UID: "uid-new"}},
		}},
		records: make(map[string]*Lease),
	}
	makeRuntime := func(name string) *Runtime {
		t.Helper()
		r, err := New(Config{Client: client, LeaseName: "controller", PodName: name, PodUID: "uid-" + name, EnableDrainRecords: true})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	old, next := makeRuntime("old"), makeRuntime("new")
	ctx := context.Background()
	tick := func(r *Runtime, wantDone bool) {
		t.Helper()
		if done, err := r.step(ctx); done != wantDone || err != nil {
			t.Fatalf("step %q = %v, %v", r.PodName, done, err)
		}
	}
	tick(old, false)
	release, ok := old.EnterMutation(ctx)
	if !ok {
		t.Fatal("expected admission permit")
	}
	end := old.ExecStarted("workspace")
	old.Stop()
	tick(old, false)
	if client.lease.Spec.Holder != "uid-old" || len(client.records) != 0 {
		t.Fatal("published or released during admission")
	}
	release()
	tick(old, false)
	record := client.records["paseo-drain-uid-old"]
	if record == nil || client.lease.Spec.Holder != "" || record.Metadata.Owners[0].APIVersion != "v1" {
		t.Fatalf("workspace drain record not published before handoff: %+v", record)
	}
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct{ Spec map[string]any }
	if err := json.Unmarshal(data, &wire); err != nil || len(wire.Spec) != 1 || wire.Spec["holderIdentity"] != "uid-old" {
		t.Fatalf("drain record carries invalid Lease fields: %s (%v)", data, err)
	}
	tick(next, false)
	if !next.Accepting() || !next.WorkspaceDraining("workspace") {
		t.Fatal("successor failed to fence the active workspace")
	}
	end()
	tick(old, true)
	tick(next, false)
	if len(client.records) != 0 || next.WorkspaceDraining("workspace") {
		t.Fatal("completed stream left the workspace fenced")
	}
}

func TestDrainCutoffRequiresReadySuccessorAndKeepsWorkspaceFenced(t *testing.T) {
	now := time.Now()
	client := &fakeDrainClient{
		fakeClient: fakeClient{pods: make(map[string]*Pod), sets: make(map[string]*ReplicaSet)},
		records:    make(map[string]*Lease),
	}
	for i, name := range []string{"old", "new"} {
		set := &ReplicaSet{Metadata: Metadata{Name: "set-" + name, UID: "rs-" + name,
			Owners:      []Owner{{UID: "deployment", Kind: "Deployment", Controller: true}},
			Annotations: map[string]string{revisionAnnotation: strconv.Itoa(i + 1)}}}
		client.sets[set.Metadata.Name] = set
		var pod Pod
		if err := json.Unmarshal([]byte(`{"status":{"containerStatuses":[{"state":{"running":{}}}]}}`), &pod); err != nil {
			t.Fatal(err)
		}
		pod.Metadata = Metadata{Name: name, UID: "uid-" + name,
			Owners: []Owner{{Name: set.Metadata.Name, UID: set.Metadata.UID, Kind: "ReplicaSet", Controller: true}}}
		client.pods[name] = &pod
	}
	create := func(name string) *Runtime {
		t.Helper()
		r, err := New(Config{Client: client, LeaseName: "controller", PodName: name, PodUID: "uid-" + name,
			Now: func() time.Time { return now }, EnableDrainRecords: true, ControllerDrainDeadline: 5 * time.Minute})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	old, next := create("old"), create("new")
	step := func(r *Runtime, wantDone bool) {
		t.Helper()
		if done, err := r.step(context.Background()); err != nil || done != wantDone {
			t.Fatalf("step %s: done=%v, err=%v", r.PodName, done, err)
		}
	}

	step(old, false)
	old.ExecStarted("workspace")
	old.Stop()
	step(old, false)
	step(next, false)
	now = now.Add(5 * time.Minute)
	step(next, false)
	step(old, false)
	if err := json.Unmarshal([]byte(`{"status":{"conditions":[{"type":"Ready","status":"True"}]}}`), client.pods["new"]); err != nil {
		t.Fatal(err)
	}
	step(old, true)
	select {
	case <-old.DrainCutoff():
	default:
		t.Fatal("old controller did not signal connection cutoff")
	}
	step(next, false)
	if !next.WorkspaceDraining("workspace") {
		t.Fatal("old workspace was unfenced while its controller was present")
	}
	delete(client.pods, "old")
	step(next, false)
	if next.WorkspaceDraining("workspace") {
		t.Fatal("workspace remained fenced after the old controller disappeared")
	}
}
