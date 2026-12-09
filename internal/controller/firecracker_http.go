package controller

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/leadership"
	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/podspec"
)

var firecrackerGuestPath = regexp.MustCompile(`^/v1/guests/([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})$`)

type firecrackerAPIClient interface {
	firecrackerJobs
	ReviewFirecrackerToken(context.Context, string) (leadership.PodIdentity, error)
	GetFirecrackerJob(context.Context, string) (*leadership.FirecrackerJob, error)
}

type firecrackerAPI struct {
	controller *Controller
	client     firecrackerAPIClient
}

func (api firecrackerAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	guest := firecrackerGuestPath.FindStringSubmatch(r.URL.EscapedPath())
	if guest == nil {
		reject(w, http.StatusNotFound, "Unknown Firecracker endpoint.")
		return
	}
	switch r.Method {
	case http.MethodPut, http.MethodGet, http.MethodDelete:
	default:
		w.Header().Set("Allow", "PUT, GET, DELETE")
		reject(w, http.StatusMethodNotAllowed, "Unsupported Firecracker operation.")
		return
	}

	c := api.controller
	if c.leader != nil && !c.leader.Accepting() {
		retry(w, "Controller is not the active leader.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Minute)
	defer cancel()
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		reject(w, http.StatusUnauthorized, "A pod-bound token is required.")
		return
	}
	token, ok := strings.CutPrefix(values[0], "Bearer ")
	if !ok || token == "" || len(token) > 8192 {
		reject(w, http.StatusUnauthorized, "A pod-bound token is required.")
		return
	}
	identity, err := api.client.ReviewFirecrackerToken(ctx, token)
	if err != nil {
		report(w, err)
		return
	}
	if identity.UID == "" {
		reject(w, http.StatusUnauthorized, "Invalid workspace token.")
		return
	}
	workspace, err := c.client.GetSandbox(ctx, identity.Name)
	if err != nil {
		report(w, err)
		return
	}
	if workspace == nil || workspace.Metadata.UID != identity.UID || workspace.Metadata.DeletionTimestamp != nil ||
		slotWorkspace(workspace) == "" || !c.writers.owns(workspace, workspace.Metadata.Labels[principalLabel]) {
		reject(w, http.StatusForbidden, "Workspace is unavailable.")
		return
	}
	profile, ok := c.profile(workspace.Metadata.Labels[principalLabel], workspace.Metadata.Annotations[profileAnnotation])
	if !ok || profile.firecrackerImage == "" {
		reject(w, http.StatusForbidden, "Firecracker is unavailable in this workspace.")
		return
	}
	config := podspec.Profile{FirecrackerImage: profile.firecrackerImage}
	if r.Method == http.MethodPut {
		size, err := strconv.ParseInt(r.Header.Get("X-Paseo-Disk-Size"), 10, 64)
		if err != nil || size <= 0 || size > 8<<30 {
			reject(w, http.StatusBadRequest, "Invalid guest disk size.")
			return
		}
		job, err := launchFirecrackerJob(ctx, api.client, c.opener, config, workspace, guest[1], size, http.MaxBytesReader(w, r.Body, (8<<30)+(64<<20)))
		if errors.Is(err, leadership.ErrConflict) {
			reject(w, http.StatusConflict, "Guest already has a Firecracker Job.")
			return
		}
		if err != nil {
			report(w, err)
			return
		}
		sendJSON(w, http.StatusCreated, map[string]string{"job": job.Metadata.Name})
		return
	}
	job, err := api.client.GetFirecrackerJob(ctx, podspec.FirecrackerJobName(identity.UID, guest[1]))
	if err != nil {
		report(w, err)
		return
	}
	if job == nil || !slices.ContainsFunc(job.Metadata.Owners, func(owner leadership.Owner) bool {
		return owner.Kind == "Pod" && owner.Name == identity.Name && owner.UID == identity.UID
	}) {
		reject(w, http.StatusNotFound, "Guest Job was not found.")
		return
	}
	if r.Method == http.MethodGet {
		sendJSON(w, http.StatusOK, map[string]string{"job": job.Metadata.Name})
		return
	}
	if err := api.client.DeleteFirecrackerJob(ctx, job); err != nil {
		report(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
