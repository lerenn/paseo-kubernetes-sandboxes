#!/usr/bin/env bash
set -euo pipefail

chart=charts/paseo-sandboxes
values=$1
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
render() {
  helm template standard "$chart" -n standard -f "$values" "$@"
}
config() {
  yq -r 'select(.kind == "ConfigMap" and .data."config.json") | .data."config.json"'
}

yq 'del(.controller.profile.warmPoolCount)' "$values" > "$dir/omitted-values"
helm template standard "$chart" -n standard -f "$dir/omitted-values" > "$dir/default"
render --set controller.profile.warmPoolCount=0 > "$dir/disabled"
cmp "$dir/default" "$dir/disabled"
render --set controller.profile.warmPoolCount=2 > "$dir/enabled"
# The controller builds warm pods itself; the chart renders no warm or image-warmer workload.
test -z "$(yq 'select(.kind == "Deployment" and .metadata.annotations."paseo.dev/profile")' "$dir/enabled")"
config < "$dir/enabled" | yq -e '.profiles.standard.warmPoolCount == 2' - > /dev/null
config < "$dir/default" | yq -e '.profiles.standard | has("warmPoolCount") | not' - > /dev/null

# Docker accepts a positive count together with chart-generated admission.
scripts/helm-installation config/installation-values.example.yaml docker template docker "$chart" \
  --set controller.profile.warmPoolCount=1 > "$dir/docker"
test -z "$(yq 'select(.kind == "Deployment" and .metadata.annotations."paseo.dev/profile")' "$dir/docker")"
config < "$dir/docker" | yq -e '.profiles.docker.warmPoolCount == 1' - > /dev/null

for invalid in -1 1.5 65 true null '"1"'; do
  if render --set-json "controller.profile.warmPoolCount=$invalid" > "$dir/invalid" 2>&1; then
    echo "Unexpectedly accepted warmPoolCount=$invalid" >&2
    exit 1
  fi
  # A null can't unset the shared warmPoolCount either.
  grep -Eq 'warmPoolCount must be an integer|warmPoolCount is null' "$dir/invalid"
done

if render --set controller.profile.warmPoolCount=1 \
  --set-json 'controller.profile.trustedSharedProjects={"daemonHome":"/home/paseo","projects":[]}' > "$dir/trusted" 2>&1; then
  echo "Unexpectedly accepted trustedSharedProjects" >&2
  exit 1
fi
grep -Fq 'trustedSharedProjects was removed' "$dir/trusted"
