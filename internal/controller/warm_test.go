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
	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/lifecycle"
)

type claimLookup struct {
	warmClient
	standbyErr, recheckErr error
	assigned               *leadership.SandboxPod
	standbys               []leadership.SandboxPod
	selectors              []string
}

func (l *claimLookup) ListSandboxPods(_ context.Context, selector string) ([]leadership.SandboxPod, error) {
	l.selectors = append(l.selectors, selector)
	switch len(l.selectors) {
	case 1:
		return nil, nil
	case 2:
		return l.standbys, l.standbyErr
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
			pod, cold, _, err := pool.claim(context.Background(), Request{Principal: principal, Profile: profile}, controllerProfile{}, workspace, podManifest{}, "")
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

func (l *standbyLookup) ClaimSandbox(_ context.Context, pod *leadership.SandboxPod, labels, annotations map[string]string) (*leadership.SandboxPod, error) {
	l.claims++
	for name, value := range labels {
		pod.Metadata.Labels[name] = value
	}
	for name, value := range annotations {
		pod.Metadata.Annotations[name] = value
	}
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
		name, actual, staged, want, cold, outcome string
		ready, claim                              bool
	}{
		{name: "ready 46 matches 46", actual: withModules, staged: withModules, want: withModules, ready: true, claim: true, outcome: "hit"},
		{name: "starting 46 matches 46", actual: withModules, staged: withModules, want: withModules, cold: "the matching warm pod is still starting", outcome: "empty"},
		{name: "ready zero cannot supply 46", staged: withModules, want: withModules, ready: true, cold: "the warm pod was built with other submodule mounts", outcome: "incompatible"},
		{name: "stale pod matching old launch is rejected", staged: withModules, ready: true, cold: "the warm pod was built with other submodule mounts", outcome: "incompatible"},
		{name: "ready fixture without submodules", ready: true, claim: true, outcome: "hit"},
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
			identity := lifecycle.Identity{WorkspaceKey: lifecycle.WorkspaceKey(workspace), LaunchID: "8aa49f2f-5cd9-4c30-94c8-eebcb0228482"}
			pod, cold, outcome, err := pool.claim(context.Background(), Request{Principal: principal, Profile: profile, Identity: identity},
				controllerProfile{}, workspace, manifest(tc.want), "")
			if pod != nil {
				persisted, err := json.Marshal(pod)
				if err != nil {
					t.Fatal(err)
				}
				var loaded leadership.SandboxPod
				if err := json.Unmarshal(persisted, &loaded); err != nil {
					t.Fatal(err)
				}
				if got := podIdentity(&loaded); got.WorkspaceKey != identity.WorkspaceKey || got.LaunchID != identity.LaunchID ||
					loaded.Metadata.Labels[assignmentLabel] != workspace {
					t.Fatalf("assignment metadata did not survive reloading: %+v", got)
				}
			}
			if err != nil || (pod != nil) != tc.claim || (lookup.claims == 1) != tc.claim || cold != tc.cold || outcome != tc.outcome {
				t.Fatalf("claim = (%v, %q, %q, %v), assignments = %d", pod != nil, cold, outcome, err, lookup.claims)
			}
		})
	}
}

func TestWarmMissSeparatesCapacityAndMountCompatibility(t *testing.T) {
	const principal, profile, workspace, reservationName = "person", "standard", "workspace", "reservation"
	desired := podManifest{annotations: map[string]string{
		worktreeAnnotation: "/worktrees/current", repositoryAnnotation: "/repo/.git",
		gitLayoutAnnotation: "linked", gitAdminAnnotation: "worktrees/current",
		sshAnnotation: "[]", submodulesAnnotation: "[]",
	}}
	for _, tc := range []struct {
		name      string
		standby   bool
		otherPath bool
		outcome   string
	}{
		{name: "empty", outcome: "empty"},
		{name: "different checkout", standby: true, otherPath: true, outcome: "empty"},
		{name: "same checkout with other mounts", standby: true, outcome: "incompatible"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lookup := &claimLookup{}
			if tc.standby {
				pod := leadership.SandboxPod{}
				pod.Metadata.Owners = []leadership.Owner{{UID: "owner"}}
				pod.Metadata.Labels = map[string]string{
					managedLabel: managedBy, instanceLabel: "service", principalLabel: principal, reservationLabel: reservationName,
				}
				pod.Metadata.Annotations = map[string]string{}
				for key, value := range desired.annotations {
					pod.Metadata.Annotations[key] = value
				}
				pod.Metadata.Annotations[submodulesAnnotation] = "different"
				if tc.otherPath {
					pod.Metadata.Annotations[worktreeAnnotation] = "/worktrees/other"
				}
				lookup.standbys = []leadership.SandboxPod{pod}
			}
			controller := &Controller{
				writers: writerManager{serviceName: "service", serviceUID: "owner"},
			}
			pool := &warmPool{client: lookup, controller: controller, inventory: make(map[string]*warmInventory)}
			pool.set(&warmInventory{principal: principal, name: profile, until: time.Now().Add(time.Minute),
				reservations: []reservation{{id: reservationName}}})
			_, _, outcome, err := pool.claim(context.Background(), Request{Principal: principal, Profile: profile},
				controllerProfile{}, workspace, desired, "")
			if err != nil || outcome != tc.outcome {
				t.Fatalf("outcome = %q, err = %v; want %q", outcome, err, tc.outcome)
			}
		})
	}
}
