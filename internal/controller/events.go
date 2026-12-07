package controller

import (
	"context"
	"fmt"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/leadership"
)

type notices struct {
	mu       sync.Mutex
	failures map[string]bool
	stuck    map[string]time.Time
}

var discardReasons = map[string]string{
	"reservation-gone":           "its checkout is no longer reserved on the Paseo daemon",
	"inventory-expired":          "the Paseo daemon has not refreshed its warm pool recently",
	"inventory-invalid":          "the Paseo daemon published an invalid warm pool",
	"no-inventory-after-restart": "the Paseo daemon has not published a warm pool since the controller started",
	"pod-not-live":               "the pod is not running",
	"checkout-mismatch":          "it was built for another checkout",
	"revision-mismatch":          "it was built from older settings",
	"idle-timeout":               "it was idle for the profile's idle time",
	"stranded-claim":             "its claim landed after the workspace's own pod had started",
	"deleted-by-request":         "Paseo asked to stop it",
	"pod-failed":                 "the pod failed",
	"profile-changed":            "its profile changed; the next launch starts it with the new settings",
	"controller-updated":         "it was built by an older sandbox controller release",
}

func (c *Controller) event(pod *leadership.SandboxPod, reason, message, eventType string) {
	units := utf16.Encode([]rune(message))
	if len(units) > 1024 {
		message = string(utf16.Decode(units[:1024]))
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := c.client.CreateEvent(ctx, pod, c.writers.serviceName, reason, message, eventType); err != nil {
			c.logError(err)
		}
	}()
}

func (c *Controller) reportPod(pod *leadership.SandboxPod, reason, detail, action string) {
	msg := "sandbox deleted"
	switch action {
	case "discarded":
		msg = "warm pod discarded"
	case "skipped":
		msg = "warm pod skipped"
	case "failed":
		msg = "sandbox failed"
	}
	profile := pod.Metadata.Labels[poolLabel]
	if profile == "" {
		profile = pod.Metadata.Annotations[profileAnnotation]
	}
	record := map[string]string{"msg": msg, "action": action, "pod": pod.Metadata.Name, "profile": profile,
		"principal": pod.Metadata.Labels[principalLabel], "reason": reason}
	if reservation := pod.Metadata.Labels[reservationLabel]; reservation != "" {
		record["reservation"] = reservation
	}
	if detail != "" {
		record["detail"] = detail
	}
	fmt.Println(string(wireJSON(record)))
	if action == "skipped" {
		return
	}
	if action == "failed" {
		c.event(pod, "SandboxFailed", "Failed: "+detail+". Reason: "+reason+".", "Warning")
		return
	}
	description := discardReasons[reason]
	if description == "" {
		description = reason
	}
	if detail != "" {
		description += " (" + detail + ")"
	}
	event := "SandboxDeleted"
	if action == "discarded" {
		event = "WarmPodDiscarded"
	}
	c.event(pod, event, "Deleted: "+description+". Reason: "+reason+".", "Normal")
}

func (c *Controller) reportCold(call Request, workspace, summary, outcome string) {
	fmt.Println(string(wireJSON(map[string]string{
		"msg": "cold start: " + summary, "action": "cold-start", "principal": call.Principal, "profile": call.Profile, "workspace": workspace, "summary": summary, "reason": outcome,
	})))
	c.event(nil, "ColdStart", fmt.Sprintf("Workspace %s (profile %s) started cold: %s.", workspace, call.Profile, summary), "Normal")
}

func (c *Controller) reportLoopedOnce(pod *leadership.SandboxPod, failure *Failure) {
	c.notices.mu.Lock()
	reported := c.notices.failures[pod.Metadata.UID]
	c.notices.failures[pod.Metadata.UID] = true
	c.notices.mu.Unlock()
	if !reported {
		c.reportPod(pod, "pod-failed", failure.describe()+"; crashed again soon after a restart, so it is kept", "failed")
	}
}

func (c *Controller) reportStuck(pod *leadership.SandboxPod) {
	now := time.Now()
	seconds := stuckTerminatingSeconds(pod, now)
	if seconds == nil {
		return
	}
	message := fmt.Sprintf("Sandbox pod %s (UID %s) for workspace %s has been Terminating for %d minutes, but Kubernetes has not confirmed that its main container stopped. Its session storage stays bound until an administrator confirms the writer is gone. See docs/setup-advanced.md#recover-a-sandbox-stuck-in-terminating.",
		pod.Metadata.Name, pod.Metadata.UID, slotWorkspace(pod), *seconds/60)
	fmt.Println(message)
	c.notices.mu.Lock()
	last := c.notices.stuck[pod.Metadata.UID]
	if now.Sub(last) >= time.Hour {
		c.notices.stuck[pod.Metadata.UID] = now
	}
	c.notices.mu.Unlock()
	if now.Sub(last) >= time.Hour {
		c.event(pod, "SessionWriterUnconfirmed", message, "Warning")
	}
}

func (c *Controller) pruneNotices(pods []leadership.SandboxPod) {
	c.notices.mu.Lock()
	defer c.notices.mu.Unlock()
	live := make(map[string]bool, len(pods))
	for _, pod := range pods {
		live[pod.Metadata.UID] = true
	}
	for uid := range c.notices.failures {
		if !live[uid] {
			delete(c.notices.failures, uid)
		}
	}
	for uid := range c.notices.stuck {
		if !live[uid] {
			delete(c.notices.stuck, uid)
		}
	}
}
