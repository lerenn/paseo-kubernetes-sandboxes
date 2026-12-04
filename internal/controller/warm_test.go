package controller

import (
	"context"
	"errors"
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
