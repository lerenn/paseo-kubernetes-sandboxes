package leadership

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"sync"
)

const (
	activeWorkspacesAnnotation = "paseo.dev/active-workspaces"
	controllerLeaseLabel       = "paseo.dev/controller-lease"
)

type drainClient interface {
	Client
	ListLeases(context.Context, string) ([]Lease, error)
	DeleteLease(context.Context, *Lease) error
}

type workspaceDrain struct {
	runtime               *Runtime
	client                drainClient
	mu                    sync.Mutex
	local                 map[string]int
	remote                map[string]bool
	generation, published uint64
}

func newWorkspaceDrain(runtime *Runtime, client drainClient) *workspaceDrain {
	return &workspaceDrain{runtime: runtime, client: client, local: make(map[string]int)}
}

// ExecStarted registers a stream before its admission permit is released.
func (r *Runtime) ExecStarted(workspace string) func() {
	d := r.drain
	if d == nil {
		return func() {}
	}
	d.mu.Lock()
	d.local[workspace]++
	d.generation++
	d.mu.Unlock()
	return sync.OnceFunc(func() {
		d.mu.Lock()
		if d.local[workspace] == 1 {
			delete(d.local, workspace)
		} else {
			d.local[workspace]--
		}
		d.generation++
		d.mu.Unlock()
		r.signal()
	})
}

func (r *Runtime) WorkspaceDraining(workspace string) bool {
	d := r.drain
	if d == nil {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.remote[workspace]
}

func (d *workspaceDrain) dirty() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.published != d.generation
}

func (d *workspaceDrain) activeOrDirty() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.local) != 0 || d.published != d.generation
}

func (d *workspaceDrain) publish(ctx context.Context, clear bool) error {
	d.mu.Lock()
	names := slices.Sorted(maps.Keys(d.local))
	generation := d.generation
	d.mu.Unlock()

	name := "paseo-drain-" + d.runtime.PodUID
	existing, err := d.client.Lease(ctx, name)
	if err != nil {
		return err
	}
	if existing != nil && existing.Spec.Holder != d.runtime.PodUID {
		return errors.New("workspace drain Lease is owned by a different pod")
	}
	if clear || len(names) == 0 {
		if existing != nil {
			if err := d.client.DeleteLease(ctx, existing); err != nil {
				return err
			}
		}
	} else {
		encoded, err := json.Marshal(names)
		if err != nil {
			return err
		}
		if len(encoded) > 128*1024 {
			return errors.New("active workspace drain record exceeds 128 KiB")
		}
		record := copiedLease(existing, name)
		record.Metadata.Labels = map[string]string{controllerLeaseLabel: d.runtime.LeaseName}
		record.Metadata.Annotations = map[string]string{
			holderAnnotation:           d.runtime.PodName,
			activeWorkspacesAnnotation: string(encoded),
		}
		record.Metadata.Owners = []Owner{{
			APIVersion: "v1", Kind: "Pod", Name: d.runtime.PodName, UID: d.runtime.PodUID,
		}}
		record.Spec.Holder = d.runtime.PodUID
		if _, err := d.client.WriteLease(ctx, record, existing == nil); err != nil {
			return err
		}
	}
	d.mu.Lock()
	d.published = generation
	d.mu.Unlock()
	return nil
}

func (d *workspaceDrain) refresh(ctx context.Context) error {
	records, err := d.client.ListLeases(ctx, controllerLeaseLabel+"="+d.runtime.LeaseName)
	if err != nil {
		return err
	}
	names := make(map[string]bool)
	for _, record := range records {
		uid := record.Spec.Holder
		if uid == "" {
			return errors.New("controller workspace drain record has no holder")
		}
		if uid == d.runtime.PodUID {
			continue
		}
		if podName := record.Metadata.Annotations[holderAnnotation]; podName != "" {
			pod, err := d.client.Pod(ctx, podName)
			if err != nil {
				return err
			}
			if pod == nil || pod.Metadata.UID != uid {
				continue
			}
		}
		var workspaces []string
		if err := json.Unmarshal([]byte(record.Metadata.Annotations[activeWorkspacesAnnotation]), &workspaces); err != nil {
			return err
		}
		if workspaces == nil {
			return errors.New("invalid controller workspace drain record")
		}
		for _, workspace := range workspaces {
			names[workspace] = true
		}
	}
	d.mu.Lock()
	d.remote = names
	d.mu.Unlock()
	return nil
}
