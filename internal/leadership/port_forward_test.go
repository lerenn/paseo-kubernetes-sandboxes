package leadership

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/apimachinery/pkg/util/httpstream/spdy"
)

func TestKubernetesPortForwardUpgrade(t *testing.T) {
	const protocol = "portforward.k8s.io"
	upgrader := spdy.NewResponseUpgrader()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/namespaces/sandboxes/pods/owned-pod/portforward" ||
			r.Header.Get("Authorization") != "Bearer kube-token" {
			t.Errorf("unexpected port-forward request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if _, err := httpstream.Handshake(r, w, []string{protocol}); err != nil {
			t.Error(err)
			return
		}
		conn := upgrader.UpgradeResponse(w, r, func(stream httpstream.Stream, replied <-chan struct{}) error {
			go func() {
				<-replied
				defer stream.Close()
				input, err := io.ReadAll(stream)
				if err != nil || string(input) != "request" {
					t.Errorf("pod received %q, err = %v", input, err)
					return
				}
				_, _ = stream.Write([]byte("response"))
			}()
			return nil
		})
		if conn != nil {
			<-conn.CloseChan()
		}
	}))
	defer server.Close()
	tokenPath := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenPath, []byte("kube-token\n"), 0600); err != nil {
		t.Fatal(err)
	}
	client := &KubeClient{origin: server.URL, namespace: "sandboxes", tokenFile: tokenPath, http: server.Client()}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := client.OpenPortForward(ctx, "owned-pod")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	stream, err := conn.CreateStream(http.Header{"Port": {"3000"}, "Streamtype": {"data"}, "Requestid": {"0"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stream.Write([]byte("request")); err != nil {
		t.Fatal(err)
	}
	if err := stream.Close(); err != nil {
		t.Fatal(err)
	}
	response, err := io.ReadAll(stream)
	if err != nil || string(response) != "response" {
		t.Fatalf("got %q, err = %v", response, err)
	}
}
