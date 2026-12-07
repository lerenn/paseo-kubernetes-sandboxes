package gateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGatewayPodInventoryScopesBackendProfiles(t *testing.T) {
	token := strings.Repeat("X", 43)
	hash := sha256.Sum256([]byte(token))
	unprivileged := false
	policy, err := NewPolicy(Config{
		Backends: map[string]BackendConfig{"standard": {URL: "https://standard.test"}, "offline": {URL: "https://offline.test"}},
		Profiles: map[string]ProfileConfig{
			"standard":  {Backend: "standard", Profile: "pod", Privileged: &unprivileged},
			"alternate": {Backend: "offline", Profile: "alt", Privileged: &unprivileged},
			"hidden":    {Backend: "standard", Profile: "hidden", Privileged: &unprivileged},
		},
		Principals: map[string]PrincipalConfig{"daemon": {
			TokenSHA256: hex.EncodeToString(hash[:]), Profiles: []string{"standard", "alternate"},
			BackendPrincipals: map[string]string{"standard": "agent", "offline": "unused"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	upstream := backendFunc(func(_ context.Context, route Route, method, path string, _ io.Reader, _ string) (*http.Response, error) {
		if method != http.MethodGet || path != "/v1/pods" {
			t.Errorf("unexpected upstream call: %s %s", method, path)
		}
		if route.Backend == "offline" {
			return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader(`{"error":"Unknown endpoint."}`))}, nil
		}
		if route.Principal != "agent" {
			t.Errorf("unexpected upstream principal: %s", route.Principal)
		}
		data := `{"pods":[
			{"name":"warm","profile":"pod","privileged":false,"namespace":"sandbox","warmPool":true,"state":"starting","phase":"Pending","private":"hidden"},
			{"name":"foreign","profile":"hidden","privileged":false},
			{"name":"unexpected-privilege","profile":"pod","privileged":true}
		]}`
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(data))}, nil
	})
	handler := NewGateway(policy, RouteStore{}, upstream, nil)
	req := httptest.NewRequest(http.MethodGet, "/v1/gateway/pods", nil)
	resp := httptest.NewRecorder()
	handler.ServeHTTP(resp, req)
	if resp.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated request got %d", resp.Code)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp = httptest.NewRecorder()
	handler.ServeHTTP(resp, req)
	var data struct {
		Pods        []map[string]any `json:"pods"`
		Unavailable []string         `json:"unavailable"`
	}
	if resp.Code != http.StatusOK || json.Unmarshal(resp.Body.Bytes(), &data) != nil ||
		len(data.Pods) != 1 || data.Pods[0]["name"] != "warm" || data.Pods[0]["profile"] != "standard" ||
		data.Pods[0]["controller"] != "standard" || data.Pods[0]["private"] != nil ||
		len(data.Unavailable) != 1 || data.Unavailable[0] != "offline" {
		t.Fatalf("unexpected pod inventory: %d %s", resp.Code, resp.Body)
	}
}
