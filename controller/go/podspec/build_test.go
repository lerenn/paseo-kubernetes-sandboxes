package podspec

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

const fixtureProfile = `{
  "image":"sandbox:test",
  "label":"My Pod",
  "description":"careful & ready",
  "worktree":{"claimName":"worktrees","basePath":"/home/paseo/worktrees","subPath":"trees","pathDepth":1},
  "repository":{"claimName":"repos","basePath":"/home/paseo/src","subPath":"src"},
  "container":{
    "env":[{"name":"GIT_CONFIG_COUNT","value":"1"},{"name":"GIT_CONFIG_KEY_0","value":"user.name"},{"name":"GIT_CONFIG_VALUE_0","value":"Sandbox"}],
    "resources":{"limits":{"memory":"1Gi"}},
    "securityContext":{"runAsUser":1000,"runAsGroup":1000}
  },
  "sidecars":[{"name":"side","image":"side:test"}],
  "podSpec":{"initContainers":[{"name":"init","image":"init:test"}],"nodeSelector":{"pool":"anyshift"}},
  "sharedHome":{"claimName":"home","mounts":[
    {"subPath":".paseo-sandbox/credentials/.codex/auth.json","mountPath":"/home/paseo/.codex/auth.json","access":"ro"}
  ]},
  "ssh":{"path":".ssh","hosts":["github.com/example"],"gitConfigMap":"sandbox-git-config"},
  "sessionPersistence":{"claimName":"sessions","gid":1000,"harnesses":{"claude":{"configDir":"/home/paseo/.claude"},"codex":{"configDir":"/home/paseo/.codex"}}},
  "mcpRelay":{"upstreamURL":"https://paseo.example.test/mcp/agents","caSecretName":"paseo-ca","image":"controller:test"}
}`

const fixtureOwnerUID = "service-uid"
const fixturePodName = "sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

var fixtureOwner = Object{"apiVersion": "v1", "kind": "Service", "name": "controller", "uid": fixtureOwnerUID}

func parseRequest(t *testing.T, data string) map[string]json.RawMessage {
	t.Helper()
	var request map[string]json.RawMessage
	if err := json.Unmarshal([]byte(data), &request); err != nil {
		t.Fatal(err)
	}
	return request
}

func TestGoPodMatchesLegacyBuilder(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("legacy parity comparison requires the Node development tool")
	}
	const script = `
import { readFileSync } from 'node:fs';
import { buildPod } from './pod.mjs';
const { name, principal, id, profile, request, owner, optional, revision } = JSON.parse(readFileSync(0,'utf8'));
if (revision) process.env.PASEO_SANDBOX_POD_REVISION = revision;
else delete process.env.PASEO_SANDBOX_POD_REVISION;
const result = buildPod(name, principal, id, profile, request, owner, undefined, optional);
const relay = result.spec.containers.find(({ name }) => name === 'mcp-relay');
relay.command = ['/paseo-mcp-relay'];
relay.readinessProbe.exec.command = ['/paseo-mcp-relay', '--probe'];
console.log(JSON.stringify(result));
`
	docker := strings.TrimSpace(fixtureProfile)
	docker = strings.TrimSuffix(docker, "}") + `,
	"docker":{"enabled":true,"image":"docker:dind","socketGroup":1000,"storageDriver":"overlay2","sizeLimit":"20Gi","resources":{"requests":{"cpu":"100m"}}}}`
	approved := strings.TrimSuffix(strings.TrimSpace(fixtureProfile), "}") + `,
	"optionalMounts":{"docs":{"claimName":"documents","subPath":"manuals","mountPath":"/home/paseo/mounts/manuals"}}}`
	const linked = `{"root":"/home/paseo/worktrees/one","gitDir":"/home/paseo/src/org/repo/.git","git":{
		"layout":"linked","parked":true,"admin":"ad","submodules":[
			{"module":"Module","admin":"a"},{"module":"module","admin":"b"},{"module":"m_d/nested.repo","admin":"gitdir"}]},"ssh":["known_hosts","id_test.pub","config","id_test"]}`
	cases := []struct {
		name, id, profile, request, revision string
		optional                             []Mount
	}{
		{name: "standard without Git", id: "standard", profile: fixtureProfile, request: `{"root":"/home/paseo/worktrees/one","git":{"layout":"none"}}`},
		{name: "Docker with parked linked worktree", id: "docker", profile: docker, request: linked, revision: strings.Repeat("a", 64)},
		{name: "standard with optional mount", id: "standard", profile: approved, request: linked,
			optional: []Mount{{ClaimName: "documents", MountPath: "/home/paseo/mounts/manuals", SubPath: "manuals", Access: "ro"}}},
		{name: "standalone Git", id: "standard", profile: fixtureProfile, request: `{"root":"/home/paseo/worktrees/one","git":{"layout":"standalone"}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p, err := DecodeProfile(tc.id, json.RawMessage(tc.profile))
			if err != nil {
				t.Fatal(err)
			}
			request := parseRequest(t, tc.request)
			got, err := Build(fixturePodName, "daemon", tc.id, p, request, fixtureOwner, tc.optional, tc.revision)
			if err != nil {
				t.Fatal(err)
			}
			input := map[string]any{"profile": json.RawMessage(tc.profile), "request": request, "id": tc.id,
				"name": fixturePodName, "principal": "daemon", "owner": fixtureOwner, "revision": tc.revision}
			if tc.optional != nil {
				input["optional"] = tc.optional
			}
			body, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(node, "--input-type=module", "-e", script)
			cmd.Dir = "../.."
			cmd.Stdin = bytes.NewReader(body)
			legacy, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("legacy Pod builder: %v\n%s", err, legacy)
			}
			goJSON, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			var v1, v2 any
			if err := json.Unmarshal(legacy, &v1); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(goJSON, &v2); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(v1, v2) {
				a, _ := json.MarshalIndent(v1, "", " ")
				b, _ := json.MarshalIndent(v2, "", " ")
				t.Fatalf("different Pod manifests\nlegacy:\n%s\nGo:\n%s", a, b)
			}
		})
	}
}

func TestUnsafeProfileMountsCannotBuild(t *testing.T) {
	for _, tc := range []struct{ old, new string }{
		{`".paseo-sandbox/credentials/.codex/auth.json"`, `".codex/auth.json"`},
		{`"access":"ro"`, `"access":"rw"`},
		{`"nodeSelector":{`, `"hostPID":true,"nodeSelector":{`},
		{`"runAsGroup":1000`, `"runAsGroup":1001`},
		{`"subPath":"trees"`, `"subPath":"../trees"`},
		{`"upstreamURL":"https://paseo.example.test/mcp/agents"`, `"upstreamURL":"https://paseo.example.test/other"`},
	} {
		if _, err := DecodeProfile("standard", json.RawMessage(strings.Replace(fixtureProfile, tc.old, tc.new, 1))); err == nil {
			t.Errorf("unsafe profile accepted: %s", tc.new)
		}
	}
	p, err := DecodeProfile("standard", json.RawMessage(fixtureProfile))
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range []string{
		`{"root":"/home/paseo/worktrees/../escape","git":{"layout":"none"}}`,
		`{"root":"/home/paseo/worktrees/one/nested","git":{"layout":"none"}}`,
		`{"root":"/home/paseo/worktrees/one","git":{"layout":"standalone","parked":false}}`,
		`{"root":"/home/paseo/worktrees/one","git":{"layout":"linked","admin":"../escape"},"gitDir":"/home/paseo/src/repo/.git"}`,
		`{"root":"/home/paseo/worktrees/one","git":{"layout":"none"},"ssh":["id_key","../key"]}`,
	} {
		if _, err := Build(fixturePodName, "daemon", "standard", p, parseRequest(t, request), fixtureOwner, nil, ""); err == nil {
			t.Errorf("unsafe request accepted: %s", request)
		}
	}
}

func TestRequiredMountsMatchLegacyBuilder(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("legacy parity comparison requires the Node development tool")
	}
	const script = `
import { readFileSync } from 'node:fs';
import { requiredProfileMounts } from './pod.mjs';
console.log(JSON.stringify(requiredProfileMounts(JSON.parse(readFileSync(0,'utf8')))));
`
	docker := strings.TrimSuffix(strings.TrimSpace(fixtureProfile), "}") + `,"docker":{"enabled":true,"image":"docker:dind"}}`
	for _, tc := range []struct{ id, profile string }{{"standard", fixtureProfile}, {"docker", docker}} {
		t.Run(tc.id, func(t *testing.T) {
			p, err := DecodeProfile(tc.id, json.RawMessage(tc.profile))
			if err != nil {
				t.Fatal(err)
			}
			rows, err := p.RequiredMounts()
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(node, "--input-type=module", "-e", script)
			cmd.Dir, cmd.Stdin = "../..", strings.NewReader(tc.profile)
			legacyRows, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("legacy inventory: %v\n%s", err, legacyRows)
			}
			var expected []Object
			if err := json.Unmarshal(legacyRows, &expected); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(expected, rows) {
				a, _ := json.MarshalIndent(expected, "", " ")
				b, _ := json.MarshalIndent(rows, "", " ")
				t.Fatalf("different inventory\nlegacy:\n%s\nGo:\n%s", a, b)
			}
		})
	}
}
