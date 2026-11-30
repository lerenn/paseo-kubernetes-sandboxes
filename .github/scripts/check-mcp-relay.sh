#!/usr/bin/env bash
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
  profile_config "$profile" | jq -e 'has("mcpRelay") | not'
  profile_config "$profile" --set "$relay.upstreamURL=$endpoint,$relay.caSecretName=paseo-mcp-ca" |
    jq -e --arg endpoint "$endpoint" '.mcpRelay.upstreamURL == $endpoint and .mcpRelay.caSecretName == "paseo-mcp-ca"'
  profile_config "$profile" --set "$relay.upstreamURL=$endpoint,$relay.caSecretName=paseo-mcp-ca,controller.profile.mcpRelayEnabled=false" |
    jq -e 'has("mcpRelay") | not'
done

if helm template standard "$chart" -n standard -f "$RUNNER_TEMP/standard-values.yaml" --set "$relay.upstreamURL=$endpoint"; then
  exit 1
fi

helm template standard "$chart" -n standard -f "$RUNNER_TEMP/standard-values.yaml" \
  --set "$relay.upstreamURL=$endpoint,$relay.caSecretName=paseo-mcp-ca,controller.profile.warmPoolCount=1" |
  yq -e 'select(.kind == "Deployment" and .metadata.annotations."paseo.dev/profile") |
    .spec.template.spec | (.containers[1].name == "mcp-relay" and
    .containers[1].readinessProbe.exec.command[2] == "--probe" and
    .volumes[0].secret.secretName == "paseo-mcp-ca")' | grep -qx true
