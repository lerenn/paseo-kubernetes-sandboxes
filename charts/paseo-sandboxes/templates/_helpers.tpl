{{- define "sandbox.controllerName" -}}
{{- printf "%s-sandbox-controller" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "sandbox.image" -}}
{{- default (printf "%s:v%s" .Values.imageRepository .Chart.AppVersion) .Values.image -}}
{{- end -}}

{{- define "sandbox.profileIDPattern" -}}
^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$
{{- end -}}

{{- define "sandbox.rawWorkspaceProfiles" -}}
{{- $controller := default dict .Values.controller -}}
{{- $legacy := $controller.profiles -}}
{{- if kindIs "invalid" $legacy -}}
  {{- $legacy = .Values.profiles -}}
{{- end -}}
{{- $id := "" -}}
{{- $profile := dict -}}
{{- if not (kindIs "invalid" $controller.profile) -}}
  {{- if or $controller.profiles .Values.profiles -}}
    {{- fail "Use controller.profile or a legacy profiles map. Remove legacy profiles when migrating to controller.profile." -}}
  {{- end -}}
  {{- if not (kindIs "map" $controller.profile) -}}
    {{- fail "controller.profile must be an object." -}}
  {{- end -}}
  {{- $id = $controller.profile.id -}}
  {{- $profile = omit $controller.profile "id" -}}
{{- else -}}
  {{- if not (kindIs "map" $legacy) -}}
    {{- fail "Set controller.profile with a stable id and controller.image with a sandbox image." -}}
  {{- end -}}
  {{- if gt (len $legacy) 1 -}}
    {{- fail "Each backend release supports one execution profile. Split the legacy profiles map into separate backend releases and migrate Gateway routes and grants before upgrading." -}}
  {{- end -}}
  {{- range $name, $spec := $legacy -}}
    {{- $id = $name -}}
    {{- $profile = $spec -}}
  {{- end -}}
{{- end -}}
{{- if not (and (kindIs "string" $id) (regexMatch (include "sandbox.profileIDPattern" .) $id)) -}}
  {{- fail "Set controller.profile.id to a stable lowercase DNS label (the former map key when upgrading)." -}}
{{- end -}}
{{- if not (kindIs "map" $profile) -}}
  {{- fail "The execution profile must be an object." -}}
{{- end -}}
{{- $profile = deepCopy $profile -}}
{{- $image := $controller.image -}}
{{- if hasKey $profile "image" -}}
  {{- /* An existing profile pin must take precedence over chart image defaults. */ -}}
  {{- $image = $profile.image -}}
{{- end -}}
{{- if not (and (kindIs "string" $image) (trim $image)) -}}
  {{- fail "Set controller.image to the workspace image containing your agent tools." -}}
{{- end -}}
{{- $_ := set $profile "image" $image -}}
{{- if and (kindIs "map" .Values.docker) (hasKey .Values.docker "admission") -}}
  {{- $admission := .Values.docker.admission -}}
  {{- if not (kindIs "map" $admission) -}}
    {{- fail "Legacy docker.admission must be an object. Move the guard settings to controller.profile.admission." -}}
  {{- end -}}
  {{- if hasKey $profile "admission" -}}
    {{- fail "Configure admission in one place. Move legacy docker.admission to controller.profile.admission and remove the old block." -}}
  {{- end -}}
  {{- if and $admission.enabled (not (deepEqual $admission.profile $id)) -}}
    {{- fail "Enabled legacy docker.admission.profile must match the sole execution profile ID." -}}
  {{- end -}}
  {{- $_ := set $profile "admission" (omit $admission "profile") -}}
{{- end -}}
{{- if hasKey $profile "admission" -}}
  {{- if not (and (kindIs "map" $profile.admission) (or (not (hasKey $profile.admission "enabled")) (kindIs "bool" $profile.admission.enabled))) -}}
    {{- fail "Profile admission must be an object with a boolean enabled field when supplied." -}}
  {{- end -}}
{{- end -}}
{{- dict $id $profile | toJson -}}
{{- end -}}

{{- define "sandbox.workspaceProfiles" -}}
{{- $profiles := include "sandbox.rawWorkspaceProfiles" . | fromJson -}}
{{- $relay := default dict (default dict .Values.controller).mcpRelay -}}
{{- if or $relay.upstreamURL $relay.caSecretName -}}
  {{- if not (and (kindIs "string" $relay.upstreamURL) (regexMatch `^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/mcp/agents$` $relay.upstreamURL) (kindIs "string" $relay.caSecretName) (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" $relay.caSecretName)) -}}
    {{- fail "Set controller.mcpRelay.upstreamURL to the private HTTPS /mcp/agents endpoint and controller.mcpRelay.caSecretName to its CA Secret." -}}
  {{- end -}}
{{- end -}}
{{- $resolved := dict -}}
{{- range $name, $profile := $profiles -}}
  {{- $profile = deepCopy $profile -}}
  {{- if hasKey $profile "mcpRelay" -}}
    {{- fail "Configure the MCP relay centrally with controller.mcpRelay." -}}
  {{- end -}}
  {{- if and (hasKey $profile "mcpRelayEnabled") (not (kindIs "bool" $profile.mcpRelayEnabled)) -}}
    {{- fail "Profile mcpRelayEnabled must be a boolean." -}}
  {{- end -}}
  {{- if and $relay.upstreamURL (ne (toString $profile.mcpRelayEnabled) "false") -}}
    {{- $_ := set $profile "mcpRelay" (dict "upstreamURL" $relay.upstreamURL "caSecretName" $relay.caSecretName "image" (include "sandbox.image" $)) -}}
  {{- end -}}
  {{- $_ := unset $profile "mcpRelayEnabled" -}}
  {{- if hasKey $profile "trustedSharedProjects" -}}
    {{- fail (printf "Profile %s: trustedSharedProjects was removed. Each warm pod now mounts exactly one prepared checkout, so delete trustedSharedProjects and keep warmPoolCount (see docs/setup-advanced.md#warm-pods)." $name) -}}
  {{- end -}}
  {{- if hasKey $profile "warmPoolCount" -}}
    {{- $count := toJson $profile.warmPoolCount -}}
    {{- if or (not (regexMatch "^(0|[1-9][0-9]{0,3})$" $count)) (gt (int64 $count) 64) -}}
      {{- fail (printf "Profile %s warmPoolCount must be an integer between 0 and 64." $name) -}}
    {{- end -}}
    {{- if eq $count "0" -}}
      {{- $_ := unset $profile "warmPoolCount" -}}
    {{- end -}}
  {{- end -}}
  {{- if and $profile.sharedHome (hasKey $profile.sharedHome "providers") -}}
    {{- $providers := $profile.sharedHome.providers -}}
    {{- if not (kindIs "map" $providers) -}}
      {{- fail "sharedHome.providers must be a map of codex and claude booleans." -}}
    {{- end -}}
    {{- $mounts := default (list) $profile.sharedHome.mounts -}}
    {{- $files := dict "codex" (list ".codex/auth.json" ".codex/config.toml") "claude" (list ".claude/.credentials.json" ".claude/settings.json") -}}
    {{- range $provider, $enabled := $providers -}}
      {{- if not (and (hasKey $files $provider) (kindIs "bool" $enabled)) -}}
        {{- fail "sharedHome.providers accepts only codex and claude booleans." -}}
      {{- end -}}
      {{- if $enabled -}}
        {{- range index $files $provider -}}
          {{- $mounts = append $mounts (dict "subPath" . "mountPath" (printf "/home/paseo/%s" .) "access" "ro") -}}
        {{- end -}}
      {{- end -}}
    {{- end -}}
    {{- $_ := set $profile.sharedHome "mounts" $mounts -}}
    {{- $_ := unset $profile.sharedHome "providers" -}}
  {{- end -}}
  {{- if hasKey $profile "sessionPersistence" -}}
    {{- fail "Move profile.sessionPersistence storage settings to controller.sessionStorage; Claude and Codex session persistence is required." -}}
  {{- end -}}
  {{- $storage := default dict (default dict $.Values.controller).sessionStorage -}}
  {{- if not (and (kindIs "map" $storage) (kindIs "string" $storage.claimName) (regexMatch (include "sandbox.profileIDPattern" $) $storage.claimName)) -}}
    {{- fail "Set controller.sessionStorage.claimName to a dedicated, initialized session PVC before installing or upgrading a backend." -}}
  {{- end -}}
  {{- if omit $storage "claimName" "gid" "claudeConfigDir" "codexConfigDir" "nfsSyncExport" -}}
    {{- fail "controller.sessionStorage accepts claimName, gid, claudeConfigDir, codexConfigDir and nfsSyncExport." -}}
  {{- end -}}
  {{- if and (hasKey $storage "nfsSyncExport") (not (kindIs "bool" $storage.nfsSyncExport)) -}}
    {{- fail "controller.sessionStorage.nfsSyncExport must be true or false." -}}
  {{- end -}}
  {{- $gid := get (merge $storage (dict "gid" 1000)) "gid" -}}
  {{- $harnesses := dict "claude" (dict "configDir" (default "/home/paseo/.claude" $storage.claudeConfigDir)) "codex" (dict "configDir" (default "/home/paseo/.codex" $storage.codexConfigDir)) -}}
  {{- if not (regexMatch "^[1-9][0-9]*$" (toString $gid)) -}}
    {{- fail "controller.sessionStorage.gid must be a positive numeric group ID." -}}
  {{- end -}}
  {{- range $mapping := $harnesses -}}
    {{- if not (and (kindIs "string" $mapping.configDir) (hasPrefix "/" $mapping.configDir)) -}}
      {{- fail "Session storage config directories must be absolute paths." -}}
    {{- end -}}
  {{- end -}}
  {{- $podSecurity := default dict (default dict $profile.podSpec).securityContext -}}
  {{- $mainSecurity := default dict (default dict $profile.container).securityContext -}}
  {{- $security := mergeOverwrite (deepCopy $podSecurity) $mainSecurity -}}
  {{- if or (not (regexMatch "^[1-9][0-9]*$" (toString $security.runAsUser))) (eq (int $security.runAsUser) 10001) (ne (int $security.runAsGroup) (int $gid)) (hasKey $podSecurity "fsGroup") -}}
    {{- fail "Configure a non-root sandbox runAsUser other than 10001 and runAsGroup matching controller.sessionStorage.gid, with no pod fsGroup." -}}
  {{- end -}}
  {{- $_ := set $profile "sessionPersistence" (dict "claimName" $storage.claimName "gid" (int $gid) "harnesses" $harnesses) -}}
  {{- $_ := set $resolved $name $profile -}}
{{- end -}}
{{- $resolved | toJson -}}
{{- end -}}

{{- define "sandbox.pathPattern" -}}
{{- $segment := "[A-Za-z0-9_-][A-Za-z0-9._-]*" -}}
{{- if .pathDepth -}}
{{- printf "(%s/){%d}%s" $segment (sub (int .pathDepth) 1) $segment -}}
{{- else -}}
{{- printf "(%s/)*%s" $segment $segment -}}
{{- end -}}
{{- end -}}

{{- define "sandbox.backendTLSNames" -}}
{{- $controller := default dict .Values.controller -}}
{{- $name := include "sandbox.controllerName" . -}}
{{- $managed := printf "%s-mtls" $name | trunc 63 | trimSuffix "-" -}}
{{- $serving := coalesce $controller.tlsSecretName .Values.tlsSecretName -}}
{{- $tls := default $managed $serving -}}
{{- if $controller.retainLegacyServingTLS -}}
{{- $tls = printf "%s-tls" $name -}}
{{- end -}}
{{- dict "managed" $managed "serving" $tls "ca" (default $managed $controller.gatewayClientCASecretName) | toJson -}}
{{- end -}}

{{- define "sandbox.gatewayConfig" -}}
{{- $gateway := .Values.gateway -}}
{{- $pattern := include "sandbox.profileIDPattern" . -}}
{{- $backends := dict -}}
{{- $routes := dict -}}
{{- $legacy := $gateway.profiles -}}
{{- if not (or (kindIs "invalid" $legacy) (kindIs "map" $legacy)) -}}
  {{- fail "Legacy gateway.profiles must be a map." -}}
{{- end -}}
{{- range $id, $backend := required "Configure gateway.backends." $gateway.backends -}}
  {{- if not (and (regexMatch $pattern $id) (kindIs "map" $backend)) -}}
    {{- fail "Each Gateway backend requires a lowercase DNS label ID and a configuration object." -}}
  {{- end -}}
  {{- if $legacy -}}
    {{- if or (hasKey $backend "alias") (hasKey $backend "profile") (hasKey $backend "privileged") -}}
      {{- fail "Use routing fields under gateway.backends or the legacy gateway.profiles map. Remove the legacy map after migrating all routes." -}}
    {{- end -}}
  {{- else -}}
    {{- $alias := $id -}}
    {{- if hasKey $backend "alias" -}}
      {{- $alias = $backend.alias -}}
    {{- end -}}
    {{- $profile := $alias -}}
    {{- if hasKey $backend "profile" -}}
      {{- $profile = $backend.profile -}}
    {{- end -}}
    {{- $privileged := false -}}
    {{- if hasKey $backend "privileged" -}}
      {{- $privileged = $backend.privileged -}}
    {{- end -}}
    {{- if not (and (kindIs "string" $alias) (regexMatch $pattern $alias)) -}}
      {{- fail (printf "Gateway backend %s requires a valid profile alias." $id) -}}
    {{- end -}}
    {{- if hasKey $routes $alias -}}
      {{- fail (printf "Gateway profile alias %s is configured on multiple backends." $alias) -}}
    {{- end -}}
    {{- $_ := set $routes $alias (dict "backend" $id "profile" $profile "privileged" $privileged) -}}
  {{- end -}}
  {{- $_ := set $backends $id (omit $backend "alias" "profile" "privileged") -}}
{{- end -}}
{{- if $legacy -}}
  {{- $routes = $legacy -}}
{{- end -}}
{{- $backendProfiles := dict -}}
{{- range $alias, $route := $routes -}}
  {{- if not (and (regexMatch $pattern $alias) (kindIs "map" $route) (kindIs "string" $route.backend) (hasKey $backends $route.backend) (kindIs "string" $route.profile) (regexMatch $pattern $route.profile) (kindIs "bool" $route.privileged)) -}}
    {{- fail (printf "Gateway route %s requires a valid backend, controller profile ID and boolean privilege setting." $alias) -}}
  {{- end -}}
  {{- if and (hasKey $backendProfiles $route.backend) (ne (get $backendProfiles $route.backend) $route.profile) -}}
    {{- fail (printf "Gateway backend %s routes to multiple controller profiles. Split them into separate backend releases and migrate routes and grants before upgrading." $route.backend) -}}
  {{- end -}}
  {{- $_ := set $backendProfiles $route.backend $route.profile -}}
{{- end -}}
{{- $standard := get $routes "standard" -}}
{{- if or (not $standard) $standard.privileged -}}
  {{- fail "Configure an unprivileged standard Gateway profile." -}}
{{- end -}}
{{- with get $routes "docker" -}}
  {{- if or (not .privileged) (eq .backend $standard.backend) -}}
    {{- fail "The Docker Gateway profile requires a separate privileged backend." -}}
  {{- end -}}
{{- end -}}
{{- $principals := required "Configure gateway.principals." $gateway.principals -}}
{{- range $name, $principal := $principals -}}
  {{- if not (and (kindIs "slice" $principal.profiles) $principal.profiles (kindIs "map" $principal.backendPrincipals)) -}}
    {{- fail (printf "Gateway principal %s requires explicit profiles and backendPrincipals grants." $name) -}}
  {{- end -}}
  {{- range $alias := $principal.profiles -}}
    {{- if not (and (kindIs "string" $alias) (hasKey $routes $alias)) -}}
      {{- fail (printf "Gateway principal %s grants unknown profile alias %v. Preserve the alias when migrating routes." $name $alias) -}}
    {{- end -}}
    {{- if not (regexMatch $pattern (toString (get $principal.backendPrincipals (get $routes $alias).backend))) -}}
      {{- fail (printf "Gateway principal %s requires an explicit backend principal for profile %s." $name $alias) -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- dict "backends" $backends "profiles" $routes "principals" $principals "clientIdentity" $gateway.clientIdentity | toJson -}}
{{- end -}}

{{- define "sandbox.installationRole" -}}
{{- default "gateway" (default dict .Values.installation).role -}}
{{- end -}}

{{- /*
The session bootstrap Job prepares the claim's data/ directory and moves a drained
v0.7.0/v0.8.0 root layout into it. It runs as the controller UID with no capabilities,
never deletes anything, and its exact command is pinned by the session-claim policy.
*/}}
{{- define "sandbox.sessionBootstrap" -}}
{{- $profiles := include "sandbox.workspaceProfiles" . | fromJson -}}
{{- $gid := int (first (values $profiles)).sessionPersistence.gid -}}
{{- $script := printf `set -eu
cd /claim
for d in slots bindings; do
  if [ -d "$d" ] && [ -n "$(ls -A "$d")" ]; then
    echo "The claim root still has a v0.7.0/v0.8.0 $d/ in use. Drain the backend first: set warmPoolCount to 0, stop every workspace and wait until no sandbox pod remains." >&2; exit 1
  fi
done
if [ ! -e data ] && [ ! -w . ]; then
  echo "The session claim root is $(stat -c '%%U:%%G mode %%a' .) and UID 10001 cannot create data/ in it. Prepare it once: create data/ as UID 10001, GID %d, mode 2700 (for example, before the first install, from a one-off root pod or on the storage server), or give UID 10001 write access to the claim root. See docs/setup-advanced.md#workspace-session-persistence." >&2; exit 1
fi
if [ ! -e data ]; then mkdir data; fi
if [ "$(stat -c '%%u' data)" != 10001 ]; then
  echo "data/ exists but is not owned by UID 10001. Fix its owner, then retry." >&2; exit 1
fi
chgrp %d data
chmod 2700 data
if [ "$(stat -c '%%u %%g %%a' data)" != "10001 %d 2700" ]; then
  echo "data/ must be UID 10001, GID %d, mode 2700." >&2; exit 1
fi
for d in workspaces slots bindings; do
  [ -e "$d" ] || continue
  if [ -e "data/$d" ]; then echo "Both $d/ and data/$d/ exist. Merge them by hand." >&2; exit 1; fi
  mv -T "$d" "data/$d"
done
echo "Session storage data/ is ready."` $gid $gid $gid $gid -}}
{{- dict "name" (printf "%s-session-bootstrap" (include "sandbox.controllerName" .) | trunc 63 | trimSuffix "-") "command" (list "sh" "-c" $script) | toJson -}}
{{- end -}}

{{- /* CEL for the session bootstrap Job's pod, shared by every policy that admits it.
Expects a dict with the chart root as "root" and the Job controller username as "user". */}}
{{- define "sandbox.sessionBootstrapPodCEL" -}}
{{- $profiles := include "sandbox.workspaceProfiles" .root | fromJson -}}
{{- $sessions := (first (values $profiles)).sessionPersistence -}}
{{- $bootstrap := include "sandbox.sessionBootstrap" .root | fromJson -}}
request.userInfo.username == {{ .user | toJson }} &&
has(object.metadata.ownerReferences) && size(object.metadata.ownerReferences) == 1 &&
object.metadata.ownerReferences[0].kind == 'Job' &&
object.metadata.ownerReferences[0].name == {{ $bootstrap.name | toJson }} &&
size(object.spec.volumes.filter(v, has(v.persistentVolumeClaim))) == 1 &&
object.spec.volumes.exists(v, v.name == 'session-storage' && has(v.persistentVolumeClaim) &&
  v.persistentVolumeClaim.claimName == {{ $sessions.claimName | toJson }}) &&
(!has(object.spec.initContainers) || size(object.spec.initContainers) == 0) &&
(!has(object.spec.ephemeralContainers) || size(object.spec.ephemeralContainers) == 0) &&
(!has(object.spec.hostNetwork) || !object.spec.hostNetwork) &&
(!has(object.spec.hostPID) || !object.spec.hostPID) &&
(!has(object.spec.hostIPC) || !object.spec.hostIPC) &&
size(object.spec.containers) == 1 &&
object.spec.containers.all(c, c.name == 'bootstrap' && c.image == {{ include "sandbox.image" .root | toJson }} &&
  has(c.command) && c.command == {{ $bootstrap.command | toJson }} && !has(c.args) &&
  !has(c.env) && !has(c.envFrom) && !has(c.lifecycle) && !has(c.ports) &&
  has(c.volumeMounts) && size(c.volumeMounts) == 1 &&
  c.volumeMounts[0].name == 'session-storage' && c.volumeMounts[0].mountPath == '/claim' &&
  !has(c.volumeMounts[0].subPath) && !has(c.volumeMounts[0].subPathExpr) &&
  has(c.securityContext) &&
  has(c.securityContext.runAsUser) && c.securityContext.runAsUser == 10001 &&
  has(c.securityContext.runAsGroup) && c.securityContext.runAsGroup == {{ int $sessions.gid }} &&
  has(c.securityContext.runAsNonRoot) && c.securityContext.runAsNonRoot &&
  has(c.securityContext.allowPrivilegeEscalation) && !c.securityContext.allowPrivilegeEscalation &&
  has(c.securityContext.capabilities) && c.securityContext.capabilities.drop == ['ALL'] &&
  (!has(c.securityContext.capabilities.add) || size(c.securityContext.capabilities.add) == 0) &&
  (!has(c.securityContext.privileged) || !c.securityContext.privileged))
{{- end -}}
