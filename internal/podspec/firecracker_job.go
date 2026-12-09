package podspec

import (
	"crypto/sha256"
	"fmt"
	"regexp"
)

const FirecrackerWorkspaceLabel = "paseo.dev/firecracker-workspace"

var firecrackerGuestName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$`)

// FirecrackerJob builds a single-guest worker owned by the requesting sandbox
// Pod. The claim is allocated by the controller and contains the staged disk.
func (p Profile) FirecrackerJob(workspaceName, workspaceUID, guestName, claim string) (Object, error) {
	if p.FirecrackerImage == "" || workspaceName == "" || workspaceUID == "" || claim == "" ||
		!firecrackerGuestName.MatchString(guestName) {
		return nil, fmt.Errorf("invalid Firecracker worker configuration")
	}
	id := sha256.Sum256([]byte(workspaceUID + "\x00" + guestName))
	name := fmt.Sprintf("fc-%x", id[:16])
	labels := map[string]string{FirecrackerWorkspaceLabel: workspaceUID}
	worker := firecrackerSidecar(p.FirecrackerImage, Object{
		"name": firecrackerName, "mountPath": firecrackerMount,
	})
	worker["args"] = []string{"run-guest", guestName}

	return Object{
		"apiVersion": "batch/v1",
		"kind":       "Job",
		"metadata": Object{
			"name": name, "labels": labels,
			"ownerReferences": []Object{{
				"apiVersion": "v1", "kind": "Pod", "name": workspaceName, "uid": workspaceUID,
			}},
		},
		"spec": Object{
			"backoffLimit": 0, "ttlSecondsAfterFinished": 300,
			"template": Object{
				"metadata": Object{"labels": labels},
				"spec": Object{
					"automountServiceAccountToken": false,
					"restartPolicy":                "Never",
					"enableServiceLinks":           false,
					"containers":                   []Object{worker},
					"volumes": []Object{{
						"name":                  firecrackerName,
						"persistentVolumeClaim": Object{"claimName": claim},
					}},
				},
			},
		},
	}, nil
}
