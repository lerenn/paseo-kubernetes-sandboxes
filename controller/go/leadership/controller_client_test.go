package leadership

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestClaimSandboxPreservesAnnotations(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPatch || r.URL.Path != "/api/v1/namespaces/test/pods/warm" ||
			r.Header.Get("Content-Type") != "application/merge-patch+json" || r.Header.Get("Authorization") != "Bearer projected-token" {
			t.Errorf("incorrect claim request %s %s %v", r.Method, r.URL.Path, r.Header)
		}
		var patch struct{ Metadata map[string]json.RawMessage }
		if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
			t.Error(err)
		}
		if _, present := patch.Metadata["annotations"]; present {
			t.Error("claim must not delete existing annotations with a null patch")
		}
		for key, want := range map[string]string{"uid": `"uid-1"`, "resourceVersion": `"rv-1"`, "labels": `{"paseo.dev/assignment":"workspace"}`} {
			if string(patch.Metadata[key]) != want {
				t.Errorf("%s patch = %s, want %s", key, patch.Metadata[key], want)
			}
		}
		_, _ = w.Write([]byte(`{"metadata":{"name":"warm","uid":"uid-1","annotations":{"paseo.dev/git-layout":"linked"}}}`))
	})
	server := httptest.NewServer(handler)
	defer server.Close()
	tokenPath := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenPath, []byte("projected-token\n"), 0600); err != nil {
		t.Fatal(err)
	}
	client := &KubeClient{origin: server.URL, namespace: "test", tokenFile: tokenPath, http: server.Client()}
	pod := &SandboxPod{}
	pod.Metadata.Metadata = Metadata{Name: "warm", UID: "uid-1", ResourceVersion: "rv-1"}
	got, err := client.ClaimSandbox(context.Background(), pod, map[string]string{"paseo.dev/assignment": "workspace"}, nil)
	if err != nil || got.Metadata.Annotations["paseo.dev/git-layout"] != "linked" {
		t.Fatalf("claim = %+v, %v", got, err)
	}
}
