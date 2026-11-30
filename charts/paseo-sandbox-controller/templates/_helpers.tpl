{{- define "sandbox.controllerName" -}}
{{- printf "%s-sandbox-controller" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "sandbox.image" -}}
{{- default (printf "%s:v%s" .Values.imageRepository .Chart.AppVersion) .Values.image -}}
{{- end -}}

{{- define "sandbox.workspaceProfiles" -}}
{{- $profiles := .Values.profiles -}}
{{- if kindIs "map" .Values.controller.profiles -}}
{{- $profiles = .Values.controller.profiles -}}
{{- end -}}
{{- $relay := default dict .Values.controller.mcpRelay -}}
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
  {{- if not (hasKey $profile "trustedSharedProjects") -}}
    {{- $_ := unset $profile "warmPoolCount" -}}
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
{{- $name := include "sandbox.controllerName" . -}}
{{- $managed := printf "%s-mtls" $name | trunc 63 | trimSuffix "-" -}}
{{- $serving := coalesce .Values.controller.tlsSecretName .Values.tlsSecretName -}}
{{- $tls := default $managed $serving -}}
{{- if .Values.controller.retainLegacyServingTLS -}}
{{- $tls = printf "%s-tls" $name -}}
{{- end -}}
{{- dict "managed" $managed "serving" $tls "ca" (default $managed .Values.controller.gatewayClientCASecretName) | toJson -}}
{{- end -}}
