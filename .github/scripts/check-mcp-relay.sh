#!/usr/bin/env bash
# Every sandbox carries the MCP relay: each backend's profile gets it from the shared values,
# the per-profile opt-out is rejected, and a backend without a relay doesn't render.
set -euo pipefail
chart=charts/paseo-sandboxes
relay=controller.mcpRelay
endpoint=https://mcp.internal.example/mcp/agents

profile_config() {
  local profile=$1
  shift
  helm template "$profile" "$chart" -n "$profile" -f "$RUNNER_TEMP/$profile-values.yaml" "$@" |
    yq -r 'select(.kind == "ConfigMap") | .data."config.json"' |
    jq -ce --arg name "$profile" '.profiles[$name]'
}

for profile in standard docker; do
  # From the root mcpRelay of the shared example values.
  profile_config "$profile" | jq -e '.mcpRelay.upstreamURL == "https://paseo-mcp.example.internal/mcp/agents" and
    .mcpRelay.caSecretName == "paseo-mcp-ca" and (.mcpRelay.image | test("paseo-kubernetes-sandboxes"))'
  profile_config "$profile" --set "$relay.upstreamURL=$endpoint,$relay.caSecretName=other-ca" |
    jq -e --arg endpoint "$endpoint" '.mcpRelay.upstreamURL == $endpoint and .mcpRelay.caSecretName == "other-ca"'
  # The opt-out is gone: false fails, and true renders with a deprecation warning for one release.
  if helm template "$profile" "$chart" -n "$profile" -f "$RUNNER_TEMP/$profile-values.yaml" \
      --set controller.profile.mcpRelayEnabled=false > /dev/null 2>&1; then exit 1; fi
  helm install --dry-run=client "$profile" "$chart" -n "$profile" -f "$RUNNER_TEMP/$profile-values.yaml" \
    --set controller.profile.mcpRelayEnabled=true | grep -q 'mcpRelayEnabled, which is deprecated'
  profile_config "$profile" --set controller.profile.mcpRelayEnabled=true | jq -e 'has("mcpRelay") and (has("mcpRelayEnabled") | not)'
done

# A backend without a complete relay setting fails to render.
for missing in "$relay=null" "$relay.caSecretName=null"; do
  if helm template standard "$chart" -n standard -f "$RUNNER_TEMP/standard-values.yaml" --set "$missing" > /dev/null 2>&1; then
    exit 1
  fi
done

# Warm pods are built by the controller with the same relay sidecar as cold pods; the chart renders no warm workload.
helm template standard "$chart" -n standard -f "$RUNNER_TEMP/standard-values.yaml" \
  --set "controller.profile.warmPoolCount=1" |
  yq -e 'select(.kind == "Deployment" and .metadata.annotations."paseo.dev/profile")' | grep -q . && exit 1
true
