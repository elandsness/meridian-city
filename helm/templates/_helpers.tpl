{{/*
Expand the name of the chart.
*/}}
{{- define "meridian.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name. This is the PER-INSTANCE identity used
to name every instance-scoped resource (Kafka/Postgres clusters, Secrets, the
DynaKube, etc.). It is the Helm release name, which scripts/deploy.sh sets to
`meridian-<hash>` (e.g. meridian-a1b2) so two concurrent installs never collide.
*/}}
{{- define "meridian.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{/*
The short per-instance hash (e.g. "a1b2"). Single source of truth, fanned out to
the Dynatrace identity (deployment.environment suffix etc.).
Precedence: explicit global.instanceHash value > the suffix of a `meridian-<hash>`
release name > "" (legacy single-instance install named exactly "meridian").
*/}}
{{- define "meridian.instanceHash" -}}
{{- if .Values.global.instanceHash -}}
{{- .Values.global.instanceHash -}}
{{- else if hasPrefix "meridian-" .Release.Name -}}
{{- trimPrefix "meridian-" .Release.Name -}}
{{- end -}}
{{- end }}

{{/*
Common labels applied to all resources. `part-of` is the platform-family label
(NOT an instance identity) — it is namespace-scoped here and drives deploy.sh's
rollout-restart selector, so it stays constant across instances.
app.kubernetes.io/instance carries the per-instance release name.
*/}}
{{- define "meridian.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
app.kubernetes.io/part-of: meridian-city-platform
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ .Values.global.imageTag | trunc 63 | quote }}
{{- end }}

{{/*
Pod-template annotations shared by every app workload. On GKE Autopilot the
cluster autoscaler continuously consolidates nodes and evicts pods to do it
("deleting pod for node scale down"); a demo then loses its entity services --
slow JVM starts -- every few minutes and the portal goes blank. safe-to-evict
"false" makes the autoscaler leave these pods (and so their node) alone. It does
not block rollouts, `kubectl drain`, or GKE node upgrades. Trade-off: fewer
consolidations, so possibly an extra node. Turn off with
global.autoscaler.preventScaleDownEviction=false.
Usage (under spec.template.metadata.annotations):
  {{- include "meridian.podAnnotations" . | nindent 8 }}
*/}}
{{- define "meridian.podAnnotations" -}}
{{- $as := .Values.global.autoscaler | default dict -}}
{{- if or (not (hasKey $as "preventScaleDownEviction")) $as.preventScaleDownEviction -}}
cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
{{- end }}
{{- end }}

{{/*
Selector labels for a given component.
Usage: include "meridian.selectorLabels" (dict "component" "citizen-service" "context" $)
*/}}
{{- define "meridian.selectorLabels" -}}
app.kubernetes.io/name: {{ .component }}
app.kubernetes.io/instance: {{ .context.Release.Name }}
{{- end }}

{{/*
Construct the full image reference for a service.
Usage: include "meridian.image" (dict "repository" .Values.identityService.image.repository "tag" .Values.identityService.image.tag "context" $)
*/}}
{{- define "meridian.image" -}}
{{- $registry := .context.Values.appImageRegistry -}}
{{- $tag := .tag | default .context.Values.global.imageTag -}}
{{- printf "%s/%s:%s" $registry .repository $tag -}}
{{- end }}

{{/*
Namespace — all instance-scoped app resources go into the release namespace
(scripts/deploy.sh creates `meridian-<hash>` and installs into it). Falls back to
.Release.Namespace so there is a single source of truth: the `helm -n` flag.
global.namespace stays available as an explicit override.
*/}}
{{- define "meridian.namespace" -}}
{{- .Values.global.namespace | default .Release.Namespace -}}
{{- end }}

{{/* ----------------------------------------------------------------------- */}}
{{/* Per-instance infrastructure resource names. Derived from meridian.fullname */}}
{{/* (= meridian-<hash>) so two concurrent installs never share a name, and the  */}}
{{/* operator-generated DNS (Strimzi bootstrap, CNPG -rw service) is unique too. */}}
{{/* ----------------------------------------------------------------------- */}}

{{/* Strimzi Kafka cluster CR name. */}}
{{- define "meridian.kafkaCluster" -}}
{{- include "meridian.fullname" . -}}
{{- end }}

{{/* Strimzi bootstrap Service DNS name (<cluster>-kafka-bootstrap). */}}
{{- define "meridian.kafkaBootstrap" -}}
{{- printf "%s-kafka-bootstrap" (include "meridian.fullname" .) -}}
{{- end }}

{{/* One Strimzi KafkaTopic CR. Args: dict "topic" {name,partitions,replicationFactor,config} "context" $ */}}
{{- define "meridian.kafkaTopicCR" -}}
{{- $t := .topic -}}
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: {{ $t.name | replace "." "-" | replace "_" "-" | lower }}
  namespace: {{ include "meridian.namespace" .context }}
  labels:
    strimzi.io/cluster: {{ include "meridian.kafkaCluster" .context }}
    {{- include "meridian.labels" .context | nindent 4 }}
spec:
  topicName: {{ $t.name }}
  partitions: {{ $t.partitions | default 1 }}
  replicas: {{ $t.replicationFactor | default 1 }}
  {{- with $t.config }}
  config:
    {{- toYaml . | nindent 4 }}
  {{- end }}
{{- end }}

{{/*
KAFKA_TOPIC_<KEY> env vars for every generic topic in .Values.kafka.topics
(entityEvents -> KAFKA_TOPIC_ENTITY_EVENTS). Services read topic names only
from these, so renaming a topic is a values change. Arg: the root context.
*/}}
{{- define "meridian.kafkaTopicEnv" -}}
{{- range $key, $t := .Values.kafka.topics }}
- name: KAFKA_TOPIC_{{ $key | snakecase | upper }}
  value: {{ $t.name | quote }}
{{- end }}
{{- end }}

{{/* CloudNativePG Cluster CR name. */}}
{{- define "meridian.dbCluster" -}}
{{- printf "%s-db" (include "meridian.fullname" .) -}}
{{- end }}

{{/* CloudNativePG read-write Service DNS name (<cluster>-rw). */}}
{{- define "meridian.dbRwService" -}}
{{- printf "%s-db-rw" (include "meridian.fullname" .) -}}
{{- end }}

{{/* CloudNativePG bootstrap credentials Secret name. */}}
{{- define "meridian.dbCredentialsSecret" -}}
{{- printf "%s-db-credentials" (include "meridian.fullname" .) -}}
{{- end }}

{{/* Shared application Secret (db/auth/llm passwords). */}}
{{- define "meridian.appSecret" -}}
{{- printf "%s-secrets" (include "meridian.fullname" .) -}}
{{- end }}

{{/* Dynatrace API token Secret. Lives in the SHARED `dynatrace` namespace, so it
     MUST be per-instance to avoid clobbering another instance's token. */}}
{{- define "meridian.dynatraceTokensSecret" -}}
{{- printf "%s-dynatrace-tokens" (include "meridian.fullname" .) -}}
{{- end }}

{{/* ----------------------------------------------------------------------- */}}
{{/* Per-instance Dynatrace OBSERVABILITY identity. These are what make the two */}}
{{/* instances distinguishable on the SHARED tenant. Each derives from the      */}}
{{/* release name / hash but stays overridable via values.                      */}}
{{/* ----------------------------------------------------------------------- */}}

{{/* k8s.cluster.name reported to Dynatrace (default: <release>-cluster). */}}
{{- define "meridian.dynatrace.clusterName" -}}
{{- .Values.dynatrace.clusterName | default (printf "%s-cluster" (include "meridian.fullname" .)) -}}
{{- end }}

{{/* deployment.environment reported to Dynatrace. The hash is suffixed so every
     instance gets a unique environment dimension (e.g. demo-a1b2). */}}
{{- define "meridian.dynatrace.deploymentEnvironment" -}}
{{- $env := .Values.dynatrace.deploymentEnvironment | default "demo" -}}
{{- $hash := include "meridian.instanceHash" . -}}
{{- if $hash -}}{{ printf "%s-%s" $env $hash }}{{- else -}}{{ $env }}{{- end -}}
{{- end }}

{{/* bizevent provider stamped on every extracted business event
     (default: <release>.<industry.id>, e.g. meridian-a1b2.airport; just
     <release> if the industry config has no id). Never a fixed industry. */}}
{{- define "meridian.dynatrace.eventProvider" -}}
{{- $base := include "meridian.fullname" . -}}
{{- $id := ((.Values.industry).id | default "") | toString | lower -}}
{{- .Values.dynatrace.businessConfig.eventProvider | default (ternary (printf "%s.%s" $base $id) $base (ne $id "")) -}}
{{- end }}


{{/*
Secret reference helpers.
These resolve to either a user-provided existing secret or the chart-managed default.
*/}}

{{/* OpenAI API Key */}}
{{- define "meridian.llmOpenaiSecretName" -}}
{{- .Values.llm.openai.existingSecret | default (include "meridian.appSecret" .) -}}
{{- end -}}
{{- define "meridian.llmOpenaiSecretKey" -}}
{{- .Values.llm.openai.existingSecretKey | default "llm-openai-api-key" -}}
{{- end -}}

{{/* Anthropic API Key */}}
{{- define "meridian.llmAnthropicSecretName" -}}
{{- .Values.llm.anthropic.existingSecret | default (include "meridian.appSecret" .) -}}
{{- end -}}
{{- define "meridian.llmAnthropicSecretKey" -}}
{{- .Values.llm.anthropic.existingSecretKey | default "llm-anthropic-api-key" -}}
{{- end -}}

{{/* Auth Password */}}
{{- define "meridian.authPasswordSecretName" -}}
{{- .Values.auth.passwordExistingSecret | default (include "meridian.appSecret" .) -}}
{{- end -}}
{{- define "meridian.authPasswordSecretKey" -}}
{{- .Values.auth.passwordExistingSecretKey | default "auth-password" -}}
{{- end -}}

{{/* Auth Demo API Key */}}
{{- define "meridian.authDemoApiKeySecretName" -}}
{{- .Values.auth.demoApiKeyExistingSecret | default (include "meridian.appSecret" .) -}}
{{- end -}}
{{- define "meridian.authDemoApiKeySecretKey" -}}
{{- .Values.auth.demoApiKeyExistingSecretKey | default "demo-api-key" -}}
{{- end -}}

{{/* DB Password */}}
{{- define "meridian.dbPasswordSecretName" -}}
{{- .Values.postgresql.auth.passwordExistingSecret | default (include "meridian.appSecret" .) -}}
{{- end -}}
{{- define "meridian.dbPasswordSecretKey" -}}
{{- .Values.postgresql.auth.passwordExistingSecretKey | default "db-password" -}}
{{- end -}}

{{/* Dynatrace API Token */}}
{{- define "meridian.dynatraceApiTokenSecretName" -}}
{{- .Values.dynatrace.apiTokenExistingSecret | default (include "meridian.dynatraceTokensSecret" .) -}}
{{- end -}}
{{- define "meridian.dynatraceApiTokenSecretKey" -}}
{{- .Values.dynatrace.apiTokenExistingSecretKey | default "apiToken" -}}
{{- end -}}

{{/* Dynatrace Platform Token */}}
{{- define "meridian.dynatracePlatformTokenSecretName" -}}
{{- .Values.dynatrace.businessConfig.platformTokenExistingSecret | default (printf "%s-dt-business-config" (include "meridian.fullname" .)) -}}
{{- end -}}
{{- define "meridian.dynatracePlatformTokenSecretKey" -}}
{{- .Values.dynatrace.businessConfig.platformTokenExistingSecretKey | default "platform-token" -}}
{{- end -}}

{{/* JWT signing secret (FR-9.1). The per-install Secret is created by
     scripts/deploy.sh (create-if-missing / preserve-if-exist) — deliberately
     NOT rendered by the chart and never passed through Helm values, because
     Helm keeps values in its release history. The gateway refuses to start
     when the key is missing or still equals the built-in default. BYOS hatch:
     auth.jwtSecretExistingSecret. */}}
{{- define "meridian.jwtSecretName" -}}
{{- .Values.auth.jwtSecretExistingSecret | default (printf "%s-signing-secret" (include "meridian.fullname" .)) -}}
{{- end -}}
{{- define "meridian.jwtSecretKey" -}}
{{- .Values.auth.jwtSecretExistingSecretKey | default "jwt-secret" -}}
{{- end -}}

{{/*
FR-9.2: the initial admin password lives in the SAME per-install Secret as the
JWT signing secret (<release>-signing-secret, key admin-password), generated by
scripts/deploy.sh — never in Helm values (release history). BYOS hatch: an
operator may point at an externally managed Secret instead.
*/}}
{{- define "meridian.adminPasswordSecretName" -}}
{{- .Values.auth.adminPasswordExistingSecret | default (printf "%s-signing-secret" (include "meridian.fullname" .)) -}}
{{- end -}}
{{- define "meridian.adminPasswordKey" -}}
{{- .Values.auth.adminPasswordExistingSecretKey | default "admin-password" -}}
{{- end -}}

{{/*
Common environment variables injected into every application service.
Provides OTel service name, OTLP exporter endpoint, and DB/Kafka coordinates.
All identity coordinates are per-instance (see helpers above).
*/}}
{{- define "meridian.commonEnv" -}}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: "http://{{ include "meridian.fullname" .context }}-opentelemetry-collector:4318"
- name: OTEL_RESOURCE_ATTRIBUTES
  value: "deployment.environment={{ include "meridian.dynatrace.deploymentEnvironment" .context }},k8s.cluster.name={{ include "meridian.dynatrace.clusterName" .context }},service.namespace={{ include "meridian.namespace" .context }}"
- name: KAFKA_BOOTSTRAP_SERVERS
  value: "{{ include "meridian.kafkaBootstrap" .context }}:9092"
{{ include "meridian.kafkaTopicEnv" .context | trim }}
- name: DB_HOST
  value: "{{ include "meridian.dbRwService" .context }}"
- name: DB_PORT
  value: "5432"
- name: DB_NAME
  value: {{ .context.Values.postgresql.auth.database | quote }}
- name: DB_USER
  value: {{ .context.Values.postgresql.auth.username | quote }}
- name: DB_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "meridian.dbPasswordSecretName" .context }}
      key: {{ include "meridian.dbPasswordSecretKey" .context }}
{{- end }}

{{/*
Render a service's optional extra env map (.Values.<svc>.env) as container env entries.
Lets operators tune per-service knobs (e.g. the lifecycle delay bands) from values.yaml
without editing templates. Usage (after the commonEnv include):
  {{- include "meridian.extraEnv" .Values.identityService.env | nindent 12 }}
*/}}
{{- define "meridian.extraEnv" -}}
{{- range $k, $v := . }}
- name: {{ $k }}
  value: {{ $v | quote }}
{{- end }}
{{- end }}

{{/*
Init container that blocks until the Strimzi Kafka bootstrap service is
reachable.  Without this, Java services that hard-fail on missing Kafka DNS
(consumers, KafkaAdmin) enter CrashLoopBackOff for the 3-5 minutes it takes
Strimzi to provision the Kafka broker on a fresh install.

Usage (inside a pod spec, before containers:):
  initContainers:
    {{- include "meridian.kafkaWaitInitContainer" . | nindent 8 }}
*/}}
{{- define "meridian.kafkaWaitInitContainer" -}}
{{- $bootstrap := include "meridian.kafkaBootstrap" . -}}
- name: wait-for-kafka
  image: busybox:1.36
  resources:
    requests:
      cpu: "10m"
      memory: "32Mi"
    limits:
      cpu: "100m"
      memory: "64Mi"
  command:
    - sh
    - -c
    - |
      until nc -z {{ $bootstrap }} 9092; do
        echo "Waiting for Kafka bootstrap ({{ $bootstrap }}:9092)...";
        sleep 3;
      done
      echo "Kafka ready."
{{- end }}

{{/*
Init container that blocks until the CloudNativePG read-write Service accepts
TCP connections. The Service exists (and resolves) as soon as the Cluster CR
is applied, but the primary takes ~2-4 minutes to come up on a fresh install;
until then connections are refused, Flyway fails at context start, and every
DB-backed Java service CrashLoops a few times before settling.

Usage (inside a pod spec's initContainers:):
  {{- include "meridian.dbWaitInitContainer" . | nindent 8 }}
*/}}
{{- define "meridian.dbWaitInitContainer" -}}
{{- $db := include "meridian.dbRwService" . -}}
- name: wait-for-db
  image: busybox:1.36
  resources:
    requests:
      cpu: "10m"
      memory: "32Mi"
    limits:
      cpu: "100m"
      memory: "64Mi"
  command:
    - sh
    - -c
    - |
      until nc -z {{ $db }} 5432; do
        echo "Waiting for Postgres ({{ $db }}:5432)...";
        sleep 3;
      done
      echo "Postgres ready."
{{- end }}

{{/*
Fault-agent targets for demo-control-api's failure orchestrator: JSON
{"<service>": "http://<service>:<port>"} for every ENABLED service that embeds
the uniform fault agent (libs/fault-agent). Workload/Service names are plain
(namespace-isolated). Keep in sync with helm/files/fault-capabilities.json.
*/}}
{{- define "meridian.faultTargets" -}}
{{- $v := .Values -}}
{{- $targets := dict -}}
{{- $map := list
      (list "api-gateway" $v.apiGateway)
      (list "identity-service" $v.identityService)
      (list "workflow-service" $v.workflowService)
      (list "transaction-service" $v.transactionService)
      (list "journey-service" $v.journeyService)
      (list "news-ticker-service" $v.newsTickerService)
      (list "weather-service" $v.weatherService)
      (list "customer-entity-service" $v.customerEntityService)
      (list "ops-entity-service" $v.opsEntityService)
      (list "routing-service" $v.routingService)
      (list "movement-service" $v.movementService)
      (list "analytics-service" $v.analyticsService)
      (list "ai-service" $v.aiService)
      (list "notification-service" $v.notificationService)
      (list "iot-simulator" $v.iotSimulator)
-}}
{{- range $map -}}
{{- $name := index . 0 -}}
{{- $svc := index . 1 -}}
{{- if and $svc $svc.enabled -}}
{{- $_ := set $targets $name (printf "http://%s:%v" $name $svc.service.port) -}}
{{- end -}}
{{- end -}}
{{- toJson $targets -}}
{{- end -}}

{{- /* FR-5.6 purge-purgatory: comma-separated list of the industry-scoped
schema services THIS instance runs, from the <service>.enabled flags.
demo-control-api queues purge/seed rows only for these; a target that is not
deployed can never confirm, so queueing it would hold the row forever. */ -}}
{{- define "meridian.industryDataServices" -}}
{{- $v := .Values -}}
{{- $services := list -}}
{{- if or (and $v.customerEntityService $v.customerEntityService.enabled) (and $v.opsEntityService $v.opsEntityService.enabled) (and $v.entityEngine $v.entityEngine.enabled) -}}
{{- $services = append $services "entity-engine" -}}
{{- end -}}
{{- if and $v.journeyService $v.journeyService.enabled -}}
{{- $services = append $services "journey-service" -}}
{{- end -}}
{{- if and $v.transactionService $v.transactionService.enabled -}}
{{- $services = append $services "transaction-service" -}}
{{- end -}}
{{- if and $v.workflowService $v.workflowService.enabled -}}
{{- $services = append $services "workflow-service" -}}
{{- end -}}
{{- $services | join "," -}}
{{- end -}}
