package gateway

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPolicyAuthenticatesAndScopesRoutes(t *testing.T) {
	unprivileged := false
	privileged := true
	token := strings.Repeat("X", 43)
	hash := sha256.Sum256([]byte(token))
	cfg := Config{
		Backends: map[string]BackendConfig{
			"standard": {URL: "https://STANDARD.test:443/"},
			"docker":   {URL: "https://docker.test"},
		},
		Profiles: map[string]ProfileConfig{
			"standard": {Backend: "standard", Profile: "pod", Privileged: &unprivileged},
			"docker":   {Backend: "docker", Profile: "pod-docker", Privileged: &privileged},
		},
		Principals: map[string]PrincipalConfig{
			"daemon": {TokenSHA256: hex.EncodeToString(hash[:]), Profiles: []string{"standard"},
				BackendPrincipals: map[string]string{"standard": "agent"}},
		},
	}
	policy, err := NewPolicy(cfg)
	if err != nil {
		t.Fatal(err)
	}
	principal, authenticated := policy.Authenticate("Bearer " + token)
	if !authenticated || principal.Name != "daemon" {
		t.Fatalf("unexpected principal: %+v", principal)
	}
	if _, ok := policy.Authenticate("Bearer " + strings.Repeat("Y", 43)); ok {
		t.Fatal("foreign token was accepted")
	}
	if _, ok := principal.Route("docker"); ok {
		t.Fatal("principal inherited an ungranted route")
	}
	route, ok := principal.Route("standard")
	if !ok || route.Origin != "https://standard.test" || route.Principal != "agent" || route.Profile != "pod" ||
		route.CAFile != "/credentials/ca.crt" || route.Privileged {
		t.Fatalf("invalid route: %+v", route)
	}
	cfg.Principals["second"] = PrincipalConfig{TokenSHA256: strings.Repeat("a", 64), Profiles: []string{"standard"},
		BackendPrincipals: map[string]string{"standard": "agent"}}
	if _, err := NewPolicy(cfg); err == nil {
		t.Fatal("accepted shared backend principal")
	}
}

func TestRouteStateRetainsV0820IdentityAndWireFormat(t *testing.T) {
	key := WorkspaceKey("daemon", "root/<repo>&/雪\u2028\u2029\u0001\\u2028")
	if key != "fa7c1f8c55f383093e81bce04e67ec786a8accb085f836d66405128e20d15e73" {
		t.Fatalf("route key changed: %s", key)
	}
	if path := SandboxPath(key, "standard"); path != "/v1/sandboxes/gw-8ec677709dc2352ec17833b0ed39028d2276bd6316d8f39916417feb7133a838" {
		t.Fatalf("sandbox backend key changed: %s", path)
	}
	s := RouteStore{Directory: t.TempDir()}
	record := Record{Alias: "standard", Backend: "std", Profile: "pod", Origin: "https://standard.test", Principal: "agent"}
	path := filepath.Join(s.Directory, key+".json")
	reference := `{"alias":"standard","backend":"std","profile":"pod","origin":"https://standard.test","privileged":false,"principal":"agent"}`
	if err := os.WriteFile(path, []byte(reference), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Load(key); err != nil || got != record {
		t.Fatalf("load Node route = %+v, %v", got, err)
	}
	if err := s.Save(key, record); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != reference {
		t.Fatalf("save route = %s, %v", data, err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("route mode must remain 0600: %v, %v", info, err)
	}
	if err := s.Check(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Replace(reference, `"privileged":false,`, "", 1)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.Check(); err == nil {
		t.Fatal("accepted invalid persisted route")
	}
	if err := s.Save("../other", record); err == nil {
		t.Fatal("allowed non-hash filename")
	}
}

func TestUpstreamKeepsHTTP2DuplexStreamOpen(t *testing.T) {
	backend := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			http.Error(w, "HTTP/2 required", http.StatusHTTPVersionNotSupported)
			return
		}
		reader := bufio.NewReader(r.Body)
		w.Header().Set(sandboxAPIHeader, "2")
		w.Header().Set(sandboxAPISupportedHeader, "1, 2")
		for i := 0; i < 2; i++ {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			fmt.Fprint(w, line)
			w.(http.Flusher).Flush()
		}
	}))
	backend.EnableHTTP2 = true
	backend.StartTLS()
	defer backend.Close()
	roots := x509.NewCertPool()
	roots.AddCert(backend.Certificate())
	transport := newUpstreamTransport(&tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	reader, writer := io.Pipe()
	defer writer.Close()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, backend.URL, reader)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = io.WriteString(writer, "first\n") }()
	resp, err := doUpstream(transport, req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if !controllerSupportsAPI(resp) {
		t.Fatal("failed to negotiate level 2")
	}
	stream := bufio.NewReader(resp.Body)
	if got, err := stream.ReadString('\n'); got != "first\n" || err != nil {
		t.Fatalf("first response: %q, %v", got, err)
	}
	go func() {
		_, _ = io.WriteString(writer, "second\n")
		_ = writer.Close()
	}()
	if got, err := stream.ReadString('\n'); got != "second\n" || err != nil {
		t.Fatalf("second response: %q, %v", got, err)
	}
}
