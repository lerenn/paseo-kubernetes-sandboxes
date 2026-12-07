package podspec

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestPodLocalCachePreservesSharedMounts(t *testing.T) {
	request := parseRequest(t, `{"root":"/home/paseo/worktrees/one","git":{"layout":"none"}}`)
	for _, id := range []string{"standard", "docker"} {
		t.Run(id, func(t *testing.T) {
			profileJSON := fixtureProfile
			if id == "docker" {
				profileJSON = strings.TrimSuffix(fixtureProfile, "}") + `,"docker":{"enabled":true,"image":"docker:dind"}}`
			}
			without, err := DecodeProfile(id, json.RawMessage(profileJSON))
			if err != nil {
				t.Fatal(err)
			}
			with, err := DecodeProfile(id, json.RawMessage(strings.Replace(profileJSON, "{", `{"localCache":true,`, 1)))
			if err != nil {
				t.Fatal(err)
			}
			originalRevision, _ := without.Revisions()
			localRevision, _ := with.Revisions()
			if originalRevision == localRevision {
				t.Fatal("cache mount must change runtime compatibility")
			}
			build := func(profile Profile) Pod {
				t.Helper()
				pod, err := Build(fixturePodName, "daemon", id, profile, request, fixtureOwner, nil, "")
				if err != nil {
					t.Fatal(err)
				}
				return pod
			}
			oldPod, newPod := build(without), build(with)
			isLocal := func(obj Object) bool { return obj["name"] == localCacheVolume }
			volumes := objects(newPod.Spec["volumes"])
			cache := slices.IndexFunc(volumes, isLocal)
			if cache < 0 || !reflect.DeepEqual(volumes[cache], Object{"name": localCacheVolume, "emptyDir": Object{}}) {
				t.Fatal("expected a disk-backed per-pod cache")
			}
			if !reflect.DeepEqual(objects(oldPod.Spec["volumes"]), slices.DeleteFunc(slices.Clone(volumes), isLocal)) {
				t.Fatal("cache changed another volume")
			}
			oldContainers, newContainers := objects(oldPod.Spec["containers"]), objects(newPod.Spec["containers"])
			mounts := objects(newContainers[0]["volumeMounts"])
			cache = slices.IndexFunc(mounts, isLocal)
			if cache < 0 || !reflect.DeepEqual(mounts[cache], Object{"name": localCacheVolume, "mountPath": localCachePath}) ||
				!reflect.DeepEqual(objects(oldContainers[0]["volumeMounts"]), slices.DeleteFunc(slices.Clone(mounts), isLocal)) ||
				!reflect.DeepEqual(oldContainers[1:], newContainers[1:]) {
				t.Fatal("expected only the main container to gain the cache mount")
			}
			if !slices.ContainsFunc(objects(newContainers[0]["env"]), func(env Object) bool {
				return env["name"] == "XDG_CACHE_HOME" && env["value"] == localCachePath
			}) {
				t.Fatal("main container does not use the local cache")
			}
		})
	}
}

func TestRejectLocalCacheConflicts(t *testing.T) {
	enabled := strings.Replace(fixtureProfile, "{", `{"localCache":true,`, 1)
	for _, input := range []string{
		strings.Replace(enabled, `"localCache":true`, `"localCache":null`, 1),
		strings.Replace(enabled, "/home/paseo/worktrees", "/var/cache", 1),
		strings.Replace(enabled, `"name":"GIT_CONFIG_COUNT"`, `"name":"XDG_CACHE_HOME"`, 1),
		strings.Replace(enabled, `"podSpec":{`, `"podSpec":{"volumes":[{"name":"local-cache","emptyDir":{}}],`, 1),
	} {
		if _, err := DecodeProfile("standard", json.RawMessage(input)); err == nil {
			t.Errorf("accepted conflicting config: %s", input)
		}
	}
}
