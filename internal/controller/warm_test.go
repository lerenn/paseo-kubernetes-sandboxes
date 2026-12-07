package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/leadership"
)

type claimLookup struct {
	warmClient
	standbyErr, recheckErr error
	assigned               *leadership.SandboxPod
	selectors              []string
}

func (l *claimLookup) ListSandboxPods(_ context.Context, selector string) ([]leadership.SandboxPod, error) {
	l.selectors = append(l.selectors, selector)
	switch len(l.selectors) {
	case 1:
		return nil, nil
	case 2:
		return nil, l.standbyErr
	case 3:
		if l.assigned != nil {
			return []leadership.SandboxPod{*l.assigned}, nil
		}
		return nil, l.recheckErr
	default:
		return nil, errors.New("unexpected additional Pod lookup")
	}
}

func TestWarmStandbyLookupFailureRechecksAssignment(t *testing.T) {
	const principal, profile, workspace = "person", "standard", "workspace"
	standbyError := errors.New("standby list unavailable")
	recheckError := errors.New("assignment recheck unavailable")
	owned := &leadership.SandboxPod{}
	owned.Metadata.Name = "warm-pod"
	owned.Metadata.Owners = []leadership.Owner{{UID: "owner"}}
	owned.Metadata.Labels = map[string]string{
		managedLabel: managedBy, instanceLabel: "service", principalLabel: principal, assignmentLabel: workspace,
	}
	for _, tc := range []struct {
		name       string
		assignment *leadership.SandboxPod
		err        error
		cold       string
	}{
		{name: "landed warm claim", assignment: owned},
		{name: "no claim; allow cold launch", cold: "the warm claim failed (standby list unavailable)"},
		{name: "recheck fails; refuse cold launch", err: recheckError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lookup := &claimLookup{assigned: tc.assignment, standbyErr: standbyError, recheckErr: tc.err}
			controller := &Controller{writers: writerManager{serviceName: "service", serviceUID: "owner"}}
			pool := &warmPool{client: lookup, controller: controller, inventory: make(map[string]*warmInventory)}
			pool.set(&warmInventory{principal: principal, name: profile, until: time.Now().Add(time.Minute)})
			pod, cold, err := pool.claim(context.Background(), Request{Principal: principal, Profile: profile}, controllerProfile{}, workspace, podManifest{}, "")
			if !errors.Is(err, tc.err) || cold != tc.cold {
				t.Fatalf("claim = %+v, %q, %v; want %q and %v", pod, cold, err, tc.cold, tc.err)
			}
			if tc.assignment != nil && (pod == nil || pod.Metadata.Name != tc.assignment.Metadata.Name) || tc.assignment == nil && pod != nil {
				t.Fatalf("wrong assigned Pod: %+v", pod)
			}
			if len(lookup.selectors) != 3 ||
				!strings.Contains(lookup.selectors[0], assignmentLabel+"="+workspace) ||
				!strings.Contains(lookup.selectors[1], poolLabel+"="+profile+",!"+assignmentLabel) ||
				lookup.selectors[2] != lookup.selectors[0] {
				t.Fatalf("assignment was not rechecked after standby lookup failed: %v", lookup.selectors)
			}
		})
	}
}

type standbyLookup struct {
	warmClient
	pod    leadership.SandboxPod
	claims int
}

func (l *standbyLookup) ListSandboxPods(_ context.Context, selector string) ([]leadership.SandboxPod, error) {
	if strings.Contains(selector, "!"+assignmentLabel) {
		return []leadership.SandboxPod{l.pod}, nil
	}
	return nil, nil
}

func (l *standbyLookup) ClaimSandbox(_ context.Context, pod *leadership.SandboxPod, _, _ map[string]string) (*leadership.SandboxPod, error) {
	l.claims++
	return pod, nil
}

func TestWarmClaimRequiresReadyPodAndMatchingPublishedSubmoduleMounts(t *testing.T) {
	const principal, profile, workspace, id = "person", "standard", "workspace", "prepared"
	submodules := make([]string, 46)
	for i := range submodules {
		submodules[i] = fmt.Sprintf("module%02d:admin%02d", i, i)
	}
	withModules := strings.Join(submodules, ",")
	for _, tc := range []struct {
		name, actual, staged, want, cold string
		ready, claim                     bool
	}{
		{name: "ready 46 matches 46", actual: withModules, staged: withModules, want: withModules, ready: true, claim: true},
		{name: "starting 46 matches 46", actual: withModules, staged: withModules, want: withModules, cold: "the matching warm pod is still starting"},
		{name: "ready zero cannot supply 46", staged: withModules, want: withModules, ready: true, cold: "the warm pod was built with other submodule mounts"},
		{name: "stale pod matching old launch is rejected", staged: withModules, ready: true, cold: "the warm pod was built with other submodule mounts"},
		{name: "ready fixture without submodules", ready: true, claim: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manifest := func(subs string) podManifest {
				return podManifest{annotations: map[string]string{
					worktreeAnnotation: "/worktree", repositoryAnnotation: "/repository/.git", gitLayoutAnnotation: "linked",
					gitAdminAnnotation: "worktrees/prepared", sshAnnotation: "", submodulesAnnotation: subs,
				}}
			}
			lookup := &standbyLookup{}
			lookup.pod.Metadata.Owners = []leadership.Owner{{UID: "owner"}}
			lookup.pod.Metadata.Labels = map[string]string{
				managedLabel: managedBy, instanceLabel: "service", principalLabel: principal, reservationLabel: id,
			}
			if tc.ready {
				if err := json.Unmarshal([]byte(`{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}`), &lookup.pod.Status); err != nil {
					t.Fatal(err)
				}
			}
			controller := &Controller{writers: writerManager{serviceName: "service", serviceUID: "owner"}}
			pool := &warmPool{client: lookup, controller: controller, inventory: make(map[string]*warmInventory)}
			inventory := &warmInventory{principal: principal, name: profile, until: time.Now().Add(time.Minute),
				reservations: []reservation{{id: id, staged: manifest(tc.staged)}}}
			pool.set(inventory)
			lookup.pod.Metadata.Annotations = manifest(tc.actual).annotations
			revision, _, _ := pool.revision(inventory, "")
			lookup.pod.Metadata.Annotations[poolRevision] = revision
			pod, cold, err := pool.claim(context.Background(), Request{Principal: principal, Profile: profile},
				controllerProfile{}, workspace, manifest(tc.want), "")
			if err != nil || (pod != nil) != tc.claim || (lookup.claims == 1) != tc.claim || cold != tc.cold {
				t.Fatalf("claim = (%v, %q, %v), assignments = %d", pod != nil, cold, err, lookup.claims)
			}
		})
	}
}
