package leadership

import (
	"context"
	"fmt"
	"net/http"
)

func (k *KubeClient) ServiceUID(ctx context.Context, name string) (string, error) {
	var service struct {
		Metadata Metadata `json:"metadata"`
	}
	found, err := k.request(ctx, http.MethodGet, k.path("/api/v1", "services", name), nil, &service)
	if err != nil {
		return "", err
	}
	if !found || service.Metadata.UID == "" {
		return "", fmt.Errorf("controller Service %s is missing or has no UID", name)
	}
	return service.Metadata.UID, nil
}
