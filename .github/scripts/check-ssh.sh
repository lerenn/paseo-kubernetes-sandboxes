#!/usr/bin/env bash
# SSH keys in sandboxes (sandbox.ssh): on by default with a shared home, off without one or when
# disabled, validated, and rendered as a generated Git config only for the configured hosts.
set -euo pipefail
chart=charts/paseo-sandboxes
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ssh.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
scripts/helm-installation .github/fixtures/sandbox-defaults/shared.yaml standard > "$work/values.yaml"
render() { helm template standard "$chart" -n standard -f "$work/values.yaml" "$@"; }
profile() { render "$@" | yq -r 'select(.kind == "ConfigMap" and .data."config.json" != null) | .data."config.json"' | jq -c '.profiles.standard'; }
gitconfig() { render "$@" | yq -r 'select(.kind == "ConfigMap" and .data.gitconfig != null) | .data.gitconfig'; }
fails_with() {
  local message=$1 output
  shift
  if output=$(render "$@" 2>&1); then echo "Rendered, but expected: $message" >&2; exit 1; fi
  grep -qF -- "$message" <<< "$output" || { echo "Expected '$message', got: $output" >&2; exit 1; }
}

# On by default with a shared home.
profile | jq -e '.ssh == {"path": ".ssh", "hosts": ["github.com"], "gitConfigMap": "standard-sandbox-controller-sandbox-git"}' > /dev/null
gitconfig | grep -qF 'insteadOf = https://github.com/'
gitconfig | grep -qF 'path = /etc/gitconfig'
gitconfig | grep -qF 'sshCommand = ssh -o StrictHostKeyChecking=yes -o BatchMode=yes'
# Configured path and hosts.
profile --set controller.sandbox.ssh.path=.ssh/paseo-sandbox --set-json 'controller.sandbox.ssh.hosts=["github.com","gitlab.example.com"]' |
  jq -e '.ssh.path == ".ssh/paseo-sandbox" and .ssh.hosts == ["github.com", "gitlab.example.com"]' > /dev/null
gitconfig --set-json 'controller.sandbox.ssh.hosts=["gitlab.example.com"]' | grep -qF '[url "git@gitlab.example.com:"]'
if gitconfig --set-json 'controller.sandbox.ssh.hosts=["gitlab.example.com"]' | grep -qF github.com; then exit 1; fi
# Owner prefixes: only those owners go over SSH.
gitconfig --set-json 'controller.sandbox.ssh.hosts=["github.com/anyshift-io"]' | grep -qF '[url "git@github.com:anyshift-io/"]'
gitconfig --set-json 'controller.sandbox.ssh.hosts=["github.com/anyshift-io"]' | grep -qF 'insteadOf = git@github.com:anyshift-io/'
# Off: no setting, no Git config.
profile --set controller.sandbox.ssh.enabled=false | jq -e 'has("ssh") | not' > /dev/null
test -z "$(gitconfig --set controller.sandbox.ssh.enabled=false)"
# Without a shared home it stays off, with a warning.
yq 'del(.controller.sandbox.sharedHome)' "$work/values.yaml" > "$work/no-home.yaml"
helm template standard "$chart" -n standard -f "$work/no-home.yaml" | yq -r 'select(.kind == "ConfigMap" and .data."config.json" != null) | .data."config.json"' |
  jq -e '.profiles.standard | has("ssh") | not' > /dev/null
helm install --dry-run=client standard "$chart" -n standard -f "$work/no-home.yaml" | grep -q 'sandbox.ssh is enabled, but profile standard has no shared home'
if helm install --dry-run=client standard "$chart" -n standard -f "$work/no-home.yaml" --set controller.sandbox.ssh.enabled=false |
  grep -q 'sandbox.ssh is enabled'; then exit 1; fi
# Validation, and a profile can't set it.
fails_with "sandbox.ssh.path must be a relative path" --set controller.sandbox.ssh.path=/root/.ssh
fails_with "sandbox.ssh.path must be a relative path" --set controller.sandbox.ssh.path=../.ssh
fails_with "sandbox.ssh.hosts must list 1 to 16 hosts or host/owner prefixes" --set-json 'controller.sandbox.ssh.hosts=[]'
fails_with "is not a host or host/owner prefix" --set-json 'controller.sandbox.ssh.hosts=["git@github.com"]'
fails_with "is not a host or host/owner prefix" --set-json 'controller.sandbox.ssh.hosts=["github.com/../x"]'
fails_with "is not a host or host/owner prefix" --set-json "controller.sandbox.ssh.hosts=[\"$(printf 'a%.0s' {1..63}).$(printf 'b%.0s' {1..63}).$(printf 'c%.0s' {1..63}).$(printf 'd%.0s' {1..63})\"]"
fails_with "sandbox.ssh.enabled must be true or false" --set-string controller.sandbox.ssh.enabled=yes
fails_with "sandbox.ssh.keys is not a setting" --set controller.sandbox.ssh.keys=x
fails_with "Profile standard sets ssh, which is sandbox-wide" --set controller.profile.ssh.enabled=false
fails_with "sandbox.ssh.path .claude overlaps" --set controller.sandbox.ssh.path=.claude
fails_with "sandbox.ssh.path .ssh overlaps .ssh/config" \
  --set-json 'controller.sandbox.sharedHome.mounts=[{"subPath":".ssh/config","mountPath":"/home/paseo/.ssh-config","access":"rw"}]'
# The rendered Git config is exactly what the controller documents (controller/ssh.mjs sandboxGitConfig).
# (yq adds a final newline; compare the text itself.)
diff <(printf '%s\n' "$(gitconfig --set-json 'controller.sandbox.ssh.hosts=["github.com","gitlab.example.com"]')") \
  <(printf '%s\n' "$(node --input-type=module -e 'import { sandboxGitConfig } from "./controller/ssh.mjs"; process.stdout.write(sandboxGitConfig(["github.com", "gitlab.example.com"]))')")
diff <(printf '%s\n' "$(gitconfig --set-json 'controller.sandbox.ssh.hosts=["github.com/anyshift-io","gitlab.example.com/a/b"]')") \
  <(printf '%s\n' "$(node --input-type=module -e 'import { sandboxGitConfig } from "./controller/ssh.mjs"; process.stdout.write(sandboxGitConfig(["github.com/anyshift-io", "gitlab.example.com/a/b"]))')")
echo "SSH: on by default with a shared home, off when disabled or without one, validated, Git config per host."
