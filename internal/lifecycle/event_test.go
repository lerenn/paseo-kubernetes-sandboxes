package lifecycle

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestRecordWireAndAllowlist(t *testing.T) {
	const canary = "https://user:credential@host/path?prompt=private"
	elapsed := int64(45)
	line := (Record{
		Component: "controller", Phase: "exec", Outcome: "failed", Reason: canary, ElapsedMS: &elapsed,
		Identity: Identity{WorkspaceKey: WorkspaceKey(canary), LaunchID: canary, ReservationID: canary,
			PodUID: canary, ExecID: canary, Sandbox: canary},
	}).JSON(time.Unix(0, 0))
	var got map[string]any
	if err := json.Unmarshal(line, &got); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]any{
		"event": "sandbox.lifecycle", "version": float64(1), "time": "1970-01-01T00:00:00Z",
		"workspaceKey": WorkspaceKey(canary), "component": "controller", "phase": "exec",
		"outcome": "failed", "elapsedMs": float64(45),
	} {
		if got[key] != want {
			t.Fatalf("%s = %v, want %v", key, got[key], want)
		}
	}
	if len(got) != 8 || strings.Contains(string(line), "credential") {
		t.Fatalf("unexpected fields: %s", line)
	}
	for _, event := range []Record{
		{Component: canary, Phase: "exec", Outcome: "failed"},
		{Component: "gateway", Phase: canary, Outcome: "failed"},
		{Component: "gateway", Phase: "exec", Outcome: canary},
	} {
		if line := event.JSON(time.Now()); line != nil {
			t.Fatalf("unrecognized transition was logged: %s", line)
		}
	}
}

func TestForwardIdentityCopiesOnlyTrustedContext(t *testing.T) {
	ctx := WithIdentity(context.Background(), Identity{
		WorkspaceKey: WorkspaceKey("team/repository"), LaunchID: "8aa49f2f-5cd9-4c30-94c8-eebcb0228482",
		ExecID: NewExecID(),
	})
	headers := make(http.Header)
	Forward(ctx, headers)
	id := Incoming(headers)
	if id.WorkspaceKey != WorkspaceKey("team/repository") || id.LaunchID == "" || id.ExecID == "" {
		t.Fatalf("missing forwarded identity: %+v", id)
	}
	headers.Add(WorkspaceHeader, id.WorkspaceKey)
	headers.Set(LaunchHeader, "secret-with-no-punctuation")
	headers.Set(ExecHeader, strings.Repeat("x", 16_000))
	if got := Incoming(headers); got != (Identity{}) {
		t.Fatalf("accepted duplicate or malformed field: %+v", got)
	}
}
