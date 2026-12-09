package podspec

import "testing"

func TestFirecrackerJobIsScopedToWorkspacePod(t *testing.T) {
	profile := Profile{FirecrackerImage: "firecracker-image"}
	job, err := profile.FirecrackerJob("sandbox", "workspace-uid", "guest", "disk")
	if err != nil {
		t.Fatal(err)
	}
	metadata := job["metadata"].(Object)
	owner := metadata["ownerReferences"].([]Object)[0]
	if owner["kind"] != "Pod" || owner["uid"] != "workspace-uid" {
		t.Fatalf("unexpected owner: %v", owner)
	}
	replacement, err := profile.FirecrackerJob("sandbox", "replacement-uid", "guest", "disk")
	if err != nil {
		t.Fatal(err)
	}
	if metadata["name"] == replacement["metadata"].(Object)["name"] {
		t.Fatal("replacement workspace must not reuse the original worker name")
	}
	spec := job["spec"].(Object)
	pod := spec["template"].(Object)["spec"].(Object)
	worker := pod["containers"].([]Object)[0]
	limits := worker["resources"].(Object)["limits"].(Object)
	if limits["lab.lerenn.net/firecracker"] != "1" || spec["backoffLimit"] != 0 ||
		pod["automountServiceAccountToken"] != false {
		t.Fatalf("unexpected worker configuration: %v", job)
	}
}
